import type { Stream } from '@agentclientprotocol/sdk'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ChildSessionTailer,
  absolutePathString,
  asRecord,
  fallbackTranscript,
  nonEmptyString,
  type ChildTranscriptUpdate
} from './subagent-transcript.js'

// Exposes pi-subagents runs as ACP subagent sessions: https://agentclientprotocol.com/rfds/subagents

export type SubagentStopReason = 'end_turn' | 'cancelled' | 'error'

type ChildStatus = 'running' | 'unknown' | SubagentStopReason
type SettledStatus = Exclude<ChildStatus, 'running'>

export type SubagentSessionUpdate = {
  sessionUpdate: 'subagent_update'
  sessionId: string
  title?: string
  description?: string
  cwd?: string
  state?: { state: 'running' | 'unknown' } | { state: 'idle'; stopReason: SubagentStopReason }
}

export type SubagentNotificationUpdate = ChildTranscriptUpdate | SubagentSessionUpdate

export type SubagentPublisher = (sessionId: string, update: SubagentNotificationUpdate) => void

export type SubagentChildSnapshot = {
  key: string
  status: ChildStatus
  agent?: string
  sessionName?: string
  task?: string
  sessionFile?: string
  cwd?: string
  messages?: unknown[]
  finalOutput?: string
  error?: string
}

const DEFAULT_POLL_INTERVAL_MS = 250
const MAX_STATUS_READ_FAILURES = 20
const MAX_TITLE_CHARS = 80
const SUBAGENTS_META_KEY = 'piAcpSubagents'

// SDK 0.26 drops `clientCapabilities` keys it does not know while validating `initialize`, but
// keeps `_meta`, so record there whether the client sent the `subagents` capability.
export function preserveSubagentsCapabilityStream(stream: Stream): Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream({
      transform(message, controller) {
        controller.enqueue(preserveSubagentsCapability(message))
      }
    })
  )
  return { readable, writable: stream.writable }
}

function preserveSubagentsCapability<T>(message: T): T {
  const request = asRecord(message)
  const params = request?.method === 'initialize' ? asRecord(request.params) : null
  const capabilities = asRecord(params?.clientCapabilities)
  if (!capabilities) return message

  const _meta = { ...asRecord(capabilities._meta), [SUBAGENTS_META_KEY]: asRecord(capabilities.subagents) !== null }
  return { ...request, params: { ...params, clientCapabilities: { ...capabilities, _meta } } } as T
}

export function clientSupportsSubagents(clientCapabilities: unknown): boolean {
  const capabilities = asRecord(clientCapabilities)
  return asRecord(capabilities?.subagents) !== null || asRecord(capabilities?._meta)?.[SUBAGENTS_META_KEY] === true
}

export function isSubagentTool(toolName: string): boolean {
  return toolName === 'subagent'
}

/** The tool's management actions (status, steer, stop, ...) report on runs; only these start one. */
export function isSubagentLaunchArgs(args: unknown): boolean {
  const action = nonEmptyString(asRecord(args)?.action)
  return !action || action.toLowerCase() === 'resume'
}

function toStatus(raw: unknown): ChildStatus | undefined {
  switch (raw) {
    case 'queued':
    case 'pending':
    case 'running':
      return 'running'
    case 'complete':
    case 'completed':
      return 'end_turn'
    case 'stopped':
    case 'paused':
      return 'cancelled'
    case 'failed':
    case 'rejected':
    case 'partial':
      return 'error'
    // Detached from its run and left to finish on its own, where it is no longer followed.
    case 'detached':
      return 'unknown'
    default:
      return undefined
  }
}

function resultStatus(result: Record<string, unknown>): ChildStatus {
  if (result.stopped === true || result.interrupted === true) return 'cancelled'
  if (result.detached === true) return 'unknown'
  const reported = toStatus(asRecord(result.progress)?.status)
  if (reported) return reported
  const failed = (typeof result.exitCode === 'number' && result.exitCode !== 0) || nonEmptyString(result.error)
  return failed ? 'error' : 'end_turn'
}

