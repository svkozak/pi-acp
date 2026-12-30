import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as readline from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import crossSpawn from 'cross-spawn'
import { splitArgs } from './args.js'
import { getPiCommand, piNotFoundMessage, resolvePiCommand, shouldUseShellForPiCommand } from './command.js'

export class PiRpcSpawnError extends Error {
  /** Underlying spawn error code, e.g. ENOENT, EACCES */
  code?: string

  constructor(message: string, opts?: { code?: string; cause?: unknown }) {
    super(message)
    this.name = 'PiRpcSpawnError'
    this.code = opts?.code
    ;(this as any).cause = opts?.cause
  }
}

const ESC = String.fromCharCode(0x1b)
const CSI = String.fromCharCode(0x9b)

const ANSI_ESCAPE_REGEX = new RegExp(
  `[${ESC}${CSI}][[\\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]`,
  'g'
)

const STDERR_TAIL_LINES = 10
const STDERR_DRAIN_TIMEOUT_MS = 250

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

let stderrErrorsIgnored = false

/** Best effort: a closed or broken adapter stderr must not take the adapter down. */
function writeStderr(text: string): void {
  if (!stderrErrorsIgnored) {
    process.stderr.on('error', () => {})
    stderrErrorsIgnored = true
  }
  if (process.stderr.destroyed || !process.stderr.writable) return
  try {
    process.stderr.write(text)
  } catch {
    // ignore
  }
}

function stripAnsi(s: string): string {
  // Basic ANSI escape stripping (colors, cursor movement, etc.)
  return s.replace(ANSI_ESCAPE_REGEX, '')
}

type PiRpcCommand =
  | { type: 'prompt'; id?: string; message: string; images?: unknown[] }
  | { type: 'steer'; id?: string; message: string; images?: unknown[] }
  | { type: 'clear_queue'; id?: string }
  | { type: 'abort'; id?: string }
  | { type: 'get_state'; id?: string }
  // Model
  | { type: 'get_available_models'; id?: string }
  | { type: 'set_model'; id?: string; provider: string; modelId: string }
  // Thinking
  | { type: 'get_available_thinking_levels'; id?: string }
  | { type: 'set_thinking_level'; id?: string; level: string }
  // Modes
  | { type: 'set_follow_up_mode'; id?: string; mode: 'all' | 'one-at-a-time' }
  | { type: 'set_steering_mode'; id?: string; mode: 'all' | 'one-at-a-time' }
  // Compaction
  | { type: 'compact'; id?: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id?: string; enabled: boolean }
  // Session
  | { type: 'get_session_stats'; id?: string }
  | { type: 'set_session_name'; id?: string; name: string }
  | { type: 'export_html'; id?: string; outputPath?: string }
  | { type: 'switch_session'; id?: string; sessionPath: string }
  // Messages
  | { type: 'get_messages'; id?: string }
  // Commands
  | { type: 'get_commands'; id?: string }

type PiRpcResponse = {
  type: 'response'
  id?: string
  command: string
  success: boolean
  data?: unknown
  error?: string
}

type PiExtensionUiResponse =
  | { id: string; value: string }
  | { id: string; confirmed: boolean }
  | { id: string; cancelled: true }

export type PiRpcEvent = Record<string, unknown>

export type PiPromptDisposition = 'started' | 'queued' | 'handled'

/** Maximum wait for an auxiliary context-usage update. */
export const SESSION_STATS_TIMEOUT_MS = 1_000

/**
 * Shape of `stats.contextUsage` in pi's `get_session_stats` response.
 * `tokens` is null while pi has no trustworthy token count (e.g. right after compaction).
 */
export type PiContextUsage = {
  tokens?: number | null
  contextWindow?: number | null
}

export type PiSessionStats = {
  sessionId?: string
  sessionFile?: string
  totalMessages?: number
  cost?: number
  tokens?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    total?: number
  }
  contextUsage?: PiContextUsage | null
}

type SpawnParams = {
  cwd: string
  /** Optional override for `pi` executable name/path */
  piCommand?: string
  /** How long pi may take to answer its first request, which it does once extensions have started. */
  startupTimeoutMs?: number
  /** If set, pi will persist the session to this exact file (via `--session <path>`). */
  sessionPath?: string
  /** If set, pi copies this session file into a new session with the given id (`--fork --session-id`). */
  fork?: { sessionPath: string; sessionId: string }
}

