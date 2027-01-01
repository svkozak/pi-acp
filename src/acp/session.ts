import type {
  ContentBlock,
  McpServer,
  PermissionOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
  Usage
} from '@agentclientprotocol/sdk/unstable'
import { RequestError } from '@agentclientprotocol/sdk/unstable'
import type { AcpClient } from './connection.js'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import {
  PiRpcProcess,
  PiRpcSpawnError,
  SESSION_STATS_TIMEOUT_MS,
  type PiRpcEvent,
  type PiSessionStats
} from '../pi-rpc/process.js'
import { toPromptError } from './prompt-error.js'
import { buildExtensionUiForm, type FormElicitationSupport } from './extension-ui-form.js'
import { SessionStore } from './session-store.js'
import {
  bashCommand,
  bashExitCode,
  bashOutputDelta,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.js'
import { toolResultToText } from './translate/pi-tools.js'
import { displayedCustomMessageText, isSavedCustomMessage, piMessageId } from './translate/pi-messages.js'

// ACP SDK clients drop the connection on messages over 32 MiB by default. Leave room for the rest
// of the message.
const MAX_DIFF_BYTES = 31 * 1024 * 1024

/**
 * The text to diff, null if the file doesn't exist, or undefined if it can't be diffed. Reading a
 * named pipe would block every session, so only regular files are read.
 */
function readDiffText(path: string): string | null | undefined {
  try {
    const stats = statSync(path)
    return stats.isFile() && stats.size <= MAX_DIFF_BYTES ? readFileSync(path, 'utf8') : undefined
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

type SessionCreateParams = {
  cwd: string
  mcpServers: McpServer[]
  conn: AcpClient
  piCommand?: string
  formElicitation?: FormElicitationSupport
}

export type StopReason = 'end_turn' | 'max_tokens' | 'cancelled'

export type PromptResult = {
  stopReason: StopReason
  usage?: Usage
}

type TokenTotals = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

const ZERO_TOKEN_TOTALS: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

type PendingTurn = {
  modelStarted: boolean
  title?: string
  // pi reported agent_settled; a later agent_start is a run pi started on its own.
  piSettled?: boolean
  settled?: boolean
  error?: Error
  completionReason: 'end_turn' | 'max_tokens'
  resolve: (result: PromptResult) => void
  reject: (err: unknown) => void
}

type QueuedTurn = {
  message: string
  images: unknown[]
  title?: string
  resolve: (result: PromptResult) => void
  reject: (err: unknown) => void
}

type PermissionResponse = Awaited<ReturnType<AcpClient['requestPermission']>>

const CONFIRM_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' }
]
const EXTENSION_UI_RAW_INPUT_KEYS = ['title', 'message', 'options', 'placeholder', 'prefill'] as const
const CHOICE_OPTION_PREFIX = 'choice-'
const METHOD_NOT_FOUND = -32601

function toTokenTotals(tokens: PiSessionStats['tokens']): TokenTotals | null {
  if (!tokens || typeof tokens !== 'object') return null
  const count = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  const input = count(tokens.input) ?? 0
  const output = count(tokens.output) ?? 0
  const cacheRead = count(tokens.cacheRead) ?? 0
  const cacheWrite = count(tokens.cacheWrite) ?? 0
  const total = count(tokens.total) ?? input + output + cacheRead + cacheWrite
  return { input, output, cacheRead, cacheWrite, total }
}

/** Per-turn token usage as the delta between two cumulative snapshots. */
function toTurnUsage(before: TokenTotals, after: TokenTotals): Usage | null {
  const delta = (next: number, prev: number) => Math.max(0, next - prev)
  const inputTokens = delta(after.input, before.input)
  const outputTokens = delta(after.output, before.output)
  const cachedReadTokens = delta(after.cacheRead, before.cacheRead)
  const cachedWriteTokens = delta(after.cacheWrite, before.cacheWrite)
  const totalTokens = delta(after.total, before.total)
  if (!inputTokens && !outputTokens && !cachedReadTokens && !cachedWriteTokens && !totalTokens) return null
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    ...(cachedReadTokens ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens ? { cachedWriteTokens } : {})
  }
}

/**
 * Map pi's `stats.contextUsage` to an ACP `usage_update`. Returns null whenever pi
 * reports no trustworthy token count (e.g. `tokens: null` right after compaction) or
 * the values are not usable integers.
 *
 * `stats.cost` is pi's cumulative session cost. Pi prices models in US dollars per million
 * tokens (see pi's docs/rpc-commands.md, "Costs are in US dollars per million tokens"), so it
 * is reported as USD. Like pi's footer, a zero cost (e.g. unpriced local models) is omitted, as is
 * a missing or unusable one.
 */
function toUsageUpdate(stats: PiSessionStats | null | undefined): SessionUpdate | null {
  const used = stats?.contextUsage?.tokens
  const size = stats?.contextUsage?.contextWindow

  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) return null
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return null

  const cost = stats?.cost
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0)
    return { sessionUpdate: 'usage_update', used, size }
  return { sessionUpdate: 'usage_update', used, size, cost: { amount: cost, currency: 'USD' } }
}

async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([promise, new Promise<void>(resolve => (timer = setTimeout(resolve, ms)))])
  } finally {
    clearTimeout(timer)
  }
}

/** `PI_ACP_THINK_HOLD_MS`: how long to hold answer text for late reasoning; 0 disables the hold. */
function answerHoldMsFromEnv(): number {
  const raw = process.env.PI_ACP_THINK_HOLD_MS?.trim()
  const ms = raw ? Number(raw) : NaN
  // setTimeout fires at once for delays it can't represent.
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 2 ** 31 - 1) : 200
}

/**
 * ACP has no neutral option kind, so a declining label (No, Cancel, Deny…) must be `reject_once`;
 * stamping every option `allow_once` tells the host a "No" is an approval. Only a leading decline
 * word or a negated approval counts: "Don't ask again" and "Never ask again" are approvals.
 */
const DECLINE_OPTION_NAME = /^\s*(?:no|deny|denied|reject|decline|cancel|abort|refuse|disallow|block|not now)\b/i
const NEGATED_APPROVAL_OPTION_NAME =
  /^\s*(?:do not|don['\u2019]?t|never)\s+(?:allow|approve|accept|run|proceed|continue)\b/i

function toPermissionOptionKind(name: string): PermissionOption['kind'] {
  return DECLINE_OPTION_NAME.test(name) || NEGATED_APPROVAL_OPTION_NAME.test(name) ? 'reject_once' : 'allow_once'
}

function findUniqueLineNumber(text: string, needle: string): number | undefined {
  if (!needle) return undefined

  const first = text.indexOf(needle)
  if (first < 0) return undefined

  const second = text.indexOf(needle, first + needle.length)
  if (second >= 0) return undefined

  let line = 1
  for (let i = 0; i < first; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function getToolPath(args: unknown): string | undefined {
  const record = args as { path?: unknown; file_path?: unknown } | null | undefined
  if (typeof record?.path === 'string') return record.path
  if (typeof record?.file_path === 'string') return record.file_path
  return undefined
}

// Match pi's current edit schema: { path, edits: [{ oldText, newText }] }, with
// legacy top-level oldText/newText still accepted. Pi also normalizes stringified edits.
// https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/tools/edit.ts
function getParsedEdits(args: unknown): Array<{ oldText: string; newText: string }> {
  const record = args as { oldText?: unknown; newText?: unknown; edits?: unknown } | null | undefined
  const parsed: Array<{ oldText: string; newText: string }> = []

  if (typeof record?.oldText === 'string' && typeof record?.newText === 'string') {
    parsed.push({ oldText: record.oldText, newText: record.newText })
  }

  let edits = record?.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits) as unknown
    } catch {
      edits = undefined
    }
  }

  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const item = edit as { oldText?: unknown; newText?: unknown } | null | undefined
      if (typeof item?.oldText === 'string' && typeof item?.newText === 'string') {
        parsed.push({ oldText: item.oldText, newText: item.newText })
      }
    }
  }

  return parsed
}