// pi-subagents names a workflow child by its key (`workflowKey` on results and status steps,
// `childId` in workflowChildren) and any other child by its launch index, and keeps both stable
// from the first progress snapshot to the final result. Keying on them gives a child the same
// session ID live, in status.json and on replay.
function childKey(row: Record<string, unknown>, position: number): string {
  const index = typeof row.index === 'number' ? row.index : undefined
  const workflowKey = nonEmptyString(row.workflowKey) ?? nonEmptyString(row.childId)
  if (!workflowKey) return String(index ?? position)
  return index ? `${workflowKey}:${index}` : workflowKey
}

function mergeDefined<T extends object>(target: T, source: Partial<T>): T {
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined) (target as Record<string, unknown>)[name] = value
  }
  return target
}

function addChildren(
  children: Map<string, SubagentChildSnapshot>,
  rows: unknown,
  statusOf: (row: Record<string, unknown>) => ChildStatus
): void {
  if (!Array.isArray(rows)) return

  rows.forEach((rawRow, position) => {
    const row = asRecord(rawRow)
    if (!row) return
    const key = childKey(row, position)
    const child = children.get(key) ?? { key, status: 'running' }
    children.set(
      key,
      mergeDefined(child, {
        status: statusOf(row),
        agent: nonEmptyString(row.agent),
        sessionName: nonEmptyString(row.sessionName),
        task: nonEmptyString(row.task) ?? nonEmptyString(row.description) ?? nonEmptyString(row.label),
        sessionFile: absolutePathString(row.sessionFile),
        cwd: absolutePathString(row.worktreePath),
        messages: Array.isArray(row.messages) ? row.messages : undefined,
        finalOutput: nonEmptyString(row.finalOutput),
        error: nonEmptyString(row.error)
      })
    )
  })
}

// A workflow can return while children it launched in the background keep running. Its inventory
// is complete by then, and nothing in it says where such a child's own run reports its status, so
// the child can no longer be followed.
function addWorkflowChildren(
  children: Map<string, SubagentChildSnapshot>,
  workflowChildren: unknown,
  fallback: ChildStatus
): void {
  const inventory = asRecord(workflowChildren)
  addChildren(children, inventory?.children, row => {
    const status = toStatus(row.state) ?? fallback
    return status === 'running' && inventory?.inventoryComplete === true ? 'unknown' : status
  })
}

/** Reads the children of a run from a `subagent` tool result, partial or final. */
export function extractSubagentRun(
  result: unknown
): { asyncDir: string | undefined; children: SubagentChildSnapshot[] } | null {
  const details = asRecord(asRecord(result)?.details)
  if (!details || !nonEmptyString(details.mode) || details.mode === 'management') return null

  const children = new Map<string, SubagentChildSnapshot>()
  addChildren(children, details.progress, row => toStatus(row.status) ?? 'running')
  addChildren(children, details.results, resultStatus)
  addWorkflowChildren(children, details.workflowChildren, 'running')
  return { asyncDir: absolutePathString(details.asyncDir), children: [...children.values()] }
}

/** Reads a background run's status.json; null while it is missing or half-written. */
export function readAsyncSubagentStatus(
  asyncDir: string
): { status: ChildStatus; children: SubagentChildSnapshot[] } | null {
  let run: Record<string, unknown> | null
  try {
    run = asRecord(JSON.parse(readFileSync(join(asyncDir, 'status.json'), 'utf8')))
  } catch {
    return null
  }
  if (!run) return null

  const status = toStatus(run.state ?? 'running') ?? 'end_turn'
  const children = new Map<string, SubagentChildSnapshot>()
  addChildren(children, run.steps, row => toStatus(row.status) ?? status)
  addWorkflowChildren(children, run.workflowChildren, status)
  return { status, children: [...children.values()] }
}

function summarizeTitle(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  if (chars.length <= MAX_TITLE_CHARS) return chars.join('')
  return `${chars
    .slice(0, MAX_TITLE_CHARS - 1)
    .join('')
    .trimEnd()}…`
}

type Child = {
  sessionId: string
  info: SubagentChildSnapshot
  tailer?: ChildSessionTailer
  announced: boolean
  /** What the client was last told, so only changes are sent. */
  sent: { title?: string; description?: string; cwd?: string }
  status?: ChildStatus
  fallbackSent: boolean
}