const STARTUP_TIMEOUT_MS = 60_000

// Not yet part of a session, so nothing else stops them if the adapter exits.
const startingProcesses = new Set<PiRpcProcess>()
process.on('exit', () => {
  for (const proc of startingProcesses) proc.dispose()
})

export class PiRpcProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<string, { resolve: (v: PiRpcResponse) => void; reject: (e: unknown) => void }>()
  private eventHandlers: Array<(ev: PiRpcEvent) => void> = []
  // Events pi sends before anyone listens, e.g. extension messages from session_start during the
  // startup handshake. The first listener receives them, in order, before any later event.
  private earlyEvents: PiRpcEvent[] | null = []
  private readonly preludeLines: string[] = []
  private readonly stderrTail: string[] = []
  private terminalError: Error | null = null
  private exitHandlers: Array<(error: Error) => void> = []
  private readonly onStdinError: (error: Error) => void

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child

    // pi reports extension load failures and other diagnostics on stderr. Tag each line with
    // pi's pid so output from concurrent sessions stays apart in the host's log.
    const stderrTag = `[pi ${child.pid ?? '?'}]`
    const stderrLines = readline.createInterface({ input: child.stderr })
    stderrLines.on('line', line => {
      const cleaned = stripAnsi(line).trimEnd()
      if (!cleaned) return
      writeStderr(`${stderrTag} ${cleaned}\n`)
      this.stderrTail.push(cleaned)
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift()
    })
    const stderrDrained = new Promise<void>(resolve => stderrLines.once('close', resolve))

    // Pi RPC uses strict LF-only JSONL framing. Node readline also splits on
    // U+2028/U+2029 which are valid inside JSON strings, corrupting the stream.
    // Use a manual buffer that splits only on \n.
    const decoder = new StringDecoder('utf8')
    // Pieces of the current unterminated line; joined once its \n arrives, so a multi-MB
    // response (e.g. get_messages) is not rescanned for every chunk.
    let partial: string[] = []

    const onLine = (line: string) => {
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (this.terminalError || !line.trim()) return
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        // pi may emit a human-readable prelude on stdout before NDJSON starts.
        // Capture it so the ACP adapter can surface it on session start, and forward any
        // non-JSON line to stderr, where ACP hosts record diagnostics.
        const cleaned = stripAnsi(String(line)).trimEnd()
        if (cleaned) {
          this.preludeLines.push(cleaned)
          writeStderr(`${stderrTag} ${cleaned}\n`)
        }
        return
      }

      if (msg?.type === 'response') {
        const id = typeof msg.id === 'string' ? msg.id : undefined
        // `resolve` removes the pending entry. Responses for unknown or already timed-out
        // ids are dropped: a response is never a pi event, so it must not be broadcast.
        if (id !== undefined) this.pending.get(id)?.resolve(msg as PiRpcResponse)
        return
      }

      if (this.earlyEvents) {
        this.earlyEvents.push(msg as PiRpcEvent)
        return
      }
      for (const h of this.eventHandlers) h(msg as PiRpcEvent)
    }

    const takeLine = (tail: string): string => {
      partial.push(tail)
      const line = partial.join('')
      partial = []
      return line
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const text = decoder.write(chunk)
      let start = 0
      let nl: number
      while ((nl = text.indexOf('\n', start)) !== -1) {
        onLine(takeLine(text.slice(start, nl)))
        start = nl + 1
      }
      if (start < text.length) partial.push(text.slice(start))
    })

    child.stdout.on('end', () => {
      const line = takeLine(decoder.end())
      if (line) onLine(line)
    })

    // pi's last stderr lines usually say why it stopped (e.g. an extension failed to load), so
    // add them to the error. 'exit' can fire before they are read, and a write to pi's closed
    // stdin can fail before 'exit', so wait briefly for both and prefer the exit status.
    let exitReason: string | undefined
    let stdinError: Error | undefined
    let finishing = false
    const exited = new Promise<unknown>(resolve => child.once('exit', resolve))
    const finishWithStderrTail = () => {
      if (finishing) return
      finishing = true
      void Promise.race([Promise.all([exited, stderrDrained]), delay(STDERR_DRAIN_TIMEOUT_MS)]).then(() => {
        const reason = exitReason ?? stdinError?.message ?? 'pi process exited'
        const tail = this.stderrTail.length ? `:\n${this.stderrTail.join('\n')}` : ''
        this.finish(new Error(`${reason}${tail}`, { cause: stdinError }))
      })
    }
    child.on('exit', (code, signal) => {
      exitReason = `pi process exited (code=${code}, signal=${signal})`
      finishWithStderrTail()
    })
    this.onStdinError = err => {
      stdinError ??= err
      finishWithStderrTail()
    }
    child.stdin.on('error', this.onStdinError)
    child.on('error', err => this.finish(err))
  }

  static async spawn(params: SpawnParams): Promise<PiRpcProcess> {
    const requested = getPiCommand(params.piCommand)
    const cmd = resolvePiCommand(requested)
    if (!cmd) throw new PiRpcSpawnError(piNotFoundMessage(requested), { code: 'ENOENT' })

    // Speed/robustness for ACP:
    // - themes are irrelevant in rpc mode and can be noisy/slow to load.
    // Keep extensions + prompt templates enabled because ACP users may rely on them
    // (e.g. MCP extensions, prompt templates for workflows).
    const args = ['--mode', 'rpc', '--no-themes']
    if (params.sessionPath) args.push('--session', params.sessionPath)
    if (params.fork) args.push('--fork', params.fork.sessionPath, '--session-id', params.fork.sessionId)
    try {
      args.push(...splitArgs(process.env.PI_ACP_PI_ARGS ?? ''))
    } catch (e) {
      throw new PiRpcSpawnError(`Could not start pi: PI_ACP_PI_ARGS has ${(e as Error).message}.`, { cause: e })
    }

    // Windows cmd launchers need shell escaping; direct executables use native argv.
    const start = shouldUseShellForPiCommand(cmd) ? crossSpawn : spawn
    const child = start(cmd, args, {
      cwd: params.cwd,
      stdio: 'pipe',
      env: process.env,
      windowsHide: true
    }) as ChildProcessWithoutNullStreams

    // Ensure spawn failures (e.g. ENOENT when pi isn't installed) are surfaced as a
    // deterministic error instead of later EPIPE/internal-error noise.
    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          cleanup()
          resolve()
        }
        const onError = (err: any) => {
          cleanup()
          reject(err)
        }
        const cleanup = () => {
          child.off('spawn', onSpawn)
          child.off('error', onError)
        }

        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
    } catch (e: any) {
      const code = typeof e?.code === 'string' ? e.code : undefined
      if (code === 'ENOENT') {
        throw new PiRpcSpawnError(piNotFoundMessage(cmd), { code, cause: e })
      }

      if (code === 'EACCES') {
        throw new PiRpcSpawnError(`Could not start pi: permission denied (command: ${cmd}).`, { code, cause: e })
      }

      throw new PiRpcSpawnError(`Could not start pi (command: ${cmd}).`, { code, cause: e })
    }

    const proc = new PiRpcProcess(child)

    const startupTimeoutMs = params.startupTimeoutMs ?? STARTUP_TIMEOUT_MS
    let timedOut = false
    const startupTimer = setTimeout(() => {
      timedOut = true
      proc.dispose()
    }, startupTimeoutMs)
    startingProcesses.add(proc)

    // Best-effort handshake.
    // Important: pi may emit a get_state response pointing at a sessionFile in a directory
    // that is created lazily. Create the parent dir up-front to avoid later parse errors
    // when we call commands like export_html.
    try {
      const state = (await proc.getState()) as any
      const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null
      if (sessionFile) {
        const { mkdirSync } = await import('node:fs')
        const { dirname } = await import('node:path')
        mkdirSync(dirname(sessionFile), { recursive: true })
      }
    } catch {
      // Other failures reach the caller through its next request, which can tell if sign-in is needed.
      if (timedOut) {
        throw new PiRpcSpawnError(
          `pi did not finish starting within ${startupTimeoutMs / 1000} seconds. An extension may be stuck.`
        )
      }
    } finally {
      clearTimeout(startupTimer)
      startingProcesses.delete(proc)
    }

    return proc
  }

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.eventHandlers.push(handler)
    if (this.eventHandlers.length === 1 && this.earlyEvents) {
      // Deliver after the caller finishes subscribing, but before any event read later.
      queueMicrotask(() => {
        const early = this.earlyEvents ?? []
        this.earlyEvents = null
        for (const ev of early) for (const h of this.eventHandlers) h(ev)
      })
    }
    return () => {
      this.eventHandlers = this.eventHandlers.filter(h => h !== handler)
    }
  }

  onExit(handler: (error: Error) => void): () => void {
    if (this.terminalError) handler(this.terminalError)
    else this.exitHandlers.push(handler)
    return () => {
      this.exitHandlers = this.exitHandlers.filter(h => h !== handler)
    }
  }

  private finish(error: Error): void {
    if (this.terminalError) return
    this.terminalError = error
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    for (const handler of this.exitHandlers) handler(error)
    this.exitHandlers = []
    this.eventHandlers = []
  }

  dispose(signal: NodeJS.Signals | number = 'SIGTERM'): void {
    this.finish(new Error('pi process disposed'))
    if (this.child.killed) return
    try {
      this.child.kill(signal as any)
    } catch {
      // ignore
    }
  }

  /**
   * Human-readable stdout lines emitted before RPC NDJSON begins (e.g. Context/Skills/Extensions info).
   * Themes are typically noisy/less useful for ACP, so callers can filter as needed.
   */
  consumePreludeLines(): string[] {
    const lines = this.preludeLines.splice(0, this.preludeLines.length)
    return lines
  }

  async prompt(message: string, images: unknown[] = []): Promise<PiPromptDisposition | undefined> {
    const res = await this.request({ type: 'prompt', message, images })
    if (!res.success) throw new Error(`pi prompt failed: ${res.error ?? JSON.stringify(res.data)}`)
    const disposition =
      res.data && typeof res.data === 'object' && 'disposition' in res.data ? res.data.disposition : undefined
    return disposition === 'started' || disposition === 'queued' || disposition === 'handled' ? disposition : undefined
  }

  async steer(message: string, images: unknown[] = []): Promise<void> {
    const res = await this.request({ type: 'steer', message, images })
    if (!res.success) throw new Error(`pi steer failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  /** Remove queued steering and follow-up messages that pi has not delivered yet. */
  async clearQueue(): Promise<void> {
    const res = await this.request({ type: 'clear_queue' })
    if (!res.success) throw new Error(`pi clear_queue failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async abort(): Promise<void> {
    const res = await this.request({ type: 'abort' })
    if (!res.success) throw new Error(`pi abort failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async getState(): Promise<unknown> {
    const res = await this.request({ type: 'get_state' })
    if (!res.success) throw new Error(`pi get_state failed: ${res.error ?? JSON.stringify(res.data)}`)
    return res.data
  }

  async getAvailableModels(): Promise<unknown> {
    const res = await this.request({ type: 'get_available_models' })
    if (!res.success) throw new Error(`pi get_available_models failed: ${res.error ?? JSON.stringify(res.data)}`)
    return res.data
  }

  async setModel(provider: string, modelId: string): Promise<unknown> {
    const res = await this.request({ type: 'set_model', provider, modelId })
    if (!res.success) throw new Error(`pi set_model failed: ${res.error ?? JSON.stringify(res.data)}`)
    return res.data
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    const res = await this.request({ type: 'get_available_thinking_levels' })
    if (!res.success)
      throw new Error(`pi get_available_thinking_levels failed: ${res.error ?? JSON.stringify(res.data)}`)
    const data = res.data
    const levels = data && typeof data === 'object' && 'levels' in data ? data.levels : undefined
    if (
      !Array.isArray(levels) ||
      levels.length === 0 ||
      !levels.every(level => typeof level === 'string' && level.length > 0)
    ) {
      throw new Error('pi get_available_thinking_levels returned invalid levels')
    }
    return levels
  }

  async setThinkingLevel(level: string): Promise<void> {
    const res = await this.request({ type: 'set_thinking_level', level })
    if (!res.success) throw new Error(`pi set_thinking_level failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async setFollowUpMode(mode: 'all' | 'one-at-a-time'): Promise<void> {
    const res = await this.request({ type: 'set_follow_up_mode', mode })
    if (!res.success) throw new Error(`pi set_follow_up_mode failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async setSteeringMode(mode: 'all' | 'one-at-a-time'): Promise<void> {
    const res = await this.request({ type: 'set_steering_mode', mode })
    if (!res.success) throw new Error(`pi set_steering_mode failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async compact(customInstructions?: string): Promise<unknown> {
    const res = await this.request({ type: 'compact', customInstructions })
    if (!res.success) throw new Error(`pi compact failed: ${res.error ?? JSON.stringify(res.data)}`)
    return res.data
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    const res = await this.request({ type: 'set_auto_compaction', enabled })
    if (!res.success) throw new Error(`pi set_auto_compaction failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async getSessionStats(timeoutMs?: number): Promise<PiSessionStats> {
    const res = await this.request({ type: 'get_session_stats' }, { timeoutMs })
    if (!res.success) throw new Error(`pi get_session_stats failed: ${res.error ?? JSON.stringify(res.data)}`)
    return (res.data ?? {}) as PiSessionStats
  }

  async setSessionName(name: string): Promise<void> {
    const res = await this.request({ type: 'set_session_name', name })
    if (!res.success) throw new Error(`pi set_session_name failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async exportHtml(outputPath?: string): Promise<{ path: string }> {
    const res = await this.request({ type: 'export_html', outputPath })
    if (!res.success) throw new Error(`pi export_html failed: ${res.error ?? JSON.stringify(res.data)}`)
    const data: any = res.data
    return { path: String(data?.path ?? '') }
  }

  async switchSession(sessionPath: string): Promise<void> {
    const res = await this.request({ type: 'switch_session', sessionPath })
    if (!res.success) throw new Error(`pi switch_session failed: ${res.error ?? JSON.stringify(res.data)}`)
  }

  async getMessages(): Promise<unknown> {
    const res = await this.request({ type: 'get_messages' })
    if (!res.success) throw new Error(`pi get_messages failed: ${res.error ?? JSON.stringify(res.data)}`)
    return res.data
  }

  async getCommands(timeoutMs?: number): Promise<unknown> {
    const res = await this.request({ type: 'get_commands' }, { timeoutMs })
    if (!res.success) throw new Error(`pi get_commands failed: ${res.error ?? JSON.stringify(res.data)}`)
    return res.data
  }

  async sendExtensionUiResponse(response: PiExtensionUiResponse): Promise<void> {
    await this.writeLine(`${JSON.stringify({ type: 'extension_ui_response', ...response })}\n`)
  }

  private request(cmd: PiRpcCommand, opts?: { timeoutMs?: number }): Promise<PiRpcResponse> {
    const id = crypto.randomUUID()
    const withId = { ...cmd, id }
    const timeoutMs = opts?.timeoutMs

    const line = `${JSON.stringify(withId)}\n`

    return new Promise<PiRpcResponse>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined

      // Returns false when the id was already dropped (e.g. by the timeout), so the
      // caller can avoid settling the promise twice.
      const drop = (): boolean => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        return this.pending.delete(id)
      }

      this.pending.set(id, {
        resolve: res => {
          drop()
          resolve(res)
        },
        reject: error => {
          drop()
          reject(error)
        }
      })

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timer = undefined
          if (!this.pending.delete(id)) return
          reject(new Error(`pi ${cmd.type} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        // Never let an auxiliary request keep the event loop alive.
        timer.unref?.()
      }

      void this.writeLine(line).catch(error => {
        if (!drop()) return
        reject(error)
      })
    })
  }

  private writeLine(line: string): Promise<void> {
    if (this.terminalError) return Promise.reject(this.terminalError)
    return new Promise<void>((resolve, reject) => {
      try {
        this.child.stdin.write(line, error => {
          if (!error) return resolve()
          // A stdin that is already destroyed reports this only here, without an 'error' event.
          this.onStdinError(error)
          this.onExit(reject)
        })
      } catch (error: unknown) {
        reject(error)
      }
    })
  }
}