function getEditOldTexts(args: unknown): string[] {
  const record = args as { oldText?: unknown; edits?: unknown } | null | undefined
  const oldTexts = getParsedEdits(args).map(edit => edit.oldText)

  if (typeof record?.oldText === 'string' && !oldTexts.includes(record.oldText)) oldTexts.push(record.oldText)

  let edits = record?.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits) as unknown
    } catch {
      edits = undefined
    }
  }

  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const oldText = (edit as { oldText?: unknown } | null | undefined)?.oldText
      if (typeof oldText === 'string' && !oldTexts.includes(oldText)) oldTexts.push(oldText)
    }
  }

  return oldTexts
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function toToolCallLocations(
  toolName: string,
  args: unknown,
  cwd: string,
  line?: number
): ToolCallLocation[] | undefined {
  const path = getToolPath(args)
  if (!path) return undefined

  if (toolName === 'read') {
    // pi's offset and ACP's line are both 1-based.
    const offset = (args as { offset?: unknown }).offset
    line = isPositiveSafeInt(offset) ? offset : undefined
  }

  const resolvedPath = isAbsolute(path) ? path : resolvePath(cwd, path)
  return [{ path: resolvedPath, ...(typeof line === 'number' ? { line } : {}) }]
}

export function toToolCallTitle(toolName: string, args: unknown): string {
  const path = getToolPath(args)?.trim()
  if (!path || (args as { pattern?: unknown }).pattern !== undefined) return toolName

  if (toolName === 'read') {
    const record = args as { offset?: unknown; limit?: unknown }
    const offset = isPositiveSafeInt(record.offset) ? record.offset : undefined
    const limit = isPositiveSafeInt(record.limit) ? record.limit : undefined
    if (offset !== undefined && limit !== undefined) {
      if (limit - 1 <= Number.MAX_SAFE_INTEGER - offset) {
        return `${toolName} ${path} (${offset} - ${offset + (limit - 1)})`
      }
    } else if (limit !== undefined) {
      return `${toolName} ${path} (1 - ${limit})`
    } else if (offset !== undefined) {
      return `${toolName} ${path} (from line ${offset})`
    }
  }

  return `${toolName} ${path}`
}

export class SessionManager {
  private sessions = new Map<string, PiAcpSession>()
  private readonly store = new SessionStore()

  /** Dispose all sessions and their underlying pi subprocesses. */
  disposeAll(): void {
    for (const [id] of this.sessions) this.close(id)
  }

  /** Get a registered session if it exists (no throw). */
  maybeGet(sessionId: string): PiAcpSession | undefined {
    return this.sessions.get(sessionId)
  }

  /**
   * Dispose a session's underlying pi process and remove it from the manager.
   * Used when clients explicitly reload a session and we want a fresh pi subprocess.
   */
  close(sessionId: string): void {
    const s = this.sessions.get(sessionId)
    if (!s) return
    s.dispose()
    this.sessions.delete(sessionId)
  }

  async create(params: SessionCreateParams): Promise<PiAcpSession> {
    // Let pi manage session persistence in its default location (~/.pi/agent/sessions/...)
    // so sessions are visible to the regular `pi` CLI.
    let proc: PiRpcProcess
    try {
      proc = await PiRpcProcess.spawn({
        cwd: params.cwd,
        piCommand: params.piCommand
      })
    } catch (e) {
      if (e instanceof PiRpcSpawnError) {
        throw RequestError.internalError({ code: e.code }, e.message)
      }
      throw e
    }

    let state: any = null
    try {
      state = (await proc.getState()) as any
    } catch {
      state = null
    }

    const sessionId = typeof state?.sessionId === 'string' ? state.sessionId : crypto.randomUUID()
    const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null

    if (sessionFile) {
      this.store.upsert({ sessionId, cwd: params.cwd, sessionFile })
    }

    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc,
      conn: params.conn,
      autoTitle: true,
      announced: false,
      formElicitation: params.formElicitation
    })

    this.sessions.set(sessionId, session)
    return session
  }

  get(sessionId: string): PiAcpSession {
    const s = this.sessions.get(sessionId)
    if (!s) throw RequestError.invalidParams(`Unknown sessionId: ${sessionId}`)
    return s
  }

  /**
   * Used by session/load: create a session object bound to an existing sessionId/proc
   * if it isn't already registered.
   */
  getOrCreate(sessionId: string, params: SessionCreateParams & { proc: PiRpcProcess }): PiAcpSession {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (existing.proc !== params.proc) params.proc.dispose()
      return existing
    }

    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc: params.proc,
      conn: params.conn,
      autoTitle: false,
      announced: false,
      restored: true,
      formElicitation: params.formElicitation
    })

    this.sessions.set(sessionId, session)
    return session
  }
}

export class PiAcpSession {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: McpServer[]

  private startupInfo: string | null = null
  private announced: boolean
  // `customMessage`: the pi message behind the update, which a session/load replay may already have shown.
  private readonly heldUpdates: Array<{ update: SessionUpdate; customMessage?: unknown }> = []
  private readonly announcedSignal: { promise: Promise<void>; resolve: () => void } = (() => {
    let resolve = () => {}
    const promise = new Promise<void>(r => (resolve = r))
    return { promise, resolve }
  })()
  private startupInfoSent = false
  private initialTitlePending: boolean
  private lastPublishedTitle: string | null | undefined
  private titleUpdateQueue: Promise<void> = Promise.resolve()

  readonly proc: PiRpcProcess
  private readonly conn: AcpClient

  private readonly formElicitation: FormElicitationSupport

  // Used to map abort semantics to ACP stopReason.
  // Applies to the currently running turn.
  private cancelRequested = false
  // Bumped by cancel(), so a prompt still waiting for the session to be announced is cancelled too.
  private cancelCount = 0

  // Current in-flight turn (if any). Additional prompts are queued.
  private pendingTurn: PendingTurn | null = null
  // pi is running work no prompt of ours started, e.g. an extension command's sendUserMessage
  // that began after the command reported `handled`. Prompts wait for it to settle, since pi
  // rejects a prompt sent while it runs.
  private untrackedRun = false
  private readonly steersInFlight = new Set<Promise<void>>()
  private disposed = false
  private terminalError: Error | null = null

  /** The session was closed or its pi process exited; it takes no more prompts. */
  get isClosed(): boolean {
    return this.disposed || this.terminalError !== null
  }
  private unsubscribeEvents: () => void = () => {}
  private unsubscribeExit: () => void = () => {}
  private readonly turnQueue: QueuedTurn[] = []
  // Status of each tool call reported to the client that has not finished yet. pi finishes
  // streaming a call's arguments (toolcall_*) before tool_execution_start, so streamed calls are
  // `pending` and executing ones `in_progress`, except while a dialog holds them (see
  // withToolCallsHeldForDialog).
  private currentToolCalls = new Map<string, 'pending' | 'in_progress'>()