type Run = {
  toolCallId: string
  children: Map<string, Child>
  /** Set once the tool call returned and left the run going in the background. */
  asyncDir?: string
  statusReadFailures: number
  cancelled: boolean
}

/**
 * Announces the children of `subagent` tool calls to the client and streams their transcripts.
 * A run is followed from its tool call until it ends, which for a background run is after the
 * tool call returned.
 */
export class SubagentTracker {
  private readonly parentSessionId: string
  private readonly parentCwd: string
  private readonly publish: SubagentPublisher
  private readonly pollIntervalMs: number
  private readonly runs = new Map<string, Run>()
  private timer: NodeJS.Timeout | null = null
  private replaying = false
  private disposed = false

  constructor(opts: {
    parentSessionId: string
    parentCwd: string
    publish: SubagentPublisher
    pollIntervalMs?: number
  }) {
    this.parentSessionId = opts.parentSessionId
    this.parentCwd = opts.parentCwd
    this.publish = opts.publish
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  }

  onToolStart(toolCallId: string, toolName: string, args: unknown): void {
    if (this.disposed || !isSubagentTool(toolName) || !isSubagentLaunchArgs(args)) return
    this.runs.set(toolCallId, {
      toolCallId,
      children: new Map(),
      statusReadFailures: 0,
      cancelled: false
    })
  }

  onToolUpdate(toolCallId: string, partialResult: unknown): void {
    const run = this.runs.get(toolCallId)
    const reported = run && extractSubagentRun(partialResult)
    if (!reported) return
    this.sync(run, reported.children, { partial: true })
    this.schedule()
  }

  onToolEnd(toolCallId: string, result: unknown, isError: boolean): void {
    const run = this.runs.get(toolCallId)
    if (!run) return

    const reported = extractSubagentRun(result)
    if (reported?.asyncDir && !isError) {
      run.asyncDir = reported.asyncDir
      this.sync(run, reported.children)
      this.poll(run)
    } else {
      this.settle(run, reported?.children ?? [], run.cancelled ? 'cancelled' : isError ? 'error' : 'end_turn')
    }
    this.schedule()
  }

  /** Cancelling the parent stops the children it is waiting on; background runs keep going. */
  onParentCancelled(): void {
    for (const run of this.runs.values()) {
      if (!run.asyncDir) run.cancelled = true
    }
  }

  /**
   * Replays a recorded `subagent` tool call for `session/load`. Replayed history reports no work
   * state, since it would not be current; `resume()` reports it once the load has been answered.
   */
  replay(toolCallId: string, args: unknown, result: unknown): void {
    this.replaying = true
    this.onToolStart(toolCallId, 'subagent', args)
    this.onToolEnd(toolCallId, result, Boolean(asRecord(result)?.isError))
  }

  /** Ends replay and picks up the background runs that were still going. */
  resume(): void {
    this.replaying = false
    for (const run of [...this.runs.values()]) this.poll(run)
    this.schedule()
  }

  /** Stops following every run. Children that are still working keep going, unobserved. */
  dispose(): void {
    for (const run of this.runs.values()) {
      for (const child of run.children.values()) {
        if (child.status === 'running') this.announce(child, 'unknown')
      }
    }
    this.disposed = true
    this.runs.clear()
    this.schedule()
  }

  private sync(
    run: Run,
    snapshots: SubagentChildSnapshot[],
    opts: { partial?: boolean; outcome?: SettledStatus } = {}
  ): void {
    const { partial, outcome } = opts
    for (const snapshot of snapshots) {
      const child = this.child(run, snapshot)
      const overridden = snapshot.status === 'running' || (outcome === 'cancelled' && snapshot.status === 'error')
      const status = outcome && overridden ? outcome : snapshot.status

      if (status === 'running') this.tail(child, false, status)
      else this.finish(child, status, partial)
    }
  }

  private settle(run: Run, snapshots: SubagentChildSnapshot[], outcome: SettledStatus): void {
    this.sync(run, snapshots, { outcome })
    for (const child of run.children.values()) {
      if (child.status === undefined || child.status === 'running') this.finish(child, outcome)
    }
    this.runs.delete(run.toolCallId)
  }

