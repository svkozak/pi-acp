import {
  readdirSync,
  readFileSync,
  statSync,
  fstatSync,
  openSync,
  readSync,
  closeSync,
  existsSync,
  type Stats
} from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promptToSessionTitle } from './translate/prompt.js'
import { expandHome, getAgentDir } from './pi-settings.js'

export type PiSessionListItem = {
  sessionId: string
  cwd: string
  title: string | null
  updatedAt: string | null
  sessionFile: string
}

const DEFAULT_TAIL_BYTES = 256 * 1024
const DEFAULT_HEAD_BYTES = 64 * 1024
const SESSION_INFO_MARKER = '"session_info"'

function readSessionDirFromSettings(agentDir: string): string | null {
  const settingsPath = join(agentDir, 'settings.json')
  try {
    if (!existsSync(settingsPath)) return null
    const raw = readFileSync(settingsPath, 'utf8')
    const data = JSON.parse(raw) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null

    const sessionDir = (data as Record<string, unknown>).sessionDir
    if (typeof sessionDir !== 'string' || !sessionDir.trim()) return null

    const dir = expandHome(sessionDir)
    return isAbsolute(dir) ? dir : resolve(agentDir, dir)
  } catch {
    return null
  }
}

export function getPiSessionsDir(): string {
  const agentDir = getAgentDir()
  return readSessionDirFromSettings(agentDir) ?? join(agentDir, 'sessions')
}

function walkJsonlFiles(dir: string, out: string[]) {
  let entries: import('node:fs').Dirent[]
  try {
    // Force string names.
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as unknown as import('node:fs').Dirent[]
  } catch {
    return
  }

  for (const e of entries) {
    const name = typeof (e as any).name === 'string' ? (e as any).name : String((e as any).name)
    const p = join(dir, name)
    if (e.isDirectory()) walkJsonlFiles(p, out)
    else if (e.isFile() && name.endsWith('.jsonl')) out.push(p)
  }
}

function readFirstLine(fd: number): string | null {
  // Most headers fit in one block. Preserve the 64 KiB limit for long headers.
  const buf = Buffer.allocUnsafe(DEFAULT_HEAD_BYTES)
  let end = 0
  while (end < buf.length) {
    const n = readSync(fd, buf, end, Math.min(4096, buf.length - end), end)
    if (!n) break
    const newline = buf.subarray(end, end + n).indexOf(0x0a)
    if (newline >= 0) return buf.toString('utf8', 0, end + newline).trim()
    end += n
  }
  return end ? buf.toString('utf8', 0, end).trim() : null
}

function readTail(fd: number, size: number): Buffer {
  const start = Math.max(0, size - DEFAULT_TAIL_BYTES)
  const buf = Buffer.allocUnsafe(size - start)
  let offset = 0
  while (offset < buf.length) {
    const n = readSync(fd, buf, offset, buf.length - offset, start + offset)
    if (!n) throw new Error('Session truncated during read')
    offset += n
  }
  return buf
}

function* tailLines(tail: Buffer): Generator<Buffer> {
  let end = tail.length
  while (end > 0) {
    const newline = tail.lastIndexOf(0x0a, end - 1)
    if (newline + 1 < end) yield tail.subarray(newline + 1, end)
    end = newline
  }
}

function parseSessionHeader(firstLine: string): { sessionId: string; cwd: string } | null {
  try {
    const obj = JSON.parse(firstLine) as any
    if (obj?.type !== 'session') return null
    const sessionId = typeof obj?.id === 'string' ? obj.id : null
    const cwd = typeof obj?.cwd === 'string' ? obj.cwd : null
    if (!sessionId || !cwd) return null
    return { sessionId, cwd }
  } catch {
    return null
  }
}

function parseSessionInfoName(line: string): string | null {
  if (!line.includes(SESSION_INFO_MARKER)) return null
  try {
    const obj = JSON.parse(line.trim()) as any
    return obj?.type === 'session_info' && typeof obj?.name === 'string' ? obj.name.trim() : null
  } catch {
    return null
  }
}

function containsMarker(fd: number, buf: Buffer, limit: number): boolean {
  const marker = Buffer.from(SESSION_INFO_MARKER)
  let kept = 0
  let offset = 0
  while (offset < limit) {
    const n = readSync(fd, buf, kept, Math.min(buf.length - kept, limit - offset), offset)
    if (!n) throw new Error('Session truncated during read')
    offset += n
    const block = buf.subarray(0, kept + n)
    if (block.includes(marker)) return true

    // A marker can span two reads, including short reads.
    kept = Math.min(marker.length - 1, block.length)
    block.copy(buf, 0, block.length - kept)
  }
  return false
}

function scanLines(fd: number, visit: (line: string) => boolean, markerLimit?: number): void {
  const buf = Buffer.allocUnsafe(DEFAULT_HEAD_BYTES)
  if (markerLimit !== undefined && !containsMarker(fd, buf, markerLimit)) return
  const decoder = new StringDecoder('utf8')
  let leftover = ''
  let offset = 0
  const end = markerLimit ?? Infinity
  while (offset < end) {
    const n = readSync(fd, buf, 0, Math.min(offset === 0 ? 4096 : buf.length, end - offset), offset)
    if (!n) break
    offset += n
    // Split only new bytes so a single long record doesn't rescan its growing prefix.
    const lines = decoder.write(buf.subarray(0, n)).split('\n')
    lines[0] = leftover + lines[0]
    leftover = lines.pop() ?? ''
    for (const line of lines) if (visit(line)) return
  }
  visit(leftover + decoder.end())
}

