import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync, existsSync, type Stats } from 'node:fs'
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

function readFirstLine(path: string): string | null {
  const fd = openSync(path, 'r')
  try {
    // Most headers fit in one block. Preserve the 64 KiB limit for long headers.
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES)
    let end = 0
    while (end < buf.length) {
      const n = readSync(fd, buf, end, Math.min(4096, buf.length - end), end)
      if (!n) break
      const newline = buf.subarray(end, end + n).indexOf(0x0a)
      if (newline >= 0) return buf.toString('utf8', 0, end + newline).trim()
      end += n
    }
    return end ? buf.toString('utf8', 0, end).trim() : null
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function readTail(path: string, tailBytes = DEFAULT_TAIL_BYTES): string {
  const st = statSync(path)
  const start = Math.max(0, st.size - tailBytes)
  const len = st.size - start

  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(len)
    const n = readSync(fd, buf, 0, buf.length, start)
    return buf.subarray(0, n).toString('utf-8')
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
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

function pickTitleFromTail(tail: string): string | null {
  // Try to find the *latest* session_info entry (stores the user-provided name).
  const lines = tail.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const name = parseSessionInfoName(lines[i])
    if (name !== null) return name
  }
  return null
}

function containsMarker(fd: number, buf: Buffer, marker: Buffer): boolean {
  let kept = 0
  while (true) {
    const n = readSync(fd, buf, kept, buf.length - kept, null)
    if (!n) return false
    const block = buf.subarray(0, kept + n)
    if (block.includes(marker)) return true

    // A marker can span two reads, including short reads.
    kept = Math.min(marker.length - 1, block.length)
    block.copy(buf, 0, block.length - kept)
  }
}

function scanLines(path: string, visit: (line: string) => boolean, requiredText?: string): void {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES)
    // Skip decoding unnamed histories. On a possible match, read from offset zero.
    if (requiredText && !containsMarker(fd, buf, Buffer.from(requiredText))) return
    const decoder = new StringDecoder('utf8')
    let leftover = ''
    let offset = 0
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, offset)
      if (n <= 0) break
      offset += n
      const lines = (leftover + decoder.write(buf.subarray(0, n))).split(/\r?\n/)
      leftover = lines.pop() ?? ''
      for (const line of lines) if (visit(line)) return
    }
    visit(leftover + decoder.end())
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function scanSessionInfoNameFromFile(path: string): string | null {
  // Fallback when the session_info entry is older than our tail window.
  let lastName: string | null = null
  scanLines(
    path,
    line => {
      lastName = parseSessionInfoName(line) ?? lastName
      return false
    },
    SESSION_INFO_MARKER
  )
  return lastName
}

function pickUpdatedAtFromTail(tail: string): string | null {
  // pi's `/resume` effectively orders sessions by last *message* activity.
  // We scan backwards and pick the timestamp of the most recent entry with type === "message".
  const lines = tail.split(/\r?\n/)

  // 1) Prefer the most recent message entry.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      if (obj?.type !== 'message') continue
      const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null
      if (!ts) continue
      const d = new Date(ts)
      if (Number.isFinite(d.getTime())) return d.toISOString()
    } catch {
      // ignore
    }
  }

  // 2) Fallback: any valid timestamp (covers sessions that somehow have no messages).
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null
      if (!ts) continue
      const d = new Date(ts)
      if (Number.isFinite(d.getTime())) return d.toISOString()
    } catch {
      // ignore
    }
  }

  return null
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

function pickFallbackTitleFromHead(path: string): string | null {
  // Fallback to first user message; stop reading as soon as it is found.
  let title: string | null = null
  let count = 0
  scanLines(path, line => {
    if (!line.trim()) return false
    if (++count > 2000) return true
    title = titleFromUserMessage(line) || null
    return title !== null
  })
  return title
}

/** Throws on I/O errors so the session list does not cache a failed read. */
function readTitle(path: string, tail: string): string | null {
  const name = pickTitleFromTail(tail) ?? scanSessionInfoNameFromFile(path)
  return name || pickFallbackTitleFromHead(path)
}

export function readPiSessionTitle(path: string): string | null {
  try {
    return readTitle(path, readTail(path))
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
  file: string,
  st: Stats,
  previous: PiSessionListItem | null | undefined
): CachedSessionListItem | undefined {
  let first: string | null
  try {
    first = readFirstLine(file)
  } catch {
    return undefined
  }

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
    const entry = previous && isUnchanged(previous, st) ? previous : readSessionHeader(file, st, previous?.item)
    if (!entry) continue
    nextCache.set(file, entry)

    // Folder names can collide and custom stores can mix projects. Keep the
    // header so a different scope can request the title and activity later.
    const { item } = entry
    if (!item || (cwd && item.cwd !== cwd)) continue

    if (!entry.complete) {
      try {
        const tail = readTail(file)
        item.updatedAt = pickUpdatedAtFromTail(tail) ?? item.updatedAt
        item.title = readTitle(file, tail)
        entry.complete = true
      } catch {
        // Show the last known title and retry the incomplete read next time.
      }
    }
    items.push(item)
  }
  listCache = nextCache

  // Sort most recent first.
  items.sort((a, b) => {
    const aa = a.updatedAt ?? ''
    const bb = b.updatedAt ?? ''
    return bb.localeCompare(aa)
  })

  return items
}

export function findPiSession(sessionId: string): PiSessionListItem | null {
  const all = listPiSessions()
  return all.find(s => s.sessionId === sessionId) ?? null
}

export function findPiSessionFile(sessionId: string): string | null {
  return findPiSession(sessionId)?.sessionFile ?? null
}
