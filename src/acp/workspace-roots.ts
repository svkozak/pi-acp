import { RequestError } from '@agentclientprotocol/sdk'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { getPiAcpRootsDir } from './paths.js'

export const CONTEXT_FILE_CANDIDATES = [
  'AGENTS.override.md',
  'AGENTS.md',
  'AGENTS.MD',
  'CLAUDE.md',
  'CLAUDE.MD'
] as const

export const MAX_CONTEXT_FILE_BYTES = 64 * 1024

function assertValidAbsolutePath(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !isAbsolute(value)) {
    throw RequestError.invalidParams(`${fieldName} must be a valid absolute path: ${String(value)}`)
  }
  return value
}

/**
 * Validate `cwd` and `additionalDirectories` per ACP `additionalDirectories` rules:
 * - Every path must be a non-empty absolute path with no NUL bytes (otherwise JSON-RPC -32602).
 * - Apply lexical `path.resolve` and remove only exact lexical duplicates (including exact match to `cwd`).
 * - Preserve client order and symlink aliases so `SessionInfo.additionalDirectories` matches client worktrees.
 */
export function normalizeAdditionalDirectories(
  cwd: string,
  additionalDirectories?: readonly string[] | null
): string[] {
  const normalizedCwd = resolvePath(assertValidAbsolutePath(cwd, 'cwd'))
  if (additionalDirectories == null) return []
  if (!Array.isArray(additionalDirectories)) {
    throw RequestError.invalidParams('additionalDirectories must be an array of absolute paths')
  }

  const seen = new Set<string>([normalizedCwd])
  const result: string[] = []
  for (const raw of additionalDirectories) {
    const valid = assertValidAbsolutePath(raw, 'additionalDirectories entry')
    const normalized = resolvePath(valid)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function canonicalOrResolved(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return resolvePath(filePath)
  }
}

export function pathsReferToSameDirectory(a: string, b: string): boolean {
  const resolvedA = resolvePath(a)
  const resolvedB = resolvePath(b)
  if (resolvedA === resolvedB) return true
  try {
    return realpathSync(resolvedA) === realpathSync(resolvedB)
  } catch {
    return false
  }
}

function findContextFileInDir(dir: string): string | null {
  for (const filename of CONTEXT_FILE_CANDIDATES) {
    const filePath = join(dir, filename)
    try {
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        return filePath
      }
    } catch {
      // ignore unreadable entries
    }
  }
  return null
}

function collectDefaultPiContextRealpaths(cwd: string, agentDir: string): Set<string> {
  const seen = new Set<string>()

  const globalContext = findContextFileInDir(resolvePath(agentDir))
  if (globalContext) seen.add(canonicalOrResolved(globalContext))

  let currentDir = resolvePath(cwd)
  while (true) {
    const contextFile = findContextFileInDir(currentDir)
    if (contextFile) seen.add(canonicalOrResolved(contextFile))
    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) break
    currentDir = parentDir
  }

  return seen
}

function readCappedContextFile(filePath: string): string | null {
  try {
    const raw = readFileSync(filePath)
    if (raw.byteLength === 0) return null
    if (raw.byteLength <= MAX_CONTEXT_FILE_BYTES) {
      return stripBom(raw.toString('utf-8')).trim()
    }
    const truncated = stripBom(raw.subarray(0, MAX_CONTEXT_FILE_BYTES).toString('utf-8')).trimEnd()
    return `${truncated}\n\n[Truncated at ${MAX_CONTEXT_FILE_BYTES} bytes (64 KiB); original size ${raw.byteLength} bytes]`
  } catch {
    return null
  }
}

export type AdditionalRootContext = {
  promptAddendum: string
  contextFiles: string[]
}

/**
 * Build the system-prompt addendum and list of loaded instruction files for `additionalDirectories`.
 * Uses canonical realpath deduplication solely for instruction files so symlinked global or ancestor
 * `AGENTS.md`/`CLAUDE.md` files are never injected twice. Does not forward `--skill` or extensions.
 */
export function collectAdditionalRootContext(
  cwd: string,
  additionalDirectories: readonly string[],
  agentDir: string
): AdditionalRootContext {
  const normalizedCwd = resolvePath(cwd)
  const seenRealpaths = collectDefaultPiContextRealpaths(normalizedCwd, agentDir)
  const contextFiles: string[] = []
  const rootLines: string[] = []
  const instructionBlocks: string[] = []

  for (const root of additionalDirectories) {
    let isDir = false
    try {
      isDir = statSync(root).isDirectory()
    } catch {
      isDir = false
    }

    if (!isDir) {
      rootLines.push(`- ${root} (not found at session start)`)
      continue
    }

    rootLines.push(`- ${root}`)

    const contextPath = findContextFileInDir(root)
    if (!contextPath) continue

    const canonical = canonicalOrResolved(contextPath)
    if (seenRealpaths.has(canonical)) continue

    const content = readCappedContextFile(contextPath)
    if (!content) continue

    seenRealpaths.add(canonical)
    contextFiles.push(contextPath)
    instructionBlocks.push(`### Project instructions for ${root} (${contextPath})\n\n${content}`)
  }

  const sections: string[] = [
    '## Workspace Roots',
    '',
    `Primary working directory (cwd): ${normalizedCwd}`,
    'Additional workspace roots:',
    ...rootLines,
    '',
    'Path and scope rules:',
    `- Relative paths and default shell commands resolve against the primary working directory (\`${normalizedCwd}\`).`,
    '- Access files in additional workspace roots using their full absolute paths (or change directory explicitly when running root-local shell commands).',
    '- Additional workspace roots expand workspace context under existing permissions; they do not add a filesystem sandbox.',
    `- Instructions under 'Project instructions for <root>' apply only to files inside that root; Pi's own cwd instructions apply to cwd.`
  ]

  if (instructionBlocks.length > 0) {
    sections.push('', ...instructionBlocks)
  }

  return {
    promptAddendum: sections.join('\n') + '\n',
    contextFiles
  }
}

export function safeRootsFileKey(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9._-]/g, '_')
  if (cleaned.length > 0 && cleaned.length <= 120 && cleaned !== '.' && cleaned !== '..' && !cleaned.includes('..')) {
    return cleaned
  }
  return createHash('sha256').update(key).digest('hex')
}

export function getRootsPromptFilePath(key: string): string {
  return join(getPiAcpRootsDir(), `${safeRootsFileKey(key)}.md`)
}

export function writeRootsPromptFile(key: string, content: string): string {
  const dir = getPiAcpRootsDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // ignore on platforms without POSIX mode bits
  }

  const targetPath = resolvePath(getRootsPromptFilePath(key))
  const tmpPath = join(dir, `.${safeRootsFileKey(key)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 })
  try {
    chmodSync(tmpPath, 0o600)
  } catch {
    // ignore on platforms without POSIX mode bits
  }
  renameSync(tmpPath, targetPath)
  try {
    chmodSync(targetPath, 0o600)
  } catch {
    // ignore on platforms without POSIX mode bits
  }

  if (!existsSync(targetPath)) {
    throw new Error(`Failed to persist workspace roots prompt file: ${targetPath}`)
  }

  return targetPath
}

export function deleteRootsPromptFile(filePath: string | null | undefined): void {
  if (!filePath) return
  try {
    rmSync(filePath, { force: true })
  } catch {
    // best-effort cleanup
  }
}