function readSessionName(fd: number, tail: Buffer, size: number): string | null {
  if (tail.includes(SESSION_INFO_MARKER)) {
    for (const line of tailLines(tail)) {
      if (!line.includes(SESSION_INFO_MARKER)) continue
      const name = parseSessionInfoName(line.toString('utf8'))
      if (name !== null) return name
    }
  }
  if (size === tail.length) return null

  // The first line in the tail may be a partial rename. Include it in the prefix search.
  const newline = tail.indexOf(0x0a)
  const prefixEnd = newline < 0 ? size : size - tail.length + newline
  let lastName: string | null = null
  scanLines(
    fd,
    line => {
      lastName = parseSessionInfoName(line) ?? lastName
      return false
    },
    prefixEnd
  )
  return lastName
}

function pickUpdatedAtFromTail(tail: Buffer): string | null {
  // Prefer the last message over later metadata, falling back to any valid timestamp.
  let fallback: string | null = null
  for (const line of tailLines(tail)) {
    try {
      const entry = JSON.parse(line.toString('utf8').trim())
      if (typeof entry?.timestamp !== 'string' || !entry.timestamp) continue
      const date = new Date(entry.timestamp)
      if (!Number.isFinite(date.getTime())) continue
      if (entry.type === 'message') return date.toISOString()
      fallback ??= date.toISOString()
    } catch {
      // Ignore partial or malformed records.
    }
  }
  return fallback
}

function titleFromUserMessage(line: string): string | null {
  try {
    const obj = JSON.parse(line.trim()) as any
    if (obj?.type !== 'message' || obj?.message?.role !== 'user') return null
    const content = obj?.message?.content
    if (typeof content === 'string') return promptToSessionTitle([{ type: 'text', text: content }])
    if (!Array.isArray(content)) return null
    return promptToSessionTitle(
      content.filter(
        (block: unknown): block is { type: 'text'; text: string } =>
          typeof block === 'object' &&
          block !== null &&
          'type' in block &&
          block.type === 'text' &&
          'text' in block &&
          typeof block.text === 'string'
      )
    )
  } catch {
    return null
  }
}

function pickFallbackTitleFromHead(fd: number): string | null {
  // Fallback to first user message; stop reading as soon as it is found.
  let title: string | null = null
  let count = 0
  scanLines(fd, line => {
    if (!line.trim()) return false
    if (++count > 2000) return true
    title = titleFromUserMessage(line) || null
    return title !== null
  })
  return title
}

export function readPiSessionTitle(path: string): string | null {
  try {
    const fd = openSync(path, 'r')
    try {
      const { size } = fstatSync(fd)
      return readSessionName(fd, readTail(fd, size), size) || pickFallbackTitleFromHead(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

type CachedSessionListItem = {
  ino: number
  mtimeMs: number
  ctimeMs: number
  size: number
  item: PiSessionListItem | null
  complete: boolean
}

function readSessionHeader(
  fd: number,
  file: string,
  st: Stats,
  previous: PiSessionListItem | null | undefined
): CachedSessionListItem {
  const first = readFirstLine(fd)
  const header = first ? parseSessionHeader(first) : null
  const item = header && {
    ...header,
    title: previous?.sessionId === header.sessionId && previous.cwd === header.cwd ? previous.title : null,
    updatedAt: st.mtime.toISOString(),
    sessionFile: file
  }
  return { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, item, complete: false }
}

let listCache = new Map<string, CachedSessionListItem>()

function isUnchanged(cached: CachedSessionListItem, st: Stats): boolean {
  return (
    cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size
  )
}

type SessionOrderKey = { updatedAt?: string | null; sessionId: string }

/** Most recent first. The ID breaks ties, so a position in the list can be found again. */
export function compareSessionOrder(a: SessionOrderKey, b: SessionOrderKey): number {
  const [aa, bb] = [a.updatedAt ?? '', b.updatedAt ?? '']
  if (aa !== bb) return aa < bb ? 1 : -1
  return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
}

export function listPiSessions(cwd?: string | null): PiSessionListItem[] {
  const sessionsDir = getPiSessionsDir()
  const files: string[] = []
  walkJsonlFiles(sessionsDir, files)

  const nextCache = new Map<string, CachedSessionListItem>()
  const items: PiSessionListItem[] = []

  for (const file of files) {
    let st: Stats
    try {
      st = statSync(file)
    } catch {
      continue
    }

    const previous = listCache.get(file)
    let entry = previous && isUnchanged(previous, st) ? previous : undefined
    let fd: number | undefined
    try {
      if (!entry) {
        fd = openSync(file, 'r')
        entry = readSessionHeader(fd, file, st, previous?.item)
      }
      nextCache.set(file, entry)

      // Shared stores can mix projects. Cache the header and defer unrelated metadata.
      const { item } = entry
      if (!item || (cwd && item.cwd !== cwd)) continue
      items.push(item)
      if (entry.complete) continue

      fd ??= openSync(file, 'r')
      const tail = readTail(fd, st.size)
      item.updatedAt = pickUpdatedAtFromTail(tail) ?? item.updatedAt
      item.title = readSessionName(fd, tail, st.size) || pickFallbackTitleFromHead(fd)
      entry.complete = true
    } catch {
      // A known header keeps its last title. Retry incomplete reads on the next list.
    } finally {
      try {
        if (fd !== undefined) closeSync(fd)
      } catch {
        // A close error must not discard other sessions.
      }
    }
  }
  listCache = nextCache

  return items.sort(compareSessionOrder)
}

export function findPiSession(sessionId: string): PiSessionListItem | null {
  const all = listPiSessions()
  return all.find(s => s.sessionId === sessionId) ?? null
}

export function findPiSessionFile(sessionId: string): string | null {
  return findPiSession(sessionId)?.sessionFile ?? null
}
