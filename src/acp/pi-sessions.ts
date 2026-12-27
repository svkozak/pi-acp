import {
  readdirSync,
  readFileSync,
  statSync,
  lstatSync,
  realpathSync,
  openSync,
  readSync,
  closeSync,
  existsSync,
  type Stats
} from 'node:fs'
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path'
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

export function isManagedSessionFilePath(sessionFile: string, sessionsDir = getPiSessionsDir()): boolean {
  if (!sessionFile || !sessionFile.endsWith('.jsonl')) return false

  let realSessionsDir: string
  try {
    realSessionsDir = realpathSync(sessionsDir)
  } catch {
    return false
  }

  let st: Stats
  try {
    st = lstatSync(sessionFile)
  } catch {
    return false
  }

  if (st.isSymbolicLink() || !st.isFile()) return false

  let realParent: string
  try {
    realParent = realpathSync(dirname(sessionFile))
  } catch {
    return false
  }

  const rel = relative(realSessionsDir, realParent)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false
  }

  return true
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
  // Avoid reading the whole file.
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n <= 0) return null
    const s = buf.subarray(0, n).toString('utf-8')
    const idx = s.indexOf('\n')
    return idx === -1 ? s.trim() : s.slice(0, idx).trim()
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
  if (!line.includes('"session_info"')) return null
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

function scanLines(path: string, visit: (line: string) => boolean): void {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES)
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
  scanLines(path, line => {
    lastName = parseSessionInfoName(line) ?? lastName
    return false
  })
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

type SessionListRead = { item: PiSessionListItem | null; complete: boolean }

/** `undefined` when the header could not be read; `complete: false` when the tail or title could not. */
function readSessionListItem(
  file: string,
  st: Stats,
  previous: PiSessionListItem | null | undefined
): SessionListRead | undefined {
  let header: { sessionId: string; cwd: string } | null
  try {
    const first = readFirstLine(file)
    header = first ? parseSessionHeader(first) : null
  } catch {
    return undefined
  }
  if (!header) return { item: null, complete: true }

  const item: PiSessionListItem = {
    sessionId: header.sessionId,
    cwd: header.cwd,
    title: null,
    updatedAt: st.mtime.toISOString(),
    sessionFile: file
  }
  try {
    const tail = readTail(file)
    item.updatedAt = pickUpdatedAtFromTail(tail) ?? item.updatedAt
    item.title = readTitle(file, tail)
    return { item, complete: true }
  } catch {
    // Still list the session, and read it again next time.
    return { item: { ...item, title: previous?.title ?? null }, complete: false }
  }
}

type CachedSessionListItem = {
  ino: number
  mtimeMs: number
  ctimeMs: number
  size: number
  item: PiSessionListItem | null
}

let listCache = new Map<string, CachedSessionListItem>()

function isUnchanged(cached: CachedSessionListItem, st: Stats): boolean {
  return (
    cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size
  )
}

export function listPiSessions(): PiSessionListItem[] {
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

    const hit = listCache.get(file)
    if (hit && isUnchanged(hit, st)) {
      nextCache.set(file, hit)
      if (hit.item) items.push(hit.item)
      continue
    }

    const read = readSessionListItem(file, st, hit?.item)
    if (!read) continue
    if (read.complete) {
      nextCache.set(file, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, item: read.item })
    } else if (hit) {
      // Keep the stale entry for its title; its key no longer matches, so the next call retries.
      nextCache.set(file, hit)
    }
    if (read.item) items.push(read.item)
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