  private poll(run: Run): void {
    if (!run.asyncDir) return

    const reported = readAsyncSubagentStatus(run.asyncDir)
    if (!reported) {
      run.statusReadFailures += 1
      if (run.statusReadFailures >= MAX_STATUS_READ_FAILURES) this.settle(run, [], 'unknown')
    } else if (reported.status === 'running') {
      run.statusReadFailures = 0
      this.sync(run, reported.children)
    } else {
      this.settle(run, reported.children, reported.status)
    }
  }

  private child(run: Run, snapshot: SubagentChildSnapshot): Child {
    let child = run.children.get(snapshot.key)
    if (child) {
      mergeDefined(child.info, snapshot)
    } else {
      child = {
        // Session IDs are unique per connection, and a forked parent session repeats its tool call IDs.
        sessionId: `subagent:${this.parentSessionId}:${run.toolCallId}:${snapshot.key}`,
        info: { ...snapshot },
        announced: false,
        sent: {},
        fallbackSent: false
      }
      run.children.set(snapshot.key, child)
    }

    const { sessionFile } = child.info
    if (sessionFile && sessionFile !== child.tailer?.path) {
      child.tailer = new ChildSessionTailer(sessionFile, {
        cwd: child.info.cwd ?? this.parentCwd,
        participants: this.participants(child)
      })
    }
    return child
  }

  private participants(child: Child) {
    return { senderSessionId: this.parentSessionId, recipientSessionId: child.sessionId }
  }

  /** Publishes the transcript the child wrote since the last read, after the metadata it changed. */
  private tail(child: Child, final = false, status?: ChildStatus): void {
    const updates = child.tailer?.read(final) ?? []
    this.announce(child, status)
    for (const update of updates) this.publish(child.sessionId, update)
  }

  private finish(child: Child, status: SettledStatus, partial = false): void {
    this.tail(child, true)
    if (!child.tailer?.hasMessages) {
      // A partial result has no output yet for a child that left no transcript; the final one does.
      if (partial) return
      this.sendFallback(child)
    }
    this.announce(child, status)
  }

  private sendFallback(child: Child): void {
    if (child.fallbackSent) return
    child.fallbackSent = true
    const cwd = child.info.cwd ?? this.parentCwd
    for (const update of fallbackTranscript(child.info, cwd, this.participants(child))) {
      this.publish(child.sessionId, update)
    }
  }

  /** Sends the parent what changed about the child; the first update announces it. */
  private announce(child: Child, status?: ChildStatus): void {
    const { info, tailer, sent } = child
    const title = tailer?.title ?? info.sessionName ?? (info.task && summarizeTitle(info.task)) ?? info.agent
    const cwd = tailer?.cwd ?? info.cwd
    const next = {
      title,
      description: info.agent?.toLowerCase() === title?.toLowerCase() ? undefined : info.agent,
      // An unreported cwd means the parent's.
      cwd: cwd === this.parentCwd ? undefined : cwd
    }

    const update: SubagentSessionUpdate = { sessionUpdate: 'subagent_update', sessionId: child.sessionId }
    let changed = !child.announced
    for (const field of ['title', 'description', 'cwd'] as const) {
      const value = next[field]
      if (!value || value === sent[field]) continue
      update[field] = sent[field] = value
      changed = true
    }
    if (status && status !== child.status && !this.replaying) {
      child.status = status
      update.state =
        status === 'running' || status === 'unknown' ? { state: status } : { state: 'idle', stopReason: status }
      changed = true
    }
    if (!changed) return

    child.announced = true
    this.publish(this.parentSessionId, update)
  }

  private tick(): void {
    for (const run of [...this.runs.values()]) {
      if (run.asyncDir) {
        this.poll(run)
        continue
      }
      for (const child of run.children.values()) {
        if (child.status === 'running') this.tail(child)
      }
    }
    this.schedule()
  }

  private schedule(): void {
    const active = !this.replaying && this.runs.size > 0
    if (active && !this.timer) {
      this.timer = setInterval(() => this.tick(), this.pollIntervalMs)
      this.timer.unref()
    } else if (!active && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