  // For ACP diff support: capture file contents before edit/write mutations,
  // then emit ToolCallContent {type:"diff"}. Compatible structured edit/write
  // events may need to be implemented in pi in the future.
  private fileSnapshots = new Map<string, { path: string; oldText: string | null }>()
  private fileMutationToolCallIds = new Set<string>()
  private bashToolCallIds = new Set<string>()
  private toolCallsAwaitingOutput = new Set<string>()
  private toolCallsHeldByDialog = new Set<string>()
  private openExtensionDialogs = 0
  private bashOutputSnapshots = new Map<string, string>()

  // Ensure `session/update` notifications are sent in order and can be awaited
  // before completing a `session/prompt` request.
  private lastEmit: Promise<void> = Promise.resolve()
  private emitQueueDepth = 0
  private deliveryLatencyMs: number | null = null
  private deltaBuffer: {
    sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'
    text: string
    messageId: string | undefined
  } | null = null
  private assistantMessageId: string | undefined
  private deltaFlushTimer: ReturnType<typeof setTimeout> | null = null

  private static readonly deltaFlushMinMs = 100
  private static readonly deltaFlushMaxMs = 250
  private static readonly deltaFlushMaxChars = 16 * 1024

  private lastUsageUpdate: string | null = null
  private usageRequestsRunning = false
  private usageWaiters: Array<() => void> = []
  // Bumped when the context changes; a stats request started at the current version is current.
  private usageVersion = 0
  private currentUsageRequest: { version: number; done: Promise<void> } | null = null
  // Cumulative session tokens from the last stats response; null until known on a restored session.
  private cumulativeTokens: TokenTotals | null
  private turnStartTokens: TokenTotals | null = null
  private turnBaselinePromise: Promise<TokenTotals | null> | null = null

  // Some providers send reasoning after the answer has started, and pi appends it to the message's
  // thinking block. Clients render chunks in arrival order, so that would split the thought block
  // around the first words of the answer. Hold the answer briefly while reasoning may still arrive.
  private readonly answerHoldMs = answerHoldMsFromEnv()
  private messageHasThinking = false
  private answerShown = false
  private heldAnswer = ''
  private heldAnswerIndex: number | undefined
  private heldAnswerSince = 0
  private answerHoldTimer: NodeJS.Timeout | null = null

  constructor(opts: {
    sessionId: string
    cwd: string
    mcpServers: McpServer[]
    proc: PiRpcProcess
    conn: AcpClient
    autoTitle?: boolean
    /** False until the client knows the session; see announce(). */
    announced?: boolean
    /** A process resuming prior history, so cumulative tokens must be read before the first turn. */
    restored?: boolean
    formElicitation?: FormElicitationSupport
  }) {
    this.sessionId = opts.sessionId
    this.cwd = opts.cwd
    this.mcpServers = opts.mcpServers
    this.proc = opts.proc
    this.conn = opts.conn
    this.initialTitlePending = opts.autoTitle ?? false
    this.announced = opts.announced ?? true
    if (this.announced) this.announcedSignal.resolve()
    this.cumulativeTokens = opts.restored ? null : { ...ZERO_TOKEN_TOTALS }
    this.formElicitation = opts.formElicitation ?? { enabled: false }

    this.unsubscribeEvents = this.proc.onEvent(ev => this.handlePiEvent(ev))
    this.unsubscribeExit = this.proc.onExit?.(error => this.fail(error)) ?? (() => {})
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelRequested = true
    this.unsubscribeEvents()
    this.unsubscribeExit()
    this.settleTurns()
    this.proc.dispose?.()
  }

  private settleTurns(error?: Error): void {
    this.announcedSignal.resolve()
    this.releaseAnswer()
    const turns = [...(this.pendingTurn ? [this.pendingTurn] : []), ...this.turnQueue.splice(0)]
    this.pendingTurn = null
    this.emit({ sessionUpdate: 'session_info_update', _meta: { piAcp: { queueDepth: 0, running: false } } })
    const delivered = this.flushEmits()
    for (const turn of turns) {
      if (error) void delivered.then(() => turn.reject(error))
      else turn.resolve({ stopReason: 'cancelled' })
    }
  }

  private fail(error: Error): void {
    if (this.disposed || this.terminalError) return
    this.failUnfinishedToolCalls()
    this.terminalError = toPromptError(error)
    this.settleTurns(this.cancelRequested ? undefined : this.terminalError)
  }

  setStartupInfo(text: string) {
    this.startupInfo = text
    this.startupInfoSent = false
  }

  /**
   * Best-effort attempt to send startup info outside of a prompt turn.
   * Some clients (e.g. Zed) may only render agent messages once the UI is ready;
   * callers can invoke this shortly after session/new returns.
   */
  sendStartupInfoIfPending(): void {
    if (this.startupInfoSent || !this.startupInfo) return
    this.startupInfoSent = true

    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: this.startupInfo }
    })
  }

  async prompt(message: string, images: unknown[] = [], title?: string): Promise<StopReason> {
    return (await this.promptWithUsage(message, images, title)).stopReason
  }

  async promptWithUsage(message: string, images: unknown[] = [], title?: string): Promise<PromptResult> {
    if (this.terminalError) throw this.terminalError
    if (this.disposed) throw RequestError.invalidParams(`Session is closed: ${this.sessionId}`)
    // A prompt that arrives while session/load replays history runs once the session is announced,
    // so its output isn't held past the end of its turn.
    if (!this.announced) {
      const cancelCount = this.cancelCount
      await this.announcedSignal.promise
      if (this.terminalError) throw this.terminalError
      if (this.disposed) throw RequestError.invalidParams(`Session is closed: ${this.sessionId}`)
      if (this.cancelCount !== cancelCount) return { stopReason: 'cancelled' }
    }
    const turnPromise = new Promise<PromptResult>((resolve, reject) => {
      const queued: QueuedTurn = { message, images, title, resolve, reject }

      // If a turn is already running, enqueue.
      if (this.pendingTurn || this.untrackedRun) {
        this.turnQueue.push(queued)

        // Best-effort: notify client that a prompt was queued.
        // This doesn't work in Zed yet, needs to be revisited
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `Queued message (position ${this.turnQueue.length}).`
          }
        })

        // Also publish queue depth via session info metadata.
        // This also not visible in the client
        this.emit({
          sessionUpdate: 'session_info_update',
          _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
        })

        return
      }

      // No turn is running; start immediately.
      this.startTurn(queued)
    })

    return turnPromise
  }

  // pi delivers steering messages sent while it is idle, or while a run is being cancelled, with the
  // next prompt, so only a run pi hasn't finished takes them.
  get isRunning(): boolean {
    if (this.cancelRequested) return false
    return this.untrackedRun || (this.pendingTurn !== null && !this.pendingTurn.piSettled)
  }

  /** Inject a message into the running turn. Callers must check `isRunning` first. */
  async steer(message: string, images: unknown[] = []): Promise<void> {
    const steer = this.proc.steer(message, images)
    this.steersInFlight.add(steer)
    try {
      await steer
    } finally {
      this.steersInFlight.delete(steer)
    }
  }

  async cancel(): Promise<void> {
    // Cancel current and clear any queued prompts.
    this.cancelRequested = true
    this.cancelCount++

    if (this.turnQueue.length) {
      const queued = this.turnQueue.splice(0, this.turnQueue.length)
      for (const t of queued) t.resolve({ stopReason: 'cancelled' })

      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Cleared queued prompts.' }
      })
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: Boolean(this.pendingTurn) || this.untrackedRun } }
      })
    }

    // pi keeps queued steering messages across an abort and delivers them with the next prompt.
    // Not awaited before abort, so a new prompt can't slip in between and be aborted. pi handles
    // commands concurrently, so steers it hasn't queued yet must finish first or clear_queue misses them.
    const steers = [...this.steersInFlight]
    const clear = () => this.proc.clearQueue().catch(() => {})
    const cleared = steers.length
      ? Promise.allSettled(steers).then(clear)
      : this.pendingTurn || this.untrackedRun
        ? clear()
        : undefined

    // Abort the currently running turn (if any). If nothing is running, this is a no-op.
    await Promise.all([cleared, this.proc.abort()])
  }

  async setSessionName(name: string): Promise<void> {
    return this.enqueueTitleUpdate(async () => {
      await this.proc.setSessionName(name)
      this.publishTitle(name)
    })
  }

  private enqueueTitleUpdate(update: () => Promise<void>): Promise<void> {
    const result = this.titleUpdateQueue.then(update)
    this.titleUpdateQueue = result.catch(() => {})
    return result
  }

  publishTitle(title: string | null, updatedAt: string | null = new Date().toISOString()): Promise<void> {
    if (this.lastPublishedTitle === title) return this.lastEmit
    this.lastPublishedTitle = title
    this.emit({
      sessionUpdate: 'session_info_update',
      title,
      ...(updatedAt ? { updatedAt } : {})
    })
    return this.lastEmit
  }

  private async maybeAutoTitle(title?: string): Promise<void> {
    if (!this.initialTitlePending || !title) return
    this.initialTitlePending = false

    try {
      await this.enqueueTitleUpdate(async () => {
        const state = (await this.proc.getState()) as { sessionName?: unknown } | null
        const currentTitle = typeof state?.sessionName === 'string' ? state.sessionName.trim() : ''
        if (currentTitle) {
          this.publishTitle(currentTitle)
          return
        }
        if (this.lastPublishedTitle) return

        await this.proc.setSessionName(title)
        this.publishTitle(title)
      })
    } catch {
      // Auto-titling is best-effort and must not fail the completed prompt.
    }
  }

  /**
   * Sends the startup info and any updates held since the session started. Clients ignore updates
   * for a session they don't know yet, so pi's early output (e.g. an extension's session_start
   * message) waits for the session/new or session/load response. Extension messages that the
   * replayed history (session/load) already showed are not sent again.
   */
  announce(replayedHistory: unknown[] = []): void {
    if (this.announced) return
    // Batched text was streamed before the announcement, so it is held in order with the rest.
    this.flushDeltaBuffer()
    this.announced = true
    this.sendStartupInfoIfPending()
    const replayed = [...replayedHistory]
    for (const { update, customMessage } of this.heldUpdates.splice(0)) {
      const saved = customMessage ? replayed.findIndex(m => isSavedCustomMessage(m, customMessage)) : -1
      if (saved === -1) this.emitImmediate(update)
      else replayed.splice(saved, 1)
    }
    this.announcedSignal.resolve()
  }

  private emitImmediate(update: SessionUpdate, customMessage?: unknown): void {
    if (this.disposed) return
    if (!this.announced) {
      this.heldUpdates.push({ update, customMessage })
      return
    }
    // Serialize update delivery.
    this.emitQueueDepth += 1
    this.lastEmit = this.lastEmit
      .then(async () => {
        if (this.disposed) return
        const startedAt = Date.now()
        await this.conn.sessionUpdate({
          sessionId: this.sessionId,
          update
        })
        const elapsed = Date.now() - startedAt
        this.deliveryLatencyMs =
          this.deliveryLatencyMs === null ? elapsed : this.deliveryLatencyMs * 0.75 + elapsed * 0.25
      })
      .catch(() => {
        // Ignore notification errors (client may have gone away). We still want
        // prompt completion.
      })
      .finally(() => {
        this.emitQueueDepth = Math.max(0, this.emitQueueDepth - 1)
      })
  }

  private deltaFlushDelayMs(): number {
    // Adapt to both queued notifications and slow delivery. This keeps fast
    // clients responsive while preventing token-rate producers from creating
    // an unbounded promise and transport backlog.
    const pressure = Math.max(this.emitQueueDepth, Math.ceil((this.deliveryLatencyMs ?? 0) / 20))
    return Math.min(PiAcpSession.deltaFlushMaxMs, PiAcpSession.deltaFlushMinMs * Math.max(1, pressure))
  }

  private flushDeltaBuffer(): void {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer)
      this.deltaFlushTimer = null
    }
    const buffered = this.deltaBuffer
    this.deltaBuffer = null
    if (!buffered) return
    this.emitImmediate({
      sessionUpdate: buffered.sessionUpdate,
      ...(buffered.messageId ? { messageId: buffered.messageId } : {}),
      content: { type: 'text', text: buffered.text } satisfies ContentBlock
    })
  }

  private currentAssistantMessageId(): string {
    if (!this.assistantMessageId) this.assistantMessageId = crypto.randomUUID()
    return this.assistantMessageId
  }

  private emitDelta(
    sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk',
    text: string,
    messageId?: string
  ): void {
    if (!text) return
    if (
      this.deltaBuffer &&
      (this.deltaBuffer.sessionUpdate !== sessionUpdate || this.deltaBuffer.messageId !== messageId)
    )
      this.flushDeltaBuffer()
    // An idle stream sends its first delta at once; deltas within the following window are batched.
    if (!this.deltaBuffer && !this.deltaFlushTimer && this.emitQueueDepth === 0) {
      this.emitImmediate({
        sessionUpdate,
        ...(messageId ? { messageId } : {}),
        content: { type: 'text', text } satisfies ContentBlock
      })
      this.deltaFlushTimer = setTimeout(() => this.flushDeltaBuffer(), this.deltaFlushDelayMs())
      return
    }
    if (!this.deltaBuffer) this.deltaBuffer = { sessionUpdate, text: '', messageId }
    this.deltaBuffer.text += text
    if (this.deltaBuffer.text.length >= PiAcpSession.deltaFlushMaxChars) {
      this.flushDeltaBuffer()
      return
    }
    if (!this.deltaFlushTimer) {
      this.deltaFlushTimer = setTimeout(() => this.flushDeltaBuffer(), this.deltaFlushDelayMs())
    }
  }

  private emit(update: SessionUpdate, customMessage?: unknown): void {
    // Structured events are ordering boundaries. Flush all preceding model
    // text before queueing the event, then start a fresh delta batch afterward.
    this.flushDeltaBuffer()
    this.emitImmediate(update, customMessage)
  }

  private async flushEmits(): Promise<void> {
    this.flushDeltaBuffer()
    await this.lastEmit
  }

  /**
   * Best-effort: publish the real pi context-window occupancy as ACP `usage_update`, even if it
   * is unchanged. Queued updates are flushed even when the stats query fails or times out, so
   * callers can await this before resolving `session/prompt`.
   */
  async publishContextUsage(): Promise<void> {
    // Callers publish after changes pi reports no event for, such as a model switch, so don't
    // reuse a request already in flight.
    this.usageVersion++
    this.lastUsageUpdate = null
    await waitAtMost(this.refreshContextUsage(), SESSION_STATS_TIMEOUT_MS)
    await this.flushEmits()
  }

  /**
   * Fetch fresh stats and publish them if they changed. This also runs as each message of a turn
   * ends, so clients see usage grow with each prompt, response and tool result; pi persists a
   * message before its `message_end` reaches us, so the stats include it. Requests run one at a
   * time, so results can't arrive out of order. A caller shares the request in flight if no message
   * ended since it started, and otherwise the next one.
   */
  private refreshContextUsage(): Promise<void> {
    const current = this.currentUsageRequest
    if (current && current.version === this.usageVersion) return current.done
    const done = new Promise<void>(resolve => this.usageWaiters.push(resolve))
    if (!this.usageRequestsRunning) void this.runUsageRequests()
    return done
  }

  private async runUsageRequests(): Promise<void> {
    this.usageRequestsRunning = true
    try {
      while (this.usageWaiters.length) {
        const waiters = this.usageWaiters.splice(0)
        if (!this.disposed && !this.terminalError) {
          const done = this.publishUsageIfChanged()
          this.currentUsageRequest = { version: this.usageVersion, done }
          await done
          this.currentUsageRequest = null
        }
        for (const resolve of waiters) resolve()
      }
    } finally {
      this.usageRequestsRunning = false
    }
  }

  private async publishUsageIfChanged(): Promise<void> {
    try {
      // Older/stubbed pi processes may not expose the stats RPC at all.
      if (typeof this.proc.getSessionStats !== 'function') return
      const stats = await this.proc.getSessionStats(SESSION_STATS_TIMEOUT_MS)
      const tokens = toTokenTotals(stats?.tokens)
      if (tokens) this.cumulativeTokens = tokens
      const update = toUsageUpdate(stats)
      const key = update && JSON.stringify(update)
      if (!update || key === this.lastUsageUpdate) return
      this.lastUsageUpdate = key
      this.emit(update)
    } catch {
      // Context usage is auxiliary; never fail or delay the turn because of it.
    }
  }

  // Settling can start the next queued turn. If that throws, fail the session loudly rather than
  // leaving the queue stalled with an unhandled rejection.
  private settleTurnGuarded(turn: PendingTurn, handled = false): void {
    void this.settleTurn(turn, handled).catch(err => this.fail(err instanceof Error ? err : new Error(String(err))))
  }

  private async settleTurn(turn: PendingTurn, handled = false): Promise<void> {
    if (this.pendingTurn !== turn || (handled && turn.modelStarted)) return

    // Deliver pi events and context usage before settling the ACP request. A refresh may already
    // be in flight, so bound the whole wait rather than each request.
    this.releaseAnswer()
    await waitAtMost(this.refreshContextUsage(), SESSION_STATS_TIMEOUT_MS)
    await this.flushEmits()
    if (this.disposed || this.terminalError || this.pendingTurn !== turn) return
    if (handled && turn.modelStarted) return
    if (!this.cancelRequested && turn.error) {
      this.settleTurns(turn.error)
      return
    }
    if (turn.settled) return
    turn.settled = true

    const reason: StopReason = this.cancelRequested ? 'cancelled' : turn.completionReason
    const usage = await this.turnUsage()
    turn.resolve({ stopReason: reason, ...(usage ? { usage } : {}) })
    this.pendingTurn = null
    // A run pi started while this turn settled (e.g. from an agent_settled hook) goes first.
    if (!this.untrackedRun) this.startNextQueuedTurn()
  }

  private async turnUsage(): Promise<Usage | undefined> {
    const after = this.cumulativeTokens
    if (!after) return undefined
    const before = this.turnStartTokens ?? (this.turnBaselinePromise ? await this.turnBaselinePromise : null)
    if (!before) return undefined
    return toTurnUsage(before, after) ?? undefined
  }

  private startNextQueuedTurn(): void {
    const next = this.turnQueue.shift()
    if (next) {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Starting queued message. (${this.turnQueue.length} remaining)` }
      })
      this.startTurn(next)
    } else {
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: false } }
      })
    }
  }

  private emitBashToolCall(params: {
    sessionUpdate: 'tool_call' | 'tool_call_update'
    toolCallId: string
    toolName: string
    args: unknown
    status: 'pending' | 'in_progress'
    locations?: ToolCallLocation[]
    includeTerminal: boolean
  }): void {
    this.bashToolCallIds.add(params.toolCallId)
    this.emit({
      sessionUpdate: params.sessionUpdate,
      toolCallId: params.toolCallId,
      title: bashCommand(params.args) ?? params.toolName,
      kind: 'execute',
      status: params.status,
      locations: params.locations,
      rawInput: params.args,
      ...(params.includeTerminal ? { content: bashTerminalContent(params.toolCallId) } : {}),
      ...(params.includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {})
    })
  }

  private emitBashOutputUpdate(params: {
    toolCallId: string
    status: 'in_progress' | 'completed' | 'failed'
    result: unknown
    isError?: boolean
  }): void {
    const text = bashResultText(params.result)
    const previous = this.bashOutputSnapshots.get(params.toolCallId) ?? ''
    const delta = bashOutputDelta(previous, text)
    this.bashOutputSnapshots.set(params.toolCallId, text)

    this.emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: params.toolCallId,
      status: params.status,
      _meta: {
        ...(delta ? bashTerminalOutputMeta(params.toolCallId, delta) : {}),
        ...(params.status === 'completed' || params.status === 'failed'
          ? bashTerminalExitMeta(params.toolCallId, bashExitCode(params.result, Boolean(params.isError)))
          : {})
      }
    })
  }

  /** Sends held answer text. Once any answer text is shown, the rest of the message streams directly. */
  private releaseAnswer(): void {
    if (this.answerHoldTimer) clearTimeout(this.answerHoldTimer)
    this.answerHoldTimer = null
    this.heldAnswerIndex = undefined
    const text = this.heldAnswer
    this.heldAnswer = ''
    if (!text) return
    this.answerShown = true
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      messageId: this.currentAssistantMessageId(),
      content: { type: 'text', text }
    })
  }

  private holdAnswer(): void {
    if (this.answerHoldTimer) clearTimeout(this.answerHoldTimer)
    // Late reasoning extends the hold, but never past a few hold periods.
    const left = this.heldAnswerSince + 5 * this.answerHoldMs - Date.now()
    this.answerHoldTimer = setTimeout(() => this.releaseAnswer(), Math.max(0, Math.min(this.answerHoldMs, left)))
  }

  /**
   * A call whose stream was aborted or failed is never executed, so pi sends no
   * tool_execution_end for it. Close such calls once the run is over, or the client
   * keeps showing them as running.
   */
  private failUnfinishedToolCalls(): void {
    for (const toolCallId of [...this.currentToolCalls.keys()]) {
      this.emit({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
      this.cleanupToolCall(toolCallId)
    }
  }

  private cleanupToolCall(toolCallId: string): void {
    this.currentToolCalls.delete(toolCallId)
    this.toolCallsAwaitingOutput.delete(toolCallId)
    this.toolCallsHeldByDialog.delete(toolCallId)
    this.fileSnapshots.delete(toolCallId)
    this.fileMutationToolCallIds.delete(toolCallId)
    this.bashToolCallIds.delete(toolCallId)
    this.bashOutputSnapshots.delete(toolCallId)
  }

  private startTurn(t: QueuedTurn): void {
    this.cancelRequested = false
    this.turnStartTokens = this.cumulativeTokens
    this.turnBaselinePromise = this.turnStartTokens
      ? null
      : this.proc
          .getSessionStats(SESSION_STATS_TIMEOUT_MS)
          .then(stats => toTokenTotals(stats?.tokens))
          .catch(() => null)

    const turn: PendingTurn = {
      modelStarted: false,
      title: t.title,
      resolve: t.resolve,
      reject: t.reject,
      completionReason: 'end_turn'
    }
    this.pendingTurn = turn
    void this.maybeAutoTitle(t.title)

    // Publish queue depth (0 because we're starting the turn now).
    this.emit({
      sessionUpdate: 'session_info_update',
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
    })

    // Completion is normally determined by pi events, not the RPC response: retry,
    // compaction, or queued continuations may emit multiple `agent_end` events before
    // `agent_settled`. Input handled without model work emits no `agent_settled`.
    this.proc.prompt(t.message, t.images).then(
      disposition => {
        if (disposition === 'handled') this.settleTurnGuarded(turn, true)
      },
      err => {
        if (this.disposed || this.terminalError || this.pendingTurn !== turn) return
        const error = toPromptError(err)
        this.settleTurns(this.cancelRequested ? undefined : error)
      }
    )
  }

  private handlePiEvent(ev: PiRpcEvent) {
    if (this.disposed || this.terminalError) return
    const type = String((ev as any).type ?? '')

    // Anything but a streaming delta ends the hold, so held text keeps its place in the stream.
    if (type !== 'message_update') this.releaseAnswer()

    switch (type) {
      case 'message_start': {
        this.messageHasThinking = false
        this.answerShown = false
        if ((ev as any).message?.role === 'assistant') {
          this.assistantMessageId = piMessageId(this.sessionId, ev.message)
        }
        break
      }

      case 'message_end': {
        if ((ev as any).message?.role === 'assistant') this.assistantMessageId = undefined
        this.usageVersion++
        void this.refreshContextUsage()
        const message = ev.message
        const customText = displayedCustomMessageText(message)
        if (customText) {
          this.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: customText } }, message)
        }
        if (
          !this.pendingTurn ||
          this.pendingTurn.piSettled ||
          !message ||
          typeof message !== 'object' ||
          !('role' in message) ||
          message.role !== 'assistant'
        )
          break
        const reason = stringProp(message, 'stopReason')
        this.pendingTurn.completionReason = reason === 'length' ? 'max_tokens' : 'end_turn'
        if (reason === 'error') this.pendingTurn.error = toPromptError(stringProp(message, 'errorMessage'))
        else if (reason === 'aborted') this.cancelRequested = true
        else if (reason) this.pendingTurn.error = undefined
        break
      }

      case 'session_info_changed': {
        const name = (ev as { name?: unknown }).name
        if (typeof name === 'string' || name === undefined) this.publishTitle(name ?? null)
        break
      }

      case 'message_update': {
        const ame = (ev as any).assistantMessageEvent

        // Stream assistant text.
        if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
          if (this.answerShown || !this.messageHasThinking || this.answerHoldMs === 0) {
            this.answerShown = true
            this.emitDelta('agent_message_chunk', ame.delta, this.currentAssistantMessageId())
          } else {
            if (!this.heldAnswer) {
              this.heldAnswerIndex = typeof ame.contentIndex === 'number' ? ame.contentIndex : undefined
              this.heldAnswerSince = Date.now()
            }
            this.heldAnswer += ame.delta
            if (!this.answerHoldTimer) this.holdAnswer()
          }
          break
        }

        if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string') {
          this.messageHasThinking = true
          // A thinking block after the held text is a new block, not late reasoning.
          const newBlock =
            typeof ame.contentIndex === 'number' &&
            this.heldAnswerIndex !== undefined &&
            ame.contentIndex > this.heldAnswerIndex
          if (newBlock) this.releaseAnswer()
          this.emitDelta('agent_thought_chunk', ame.delta, this.currentAssistantMessageId())
          // Late reasoning is still arriving: keep holding the answer.
          if (this.answerHoldTimer) this.holdAnswer()
          break
        }

        // Surface tool calls ASAP so clients (e.g. Zed) can show a tool-in-use/loading UI
        // while the model is still streaming tool call args.
        if (ame?.type === 'toolcall_start' || ame?.type === 'toolcall_delta' || ame?.type === 'toolcall_end') {
          this.releaseAnswer()
          const toolCall =
            // pi sometimes includes the tool call directly on the event
            (ame as any)?.toolCall ??
            // ...and always includes it in the partial assistant message at contentIndex
            (ame as any)?.partial?.content?.[(ame as any)?.contentIndex ?? 0] ??
            // pi >= 0.84 drops `partial`; its toolcall_start names the call at the top level.
            (ame.type === 'toolcall_start' ? { id: (ame as any).id, name: (ame as any).toolName } : undefined)

          const toolCallId = String((toolCall as any)?.id ?? '')
          const toolName = String((toolCall as any)?.name ?? 'tool')

          if (toolCallId) {
            const rawInput =
              (toolCall as any)?.arguments && typeof (toolCall as any).arguments === 'object'
                ? (toolCall as any).arguments
                : (() => {
                    const s = String((toolCall as any)?.partialArgs ?? '')
                    if (!s) return undefined
                    try {
                      return JSON.parse(s)
                    } catch {
                      return { partialArgs: s }
                    }
                  })()

            const complete = ame.type === 'toolcall_end'
            const locations = complete ? toToolCallLocations(toolName, rawInput, this.cwd) : undefined
            const title = complete ? toToolCallTitle(toolName, rawInput) : undefined
            const existingStatus = this.currentToolCalls.get(toolCallId)
            // Keep the status already reported for this call.
            const status = existingStatus ?? 'pending'

            if (isBashTool(toolName)) {
              if (!existingStatus) this.currentToolCalls.set(toolCallId, 'pending')
              this.emitBashToolCall({
                sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
                toolCallId,
                toolName,
                args: rawInput,
                status,
                locations,
                includeTerminal: !existingStatus
              })
            } else if (!existingStatus) {
              this.currentToolCalls.set(toolCallId, 'pending')
              this.emit({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: title ?? toolName,
                kind: toToolKind(toolName),
                status,
                locations,
                rawInput
              })
            } else {
              // Best-effort: keep rawInput updated while args are streaming.
              // Keep the existing status (pending or in_progress).
              this.emit({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                ...(title ? { title } : {}),
                status,
                locations,
                rawInput
              })
            }
          }

          break
        }

        // Ignore other delta/event types for now.
        break
      }

      case 'tool_execution_start': {
        const toolCallId = String((ev as any).toolCallId ?? crypto.randomUUID())
        const toolName = String((ev as any).toolName ?? 'tool')
        const args = (ev as any).args
        this.toolCallsAwaitingOutput.add(toolCallId)
        let line: number | undefined

        if (isBashTool(toolName)) {
          const locations = toToolCallLocations(toolName, args, this.cwd)
          const existingStatus = this.currentToolCalls.get(toolCallId)
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emitBashToolCall({
            sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
            toolCallId,
            toolName,
            args,
            status: 'in_progress',
            locations,
            includeTerminal: !existingStatus
          })
          break
        }

        // Capture pre-mutation file contents so we can emit a structured ACP diff.
        const isFileMutation = toolName === 'edit' || toolName === 'write'
        if (isFileMutation) {
          this.fileMutationToolCallIds.add(toolCallId)
          const p = getToolPath(args)
          if (p) {
            const abs = isAbsolute(p) ? p : resolvePath(this.cwd, p)
            const oldText = readDiffText(abs)
            if (oldText !== undefined) this.fileSnapshots.set(toolCallId, { path: p, oldText })
            if (oldText && toolName === 'edit') {
              for (const needle of getEditOldTexts(args)) {
                line = findUniqueLineNumber(oldText, needle)
                if (typeof line === 'number') break
              }
            }
          }
        }

        const locations = toToolCallLocations(toolName, args, this.cwd, line)
        const title = toToolCallTitle(toolName, args)

        // If we already surfaced the tool call while the model streamed it, just transition.
        if (!this.currentToolCalls.has(toolCallId)) {
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emit({
            sessionUpdate: 'tool_call',
            toolCallId,
            title,
            kind: toToolKind(toolName),
            status: 'in_progress',
            locations,
            rawInput: args
          })
        } else {
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emit({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            title,
            status: 'in_progress',
            locations,
            rawInput: args
          })
        }

        break
      }

      case 'tool_execution_update': {
        const toolCallId = String((ev as any).toolCallId ?? '')
        if (!toolCallId) break

        this.toolCallsAwaitingOutput.delete(toolCallId)
        this.toolCallsHeldByDialog.delete(toolCallId)
        if (this.currentToolCalls.has(toolCallId)) this.currentToolCalls.set(toolCallId, 'in_progress')

        const partial = (ev as any).partialResult
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({ toolCallId, status: 'in_progress', result: partial })
          break
        }

        const text = this.fileMutationToolCallIds.has(toolCallId) ? '' : toolResultToText(partial)

        this.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          content: text
            ? ([{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[])
            : undefined,
          ...(this.fileMutationToolCallIds.has(toolCallId) ? {} : { rawOutput: partial })
        })
        break
      }

      case 'tool_execution_end': {
        const toolCallId = String((ev as any).toolCallId ?? '')
        if (!toolCallId) break

        const result = (ev as any).result
        const isError = Boolean((ev as any).isError)
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({
            toolCallId,
            status: isError ? 'failed' : 'completed',
            result,
            isError
          })
          this.cleanupToolCall(toolCallId)
          break
        }

        const text = toolResultToText(result)

        const snapshot = this.fileSnapshots.get(toolCallId)
        let content: ToolCallContent[] | undefined
        let hasStructuredDiff = false

        if (!isError && snapshot) {
          const abs = isAbsolute(snapshot.path) ? snapshot.path : resolvePath(this.cwd, snapshot.path)
          const newText = readDiffText(abs)
          if (typeof newText === 'string' && newText !== snapshot.oldText) {
            const diff: ToolCallContent = { type: 'diff', path: snapshot.path, oldText: snapshot.oldText, newText }
            if (Buffer.byteLength(JSON.stringify(diff)) <= MAX_DIFF_BYTES) {
              hasStructuredDiff = true
              content = [diff]
            }
          }
        }

        if (!content && !hasStructuredDiff && text) {
          content = [{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[]
        }

        this.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: isError ? 'failed' : 'completed',
          content,
          ...(hasStructuredDiff ? {} : { rawOutput: result })
        })

        this.cleanupToolCall(toolCallId)
        break
      }

      case 'extension_error': {
        const source = stringProp(ev, 'extensionPath') ?? 'unknown'
        const error = stringProp(ev, 'error') ?? 'unknown error'
        // pi puts `command:<name>` in extensionPath for a failed command and the SKILL.md path for a skill.
        const text =
          ev.event === 'command'
            ? `/${source.replace(/^command:/, '')} failed: ${error}`
            : ev.event === 'skill_expansion'
              ? `Skill "${source}" could not be loaded: ${error}`
              : `Extension "${source}" error: ${error}`
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `\n\n${text}\n\n` },
          _meta: { piAcp: { notify: { level: 'error' } } }
        })
        break
      }

      case 'extension_ui_request': {
        void this.handleExtensionUiRequest(ev).catch(() => {
          const id = stringProp(ev, 'id')
          if (!id) {
            return
          }

          void this.proc.sendExtensionUiResponse({ id, cancelled: true }).catch(() => {})
        })
        break
      }

      case 'auto_retry_start': {
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: formatAutoRetryMessage(ev) } satisfies ContentBlock
        })
        break
      }

      case 'auto_retry_end': {
        if (ev.success === false) {
          if (this.pendingTurn) {
            const reason = stringProp(ev, 'finalError')?.trim()
            const error = toPromptError(reason || this.pendingTurn.error)
            const attempt = ev.attempt
            this.pendingTurn.error =
              typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt > 0
                ? new RequestError(
                    error.code,
                    `${error.message} (after ${attempt} ${attempt === 1 ? 'retry' : 'retries'})`,
                    error.data
                  )
                : error
          }
          break
        }
        if (ev.success !== true) break
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Retry finished, resuming.' } satisfies ContentBlock
        })
        break
      }

      case 'compaction_start':
      case 'auto_compaction_start': {
        if (ev.reason === 'manual') break
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Context nearing limit, running automatic compaction...'
          } satisfies ContentBlock
        })
        break
      }

      case 'compaction_end':
      case 'auto_compaction_end': {
        this.usageVersion++
        if (ev.reason === 'manual') break
        if (ev.aborted === true) {
          if (this.pendingTurn) this.pendingTurn.error = toPromptError('Compaction was cancelled.')
          break
        }
        if (typeof ev.errorMessage === 'string' || ev.result === null) {
          if (this.pendingTurn) this.pendingTurn.error = toPromptError(ev.errorMessage)
          break
        }
        if (!ev.result) break
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Automatic compaction finished; context was summarized to continue the session.'
          } satisfies ContentBlock
        })
        break
      }

      case 'agent_start': {
        if (this.pendingTurn && !this.pendingTurn.piSettled) this.pendingTurn.modelStarted = true
        else {
          this.untrackedRun = true
          // A cancel before this run doesn't apply to it; a settling turn still needs its cancelled reason.
          if (!this.pendingTurn) this.cancelRequested = false
        }
        break
      }

      case 'turn_end': {
        // pi uses `turn_end` for sub-steps (e.g. tool_use) and will often start another turn.
        // Do NOT resolve the ACP `session/prompt` here; wait for `agent_settled`.
        break
      }

      case 'agent_end': {
        // One low-level run ended. Pi may still retry, compact, or process a queued
        // continuation, so keep the ACP turn open until `agent_settled`.
        // A message that never reported its end must not lend its id to the next run.
        this.assistantMessageId = undefined
        break
      }

      case 'agent_settled': {
        this.assistantMessageId = undefined
        this.failUnfinishedToolCalls()
        if (this.untrackedRun) {
          this.untrackedRun = false
          if (!this.pendingTurn) this.startNextQueuedTurn()
        } else if (this.pendingTurn) {
          this.pendingTurn.piSettled = true
          this.settleTurnGuarded(this.pendingTurn)
        }
        break
      }

      default:
        break
    }
  }

  /**
   * pi emits `tool_execution_start` before its `tool_call` hooks run, and its UI requests carry no
   * tool call id. While a dialog is open, show started calls that have produced no output yet as
   * `pending`, since one of them is likely waiting on that dialog. They resume as `in_progress`
   * only on approval; after a decline pi ends the gated call, so it stays `pending` until then.
   */
  private async withToolCallsHeldForDialog(run: () => Promise<boolean>): Promise<void> {
    this.openExtensionDialogs++
    for (const toolCallId of this.toolCallsAwaitingOutput) {
      if (this.currentToolCalls.get(toolCallId) !== 'in_progress') continue
      this.toolCallsHeldByDialog.add(toolCallId)
      this.setToolCallStatus(toolCallId, 'pending')
    }

    let approved = false
    try {
      approved = await run()
    } finally {
      this.openExtensionDialogs--
      if (approved && this.openExtensionDialogs === 0) {
        for (const toolCallId of this.toolCallsHeldByDialog) {
          if (this.currentToolCalls.get(toolCallId) === 'pending') this.setToolCallStatus(toolCallId, 'in_progress')
        }
      }
      if (this.openExtensionDialogs === 0) this.toolCallsHeldByDialog.clear()
    }
  }

  private setToolCallStatus(toolCallId: string, status: 'pending' | 'in_progress'): void {
    this.currentToolCalls.set(toolCallId, status)
    this.emit({ sessionUpdate: 'tool_call_update', toolCallId, status })
  }

  private async handleExtensionUiRequest(ev: PiRpcEvent): Promise<void> {
    const id = stringProp(ev, 'id')
    const method = stringProp(ev, 'method')
    if (!id) {
      return
    }
    const isTextDialog = method === 'input' || method === 'editor'
    // Without forms, text dialogs are cancelled right away, so only they skip the dialog handling.
    const isDialog = method === 'select' || method === 'confirm' || (isTextDialog && this.formElicitation.enabled)

    // A dialog for a session the client doesn't know yet would be rejected. Other requests only emit
    // updates, which are held until then in pi's order.
    if (isDialog && !this.announced) {
      await this.announcedSignal.promise
      if (this.disposed || this.terminalError) return
    }

    if (isDialog) {
      await this.withToolCallsHeldForDialog(async () => {
        if (this.formElicitation.enabled) {
          const approved = await this.tryExtensionForm(ev, id, method)
          if (approved !== null) return approved
        }
        if (method === 'select') return this.handleExtensionSelect(ev, id)
        if (method === 'confirm') return this.handleExtensionConfirm(ev, id)
        await this.cancelTextDialog(id, method)
        return false
      })
      return
    }

    if (isTextDialog) {
      await this.cancelTextDialog(id, method)
      return
    }

    if (method === 'notify') {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: stringProp(ev, 'message') ?? 'Pi notification' } satisfies ContentBlock,
        _meta: { piAcp: { notify: { level: stringProp(ev, 'notifyType') ?? 'info' } } }
      })
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    await this.proc.sendExtensionUiResponse({ id, cancelled: true })
  }

  private async cancelTextDialog(id: string, method: string | null): Promise<void> {
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `Pi ${method} UI request is not supported in ACP yet; cancelling it.`
      } satisfies ContentBlock
    })
    await this.proc.sendExtensionUiResponse({ id, cancelled: true })
  }

  /**
   * Ask a form-capable client the dialog as a form. Returns null when the caller should
   * use the permission bridge instead (not expressible as a form, or the client abstained).
   * Otherwise returns whether the dialog was approved.
   */
  private async tryExtensionForm(ev: PiRpcEvent, id: string, method: string | null): Promise<boolean | null> {
    const form = method ? buildExtensionUiForm(this.sessionId, method, ev) : null
    if (!form) {
      return null
    }

    await this.flushEmits()
    let res: Awaited<ReturnType<AcpClient['createElicitation']>>
    try {
      res = await this.conn.createElicitation(form.request)
    } catch (e) {
      if (e instanceof RequestError && e.code === METHOD_NOT_FOUND) {
        // -32601 means this client can't do forms after all; stop asking in every session.
        this.formElicitation.enabled = false
        return null
      }
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return false
    }

    // Not `CreateElicitationResponse.isAccept`: it rejects null field values, which `answer` reads as empty.
    const answer =
      res.action === 'accept' ? form.answer(res.content as Record<string, unknown> | null | undefined) : null
    await this.proc.sendExtensionUiResponse(answer ? { id, ...answer } : { id, cancelled: true })
    if (!answer) return false
    if ('confirmed' in answer) return answer.confirmed
    // Same rule as the permission bridge: only an allow-like option approves.
    return method !== 'select' || toPermissionOptionKind(answer.value) === 'allow_once'
  }

  private async handleExtensionSelect(ev: PiRpcEvent, id: string): Promise<boolean> {
    const rawOptions = ev.options
    const options = Array.isArray(rawOptions) ? rawOptions.map(option => String(option)) : []
    if (!options.length) {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return false
    }

    const permissionOptions: PermissionOption[] = options.map((name, index) => ({
      optionId: `${CHOICE_OPTION_PREFIX}${index}`,
      name,
      kind: toPermissionOptionKind(name)
    }))

    const selected = await this.requestExtensionPermission(id, ev, permissionOptions)
    if (selected === null) {
      return false
    }

    const selectedOptionId = selected.outcome.outcome === 'selected' ? selected.outcome.optionId : null
    const index = selectedOptionId === null ? null : optionIndex(selectedOptionId)
    const value = index === null ? null : (options.at(index) ?? null)
    await this.proc.sendExtensionUiResponse(value === null ? { id, cancelled: true } : { id, value })
    return index !== null && permissionOptions[index]?.kind === 'allow_once'
  }

  private async handleExtensionConfirm(ev: PiRpcEvent, id: string): Promise<boolean> {
    const selected = await this.requestExtensionPermission(id, ev, CONFIRM_PERMISSION_OPTIONS)
    if (selected === null) {
      return false
    }

    if (selected.outcome.outcome === 'cancelled') {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return false
    }

    const confirmed = selected.outcome.optionId === 'yes'
    await this.proc.sendExtensionUiResponse({ id, confirmed })
    return confirmed
  }

  private async requestExtensionPermission(
    id: string,
    ev: PiRpcEvent,
    options: PermissionOption[]
  ): Promise<PermissionResponse | null> {
    // Show the text leading up to the dialog before the dialog itself.
    await this.flushEmits()
    try {
      return await this.conn.requestPermission({
        sessionId: this.sessionId,
        toolCall: extensionUiToolCall(id, ev),
        options
      })
    } catch {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return null
    }
  }
}

function extensionUiToolCall(id: string, ev: PiRpcEvent) {
  const method = stringProp(ev, 'method') ?? 'ui'
  const title = stringProp(ev, 'title') ?? `Pi ${method}`
  const rawInput: Record<string, unknown> = { method }

  for (const key of EXTENSION_UI_RAW_INPUT_KEYS) {
    if (Object.hasOwn(ev, key)) rawInput[key] = ev[key]
  }

  return {
    toolCallId: `pi-ui-${id}`,
    title,
    kind: 'other' as const,
    status: 'pending' as const,
    rawInput
  }
}

function stringProp(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

function optionIndex(optionId: string): number | null {
  if (!optionId.startsWith(CHOICE_OPTION_PREFIX)) {
    return null
  }

  const rawIndex = optionId.slice(CHOICE_OPTION_PREFIX.length)
  if (!rawIndex) {
    return null
  }

  const index = Number(rawIndex)
  return Number.isSafeInteger(index) && index >= 0 && String(index) === rawIndex ? index : null
}

function formatAutoRetryMessage(ev: PiRpcEvent): string {
  const attempt = Number(ev.attempt)
  const maxAttempts = Number(ev.maxAttempts)
  const delayMs = Number(ev.delayMs)
  const reason = stringProp(ev, 'errorMessage')?.trim()
  const suffix = reason ? ` ${reason}` : ''

  if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(delayMs)) {
    return `Retrying...${suffix}`
  }

  let delaySeconds = Math.round(delayMs / 1000)
  if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1

  return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...${suffix}`
}

export function toToolKind(toolName: string): ToolKind {
  switch (toolName) {
    case 'read':
      return 'read'
    case 'write':
    case 'edit':
      return 'edit'
    case 'bash':
      return 'execute'
    default:
      return 'other'
  }
}
