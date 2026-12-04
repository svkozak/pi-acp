import type { Stream } from '@agentclientprotocol/sdk'
import { readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import {
  ChildSessionTailer,
  buildFallbackTranscriptUpdates,
  translatePiMessageToUpdates,
  type ChildSessionTailBatchResult,
  type ChildSessionTailResult,
  type ChildTranscriptUpdate,
  type SubagentSessionMessageUpdate
} from './subagent-tailer.js'

export {
  ChildSessionTailer,
  translatePiMessageToUpdates,
  type ChildSessionTailBatchResult,
  type ChildSessionTailResult,
  type SubagentSessionMessageUpdate
}

export type SubagentStopReason = 'end_turn' | 'cancelled' | 'error'

export type SubagentStateUpdate = { state: 'running' } | { state: 'idle'; stopReason?: SubagentStopReason }

export type SubagentSessionUpdate = {
  sessionUpdate: 'subagent_update'
  sessionId: string
  title?: string
  description?: string
  cwd?: string
  capabilities?: Record<string, unknown>
  state?: SubagentStateUpdate
}

export type SubagentNotificationUpdate = ChildTranscriptUpdate | SubagentSessionUpdate

export type SubagentPublisher = (sessionId: string, update: SubagentNotificationUpdate) => void

export type ChildWorkStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export type SubagentChildSnapshot = {
  key: string
  stableId?: string
  index?: number
  agent?: string
  sessionName?: string
  task?: string
  sessionFile?: string
  cwd?: string
  status: ChildWorkStatus
  messages?: unknown[]
  finalOutput?: string
  error?: string
}

export type ExtractedSubagentRun = {
  mode: string
  asyncDir?: string
  children: SubagentChildSnapshot[]
}

export type AsyncSubagentStatusSnapshot = {
  active: boolean
  stopReason?: SubagentStopReason
  children: SubagentChildSnapshot[]
}

export type ResumableChildState = {
  childSessionId: string
  title?: string
  description?: string
  cwd?: string
  sessionFile?: string
  status: ChildWorkStatus
  tailer?: ChildSessionTailer
  fallbackEmitted?: boolean
}

export type ResumableAsyncSubagentRun = {
  toolCallId: string
  asyncDir: string
  children: ResumableChildState[]
}

const DEFAULT_POLL_INTERVAL_MS = 250
const MAX_TITLE_CHARS = 80
const MAX_CONSECUTIVE_STATUS_ERRORS = 20
const PRESERVED_SUBAGENTS_META_KEY = '__piAcpSubagentsCapability'
const ACTIVE_RUN_STATES = new Set(['queued', 'running'])

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function absolutePathString(value: unknown): string | undefined {
  const path = nonEmptyString(value)
  return path && isAbsolute(path) ? path : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function summarizeTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const chars = Array.from(collapsed)
  if (chars.length <= MAX_TITLE_CHARS) return collapsed
  return `${chars
    .slice(0, MAX_TITLE_CHARS - 1)
    .join('')
    .trimEnd()}…`
}

// @agentclientprotocol/sdk strips unknown fields from ClientCapabilities during
// initialize validation, while preserving clientCapabilities._meta. Copy the
// experimental `subagents` capability into `_meta` before SDK validation so
// PiAcpAgent can detect it over stdio/AgentSideConnection.
function preserveSubagentsCapabilityInMessage<T>(message: T): T {
  const msg = asRecord(message)
  if (!msg || msg.method !== 'initialize') return message

  const params = asRecord(msg.params)
  const caps = asRecord(params?.clientCapabilities)
  if (!params || !caps) return message

  const existingMeta = asRecord(caps._meta)
  if (caps._meta !== undefined && caps._meta !== null && existingMeta === null) {
    return message
  }

  const rawSubagents = asRecord(caps.subagents)
  let nextMeta: Record<string, unknown>
  if (rawSubagents) {
    nextMeta = { ...(existingMeta ?? {}), [PRESERVED_SUBAGENTS_META_KEY]: rawSubagents }
  } else {
    if (!existingMeta || !Object.hasOwn(existingMeta, PRESERVED_SUBAGENTS_META_KEY)) return message
    nextMeta = { ...existingMeta }
    delete nextMeta[PRESERVED_SUBAGENTS_META_KEY]
  }

  return {
    ...msg,
    params: { ...params, clientCapabilities: { ...caps, _meta: nextMeta } }
  } as T
}

export function preserveSubagentsCapabilityStream(stream: Stream): Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream({
      transform(message, controller) {
        controller.enqueue(preserveSubagentsCapabilityInMessage(message))
      }
    })
  )
  return { readable, writable: stream.writable }
}

export function clientSupportsSubagents(capabilities: unknown): boolean {
  const record = asRecord(capabilities)
  if (!record) return false
  if (asRecord(record.subagents) !== null) return true
  const meta = asRecord(record._meta)
  return meta !== null && asRecord(meta[PRESERVED_SUBAGENTS_META_KEY]) !== null
}

export function isSubagentTool(toolName: string): boolean {
  return toolName === 'subagent'
}

export function isSubagentLaunchArgs(args: unknown): boolean {
  const action = nonEmptyString(asRecord(args)?.action)
  return !action || action.toLowerCase() === 'resume'
}

function mapStatusString(raw: unknown): ChildWorkStatus | undefined {
  switch (raw) {
    case 'pending':
    case 'running':
      return 'running'
    case 'completed':
    case 'complete':
    case 'detached':
      return 'completed'
    case 'stopped':
    case 'paused':
      return 'cancelled'
    case 'failed':
    case 'rejected':
    case 'partial':
      return 'failed'
    default:
      return undefined
  }
}

function inferResultStatus(record: Record<string, unknown>): ChildWorkStatus {
  if (record.stopped === true || record.interrupted === true) return 'cancelled'
  const fromProgress = mapStatusString(asRecord(record.progress)?.status)
  if (fromProgress) return fromProgress
  const exitCode = finiteNumber(record.exitCode)
  if ((exitCode !== undefined && exitCode !== 0) || nonEmptyString(record.error) !== undefined) {
    return 'failed'
  }
  return 'completed'
}

function statusToStopReason(status: ChildWorkStatus): SubagentStopReason {
  if (status === 'cancelled') return 'cancelled'
  if (status === 'failed') return 'error'
  return 'end_turn'
}

function statusToStateUpdate(status: ChildWorkStatus): SubagentStateUpdate {
  return status === 'running' ? { state: 'running' } : { state: 'idle', stopReason: statusToStopReason(status) }
}

function stopReasonToStatus(stopReason: SubagentStopReason): ChildWorkStatus {
  if (stopReason === 'cancelled') return 'cancelled'
  if (stopReason === 'error') return 'failed'
  return 'completed'
}

function mergeChildSnapshot(
  existing: SubagentChildSnapshot | undefined,
  incoming: SubagentChildSnapshot
): SubagentChildSnapshot {
  if (!existing) return incoming
  return {
    key: existing.key,
    stableId: incoming.stableId ?? existing.stableId,
    index: incoming.index ?? existing.index,
    agent: incoming.agent ?? existing.agent,
    sessionName: incoming.sessionName ?? existing.sessionName,
    task: incoming.task ?? existing.task,
    sessionFile: incoming.sessionFile ?? existing.sessionFile,
    cwd: incoming.cwd ?? existing.cwd,
    status: incoming.status,
    messages: incoming.messages ?? existing.messages,
    finalOutput: incoming.finalOutput ?? existing.finalOutput,
    error: incoming.error ?? existing.error
  }
}

function collisionFallbackKey(snapshot: Pick<SubagentChildSnapshot, 'key' | 'stableId' | 'sessionFile'>): string {
  if (snapshot.stableId) return snapshot.stableId
  if (snapshot.sessionFile) return `file:${basename(snapshot.sessionFile)}`
  return `extra:${snapshot.key}`
}

function formatChildLabels(snapshot: SubagentChildSnapshot): { title?: string; description?: string } {
  const agent = nonEmptyString(snapshot.agent)
  const sessionName = nonEmptyString(snapshot.sessionName)
  const taskSummary = snapshot.task ? summarizeTitle(snapshot.task) : undefined
  const title = sessionName ?? (taskSummary || undefined) ?? agent ?? snapshot.key
  const description = agent && title && agent.toLowerCase() !== title.toLowerCase() ? agent : undefined
  return { title, description }
}

function createSnapshotCollector() {
  const byKey = new Map<string, SubagentChildSnapshot>()
  const sessionFileToKey = new Map<string, string>()
  const indexToKey = new Map<number, string>()

  const sameSession = (existingKey: string | undefined, sessionFile: string | undefined): boolean => {
    if (!existingKey) return false
    const existingFile = byKey.get(existingKey)?.sessionFile
    return !sessionFile || !existingFile || existingFile === sessionFile
  }

  const upsert = (preferredKey: string, snapshot: SubagentChildSnapshot): string => {
    const byFile = snapshot.sessionFile ? sessionFileToKey.get(snapshot.sessionFile) : undefined
    const byIndex = snapshot.index !== undefined ? indexToKey.get(snapshot.index) : undefined
    let key = byFile ?? (sameSession(byIndex, snapshot.sessionFile) ? byIndex : undefined) ?? preferredKey
    if (!byFile && byKey.has(key) && !sameSession(key, snapshot.sessionFile)) {
      const base = collisionFallbackKey(snapshot)
      key = base
      for (let n = 2; byKey.has(key) && !sameSession(key, snapshot.sessionFile); n += 1) {
        key = `${base}:${n}`
      }
    }
    const merged = mergeChildSnapshot(byKey.get(key), { ...snapshot, key })
    byKey.set(key, merged)
    if (merged.sessionFile) sessionFileToKey.set(merged.sessionFile, key)
    if (merged.index !== undefined && !indexToKey.has(merged.index)) indexToKey.set(merged.index, key)
    return key
  }

  const addWorkflowChildren = (container: unknown, fallbackStatus: ChildWorkStatus): void => {
    const rawChildren = asRecord(container)?.children
    if (!Array.isArray(rawChildren)) return
    for (let i = 0; i < rawChildren.length; i += 1) {
      const item = asRecord(rawChildren[i])
      if (!item) continue
      const index = finiteNumber(item.index) ?? i
      const key = String(index)
      upsert(key, {
        key,
        stableId: nonEmptyString(item.childId) ?? nonEmptyString(item.workflowKey),
        index,
        agent: nonEmptyString(item.agent),
        sessionName: nonEmptyString(item.sessionName),
        sessionFile: absolutePathString(item.sessionFile),
        status: mapStatusString(item.state) ?? fallbackStatus
      })
    }
  }

  return {
    upsert,
    addWorkflowChildren,
    values: () => [...byKey.values()],
    size: () => byKey.size
  }
}

export function extractSubagentRun(result: unknown): ExtractedSubagentRun | null {
  const details = asRecord(asRecord(result)?.details)
  if (!details) return null

  const mode = nonEmptyString(details.mode)
  if (!mode || mode === 'management') return null

  const asyncDir = absolutePathString(details.asyncDir)
  const collector = createSnapshotCollector()

  const rawResults = Array.isArray(details.results) ? details.results : []
  for (let i = 0; i < rawResults.length; i += 1) {
    const item = asRecord(rawResults[i])
    if (!item) continue
    const index = finiteNumber(item.index) ?? i
    // Use canonical String(index) across results, progress, workflowChildren,
    // and async status so live tracking and session/load replay share one ID.
    const key = String(index)
    const progress = asRecord(item.progress)
    collector.upsert(key, {
      key,
      stableId: nonEmptyString(item.childId) ?? nonEmptyString(item.workflowKey),
      index,
      agent: nonEmptyString(item.agent) ?? nonEmptyString(progress?.agent),
      sessionName: nonEmptyString(item.sessionName) ?? nonEmptyString(progress?.sessionName),
      task: nonEmptyString(item.task) ?? nonEmptyString(progress?.task),
      sessionFile: absolutePathString(item.sessionFile) ?? absolutePathString(progress?.sessionFile),
      status: inferResultStatus(item),
      messages: Array.isArray(item.messages) ? item.messages : undefined,
      finalOutput: nonEmptyString(item.finalOutput),
      error: nonEmptyString(item.error) ?? nonEmptyString(progress?.error)
    })
  }

  const rawProgress = Array.isArray(details.progress) ? details.progress : []
  for (let i = 0; i < rawProgress.length; i += 1) {
    const item = asRecord(rawProgress[i])
    if (!item) continue
    const index = finiteNumber(item.index) ?? i
    const key = String(index)
    collector.upsert(key, {
      key,
      stableId: nonEmptyString(item.childId) ?? nonEmptyString(item.workflowKey),
      index,
      agent: nonEmptyString(item.agent),
      sessionName: nonEmptyString(item.sessionName),
      task: nonEmptyString(item.task),
      sessionFile: absolutePathString(item.sessionFile),
      status: mapStatusString(item.status) ?? 'running',
      error: nonEmptyString(item.error)
    })
  }

  collector.addWorkflowChildren(details.workflowChildren, 'running')

  if (collector.size() === 0 && !asyncDir) return null
  return { mode, asyncDir, children: collector.values() }
}

export function readAsyncSubagentStatus(asyncDir: string): AsyncSubagentStatusSnapshot | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(asyncDir, 'status.json'), 'utf8')) as unknown
  } catch {
    return null
  }

  const status = asRecord(parsed)
  if (!status) return null

  const runState = nonEmptyString(status.state) ?? 'running'
  const active = ACTIVE_RUN_STATES.has(runState)
  const fallbackStatus: ChildWorkStatus = active ? 'running' : (mapStatusString(runState) ?? 'completed')
  const stopReason = active ? undefined : statusToStopReason(fallbackStatus)

  const collector = createSnapshotCollector()
  const topSessionFile = absolutePathString(status.sessionFile)
  const rawSteps = Array.isArray(status.steps) ? status.steps : []
  for (let i = 0; i < rawSteps.length; i += 1) {
    const step = asRecord(rawSteps[i])
    if (!step) continue
    const index = finiteNumber(step.index) ?? i
    const key = String(index)
    collector.upsert(key, {
      key,
      stableId: nonEmptyString(step.childId) ?? nonEmptyString(step.workflowKey),
      index,
      agent: nonEmptyString(step.agent),
      sessionName: nonEmptyString(step.sessionName),
      task: nonEmptyString(step.description) ?? nonEmptyString(step.label),
      sessionFile: absolutePathString(step.sessionFile) ?? (rawSteps.length === 1 ? topSessionFile : undefined),
      cwd: absolutePathString(step.worktreePath),
      status: mapStatusString(step.status) ?? fallbackStatus,
      error: nonEmptyString(step.error)
    })
  }

  collector.addWorkflowChildren(status.workflowChildren, fallbackStatus)

  if (collector.size() === 0 && (topSessionFile || nonEmptyString(status.agent))) {
    collector.upsert('0', {
      key: '0',
      index: 0,
      agent: nonEmptyString(status.agent),
      sessionName: nonEmptyString(status.sessionName),
      task: nonEmptyString(status.task),
      sessionFile: topSessionFile,
      cwd: absolutePathString(status.worktreePath) ?? absolutePathString(status.cwd),
      status: fallbackStatus,
      error: nonEmptyString(status.error)
    })
  }

  return { active, stopReason, children: collector.values() }
}

type ChildMetadata = {
  title?: string
  description?: string
  cwd?: string
}

function applyMetadataPatch(
  sessionId: string,
  current: ChildMetadata,
  incoming: ChildMetadata,
  parentCwd: string
): SubagentSessionUpdate | null {
  const patch: SubagentSessionUpdate = { sessionUpdate: 'subagent_update', sessionId }
  let changed = false

  if (incoming.title && incoming.title !== current.title) {
    current.title = incoming.title
    patch.title = incoming.title
    changed = true
  }
  if (incoming.description && incoming.description !== current.description) {
    current.description = incoming.description
    patch.description = incoming.description
    changed = true
  }
  if (incoming.cwd && incoming.cwd !== parentCwd && incoming.cwd !== current.cwd) {
    current.cwd = incoming.cwd
    patch.cwd = incoming.cwd
    changed = true
  }

  return changed ? patch : null
}

type TrackedSubagent = ChildMetadata & {
  childSessionId: string
  announced: boolean
  lastStateKey?: string
  active: boolean
  sessionFile?: string
  tailer?: ChildSessionTailer
  fallbackEmitted: boolean
}

type ActiveToolCallState = {
  allowLaunch: boolean
  childSessionIds: Set<string>
}

type AsyncWatcherState = {
  toolCallId: string
  asyncDir: string
  childSessionIds: Set<string>
  consecutiveErrors: number
}

function makeChildSessionId(toolCallId: string, key: string): string {
  return `subagent:${toolCallId}:${key}`
}

function stateKey(state: SubagentStateUpdate): string {
  return state.state === 'idle' ? `idle:${state.stopReason ?? ''}` : state.state
}

export class SubagentTracker {
  private readonly parentSessionId: string
  private readonly parentCwd: string
  private readonly publish: SubagentPublisher
  private readonly pollIntervalMs: number

  private readonly children = new Map<string, TrackedSubagent>()
  private readonly activeToolCalls = new Map<string, ActiveToolCallState>()
  private readonly asyncWatchers = new Map<string, AsyncWatcherState>()
  private pollTimer: NodeJS.Timeout | null = null
  private parentCancelled = false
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
    if (this.disposed || !isSubagentTool(toolName)) return
    this.parentCancelled = false
    this.activeToolCalls.set(toolCallId, {
      allowLaunch: isSubagentLaunchArgs(args),
      childSessionIds: new Set<string>()
    })
  }

  onToolUpdate(toolCallId: string, partialResult: unknown): void {
    if (this.disposed) return
    const active = this.activeToolCalls.get(toolCallId)
    if (!active?.allowLaunch) return

    const run = extractSubagentRun(partialResult)
    if (!run) return

    this.syncSnapshots(toolCallId, run.children, active.childSessionIds, {
      keepRunning: true,
      stopReason: 'end_turn',
      allowFallback: false
    })
    this.syncPollTimer()
  }

  onToolEnd(toolCallId: string, result: unknown, isError: boolean): void {
    if (this.disposed) return
    const active = this.activeToolCalls.get(toolCallId)
    this.activeToolCalls.delete(toolCallId)
    if (!active?.allowLaunch) return

    const run = extractSubagentRun(result)
    const watchingAsync = !isError && Boolean(run?.asyncDir)
    const stopReason: SubagentStopReason = this.parentCancelled ? 'cancelled' : isError ? 'error' : 'end_turn'
    const seen = run
      ? this.syncSnapshots(toolCallId, run.children, active.childSessionIds, {
          keepRunning: watchingAsync,
          stopReason,
          allowFallback: true
        })
      : new Set<string>()

    if (watchingAsync && run?.asyncDir) {
      this.watchAsyncRun(toolCallId, run.asyncDir, active.childSessionIds)
    } else {
      this.finalizeActiveChildren(active.childSessionIds, seen, stopReason)
    }

    this.syncPollTimer()
  }

  onParentCancelled(): void {
    this.parentCancelled = true
  }

  resumeAsyncRuns(runs: ResumableAsyncSubagentRun[]): void {
    if (this.disposed || runs.length === 0) return

    for (const run of runs) {
      const childSessionIds = new Set<string>()
      for (const restored of run.children) {
        childSessionIds.add(restored.childSessionId)
        const child: TrackedSubagent = {
          childSessionId: restored.childSessionId,
          announced: true,
          title: restored.title,
          description: restored.description,
          cwd: restored.cwd,
          active: restored.status === 'running',
          sessionFile: restored.sessionFile,
          tailer: restored.tailer,
          fallbackEmitted: Boolean(restored.fallbackEmitted)
        }
        this.children.set(restored.childSessionId, child)
        if (restored.status === 'running') {
          this.publishState(child, { state: 'running' })
        }
      }
      this.watchAsyncRun(run.toolCallId, run.asyncDir, childSessionIds)
    }

    this.syncPollTimer()
  }

  dispose(): void {
    this.disposed = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.activeToolCalls.clear()
    this.asyncWatchers.clear()
    this.children.clear()
  }

  hasActiveWatchers(): boolean {
    if (this.asyncWatchers.size > 0) return true
    for (const child of this.children.values()) {
      if (child.active) return true
    }
    return false
  }

  private watchAsyncRun(toolCallId: string, asyncDir: string, childSessionIds: Set<string>): void {
    if (this.asyncWatchers.has(asyncDir)) return
    const watcher: AsyncWatcherState = {
      toolCallId,
      asyncDir,
      childSessionIds: new Set(childSessionIds),
      consecutiveErrors: 0
    }
    this.asyncWatchers.set(asyncDir, watcher)
    this.pollAsyncWatcher(watcher)
  }

  private syncSnapshots(
    toolCallId: string,
    snapshots: SubagentChildSnapshot[],
    childSessionIds: Set<string>,
    opts: { keepRunning: boolean; stopReason: SubagentStopReason; allowFallback: boolean }
  ): Set<string> {
    const seen = new Set<string>()
    for (const snapshot of snapshots) {
      const overrideStatus =
        !opts.keepRunning &&
        (snapshot.status === 'running' || (opts.stopReason === 'cancelled' && snapshot.status === 'failed'))
      const adjusted = overrideStatus ? { ...snapshot, status: stopReasonToStatus(opts.stopReason) } : snapshot
      const child = this.upsertChild(toolCallId, adjusted, childSessionIds)
      seen.add(child.childSessionId)
      this.syncChild(child, adjusted, { final: adjusted.status !== 'running', allowFallback: opts.allowFallback })
    }
    return seen
  }

  private finalizeActiveChildren(
    childIds: Iterable<string>,
    exclude: Set<string> | null,
    stopReason: SubagentStopReason
  ): void {
    for (const childId of childIds) {
      if (exclude?.has(childId)) continue
      const child = this.children.get(childId)
      if (!child?.active) continue
      this.drainChildTailer(child, true)
      this.publishState(child, { state: 'idle', stopReason })
    }
  }

  private upsertChild(
    toolCallId: string,
    snapshot: SubagentChildSnapshot,
    childSessionIds: Set<string>
  ): TrackedSubagent {
    if (snapshot.sessionFile) {
      for (const id of childSessionIds) {
        const candidate = this.children.get(id)
        if (candidate?.sessionFile === snapshot.sessionFile) return candidate
      }
    }

    let childSessionId = makeChildSessionId(toolCallId, snapshot.key)
    let child = this.children.get(childSessionId)
    if (child?.sessionFile && snapshot.sessionFile && child.sessionFile !== snapshot.sessionFile) {
      const base = collisionFallbackKey(snapshot)
      childSessionId = makeChildSessionId(toolCallId, base)
      child = this.children.get(childSessionId)
      for (let n = 2; child?.sessionFile && child.sessionFile !== snapshot.sessionFile; n += 1) {
        childSessionId = makeChildSessionId(toolCallId, `${base}:${n}`)
        child = this.children.get(childSessionId)
      }
    }

    if (!child) {
      child = {
        childSessionId,
        announced: false,
        active: snapshot.status === 'running',
        sessionFile: snapshot.sessionFile,
        fallbackEmitted: false
      }
      this.children.set(childSessionId, child)
    }
    childSessionIds.add(childSessionId)
    return child
  }

  private createTailer(sessionFile: string, childSessionId: string): ChildSessionTailer {
    return new ChildSessionTailer(sessionFile, {
      senderSessionId: this.parentSessionId,
      recipientSessionId: childSessionId
    })
  }

  private syncChild(
    child: TrackedSubagent,
    snapshot: SubagentChildSnapshot,
    opts: { final: boolean; allowFallback: boolean }
  ): void {
    const labels = formatChildLabels(snapshot)
    const effectiveTitle = child.tailer?.sessionTitle ?? labels.title
    const reportedCwd = snapshot.cwd && snapshot.cwd !== this.parentCwd ? snapshot.cwd : undefined
    const targetState = statusToStateUpdate(snapshot.status)

    if (!child.announced) {
      const initialState: SubagentStateUpdate = { state: 'running' }
      child.announced = true
      child.title = effectiveTitle
      child.description = labels.description
      child.cwd = reportedCwd
      child.lastStateKey = stateKey(initialState)
      child.active = true

      this.publish(this.parentSessionId, {
        sessionUpdate: 'subagent_update',
        sessionId: child.childSessionId,
        ...(child.title ? { title: child.title } : {}),
        ...(child.description ? { description: child.description } : {}),
        ...(child.cwd ? { cwd: child.cwd } : {}),
        capabilities: {},
        state: initialState
      })
    } else {
      const patch = applyMetadataPatch(
        child.childSessionId,
        child,
        { title: effectiveTitle, description: labels.description, cwd: reportedCwd },
        this.parentCwd
      )
      if (patch) this.publish(this.parentSessionId, patch)
    }

    if (snapshot.sessionFile && snapshot.sessionFile !== child.sessionFile) {
      child.sessionFile = snapshot.sessionFile
      child.tailer = this.createTailer(snapshot.sessionFile, child.childSessionId)
    } else if (child.sessionFile && !child.tailer) {
      child.tailer = this.createTailer(child.sessionFile, child.childSessionId)
    }

    this.drainChildTailer(child, opts.final)

    const hasTranscript = child.tailer?.emittedTranscript ?? false
    if (opts.final && opts.allowFallback && !child.fallbackEmitted && !hasTranscript) {
      child.fallbackEmitted = true
      const fallbackUpdates = buildFallbackTranscriptUpdates(snapshot, child.cwd ?? this.parentCwd, {
        senderSessionId: this.parentSessionId,
        recipientSessionId: child.childSessionId
      })
      for (const update of fallbackUpdates) {
        this.publish(child.childSessionId, update)
      }
    }

    // Emit terminal state transitions after draining the child's transcript so
    // the client sees final output before the subagent becomes idle. When a
    // foreground call is still in progress and no transcript exists yet, defer
    // idle until the final tool result supplies fallback output.
    if (opts.allowFallback || targetState.state === 'running' || hasTranscript) {
      this.publishState(child, targetState)
    }
  }

  private drainChildTailer(child: TrackedSubagent, final: boolean): void {
    if (!child.tailer) return

    while (true) {
      const result = child.tailer.readBatch(child.cwd ?? this.parentCwd, { final })
      const patch = applyMetadataPatch(
        child.childSessionId,
        child,
        { title: result.title, cwd: result.cwd },
        this.parentCwd
      )
      if (patch) this.publish(this.parentSessionId, patch)

      for (const update of result.updates) {
        this.publish(child.childSessionId, update)
      }

      if (!final || !result.hasMore) break
    }
  }

  private publishState(child: TrackedSubagent, state: SubagentStateUpdate): void {
    const key = stateKey(state)
    if (child.lastStateKey === key) return
    child.lastStateKey = key
    child.active = state.state === 'running'
    this.publish(this.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: child.childSessionId,
      state
    })
  }

  private pollAsyncWatcher(watcher: AsyncWatcherState): void {
    const status = readAsyncSubagentStatus(watcher.asyncDir)
    if (!status) {
      watcher.consecutiveErrors += 1
      if (watcher.consecutiveErrors >= MAX_CONSECUTIVE_STATUS_ERRORS) {
        this.asyncWatchers.delete(watcher.asyncDir)
        this.finalizeActiveChildren(watcher.childSessionIds, null, 'error')
      }
      return
    }

    watcher.consecutiveErrors = 0
    const stopReason = status.stopReason ?? 'end_turn'
    const seen = this.syncSnapshots(watcher.toolCallId, status.children, watcher.childSessionIds, {
      keepRunning: status.active,
      stopReason,
      allowFallback: true
    })

    if (!status.active) {
      this.finalizeActiveChildren(watcher.childSessionIds, seen, stopReason)
      this.asyncWatchers.delete(watcher.asyncDir)
    }
  }

  private pollTick(): void {
    if (this.disposed) return

    for (const watcher of [...this.asyncWatchers.values()]) {
      this.pollAsyncWatcher(watcher)
    }
    for (const child of this.children.values()) {
      if (child.active) this.drainChildTailer(child, false)
    }

    this.syncPollTimer()
  }

  private syncPollTimer(): void {
    if (this.disposed) return

    if (this.hasActiveWatchers()) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => this.pollTick(), this.pollIntervalMs)
        this.pollTimer.unref?.()
      }
    } else if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }
}

export async function replaySubagentToolResult(opts: {
  parentSessionId: string
  parentCwd: string
  toolCallId: string
  args?: unknown
  result: unknown
  publish: (sessionId: string, update: SubagentNotificationUpdate) => Promise<void>
  batchBytes?: number
}): Promise<ResumableAsyncSubagentRun | null> {
  if (!isSubagentLaunchArgs(opts.args)) return null

  const run = extractSubagentRun(opts.result)
  if (!run) return null

  const isError = Boolean(asRecord(opts.result)?.isError)
  const asyncStatus = !isError && run.asyncDir ? readAsyncSubagentStatus(run.asyncDir) : null
  const isActiveAsync = Boolean(!isError && run.asyncDir && asyncStatus?.active !== false)
  const children = asyncStatus && asyncStatus.children.length > 0 ? asyncStatus.children : run.children
  const resumableChildren: ResumableChildState[] = []

  for (const snapshot of children) {
    const childSessionId = makeChildSessionId(opts.toolCallId, snapshot.key)
    const labels = formatChildLabels(snapshot)
    const final = !(isActiveAsync && snapshot.status === 'running')
    const tailer = snapshot.sessionFile
      ? new ChildSessionTailer(snapshot.sessionFile, {
          senderSessionId: opts.parentSessionId,
          recipientSessionId: childSessionId
        })
      : undefined

    const firstBatch = tailer
      ? tailer.readBatch(snapshot.cwd ?? opts.parentCwd, { final, maxBytes: opts.batchBytes })
      : null

    let effectiveCwd = firstBatch?.cwd ?? snapshot.cwd
    const meta: ChildMetadata = {
      title: firstBatch?.title ?? labels.title,
      description: labels.description,
      cwd: effectiveCwd && effectiveCwd !== opts.parentCwd ? effectiveCwd : undefined
    }

    await opts.publish(opts.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: childSessionId,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.cwd ? { cwd: meta.cwd } : {})
    })

    if (tailer && firstBatch) {
      for (const update of firstBatch.updates) {
        await opts.publish(childSessionId, update)
      }

      const stopAtOffset = final ? undefined : firstBatch.fileSize
      let hasMore = firstBatch.hasMore
      while (hasMore) {
        const batch = tailer.readBatch(effectiveCwd ?? opts.parentCwd, {
          final,
          maxBytes: opts.batchBytes,
          stopAtOffset
        })
        if (batch.cwd) effectiveCwd = batch.cwd
        const patch = applyMetadataPatch(childSessionId, meta, { title: batch.title, cwd: batch.cwd }, opts.parentCwd)
        if (patch) await opts.publish(opts.parentSessionId, patch)

        for (const update of batch.updates) {
          await opts.publish(childSessionId, update)
        }
        hasMore = batch.hasMore
      }
    }

    let fallbackEmitted = false
    if (final && !(tailer?.emittedTranscript ?? false)) {
      const fallbackUpdates = buildFallbackTranscriptUpdates(snapshot, effectiveCwd ?? opts.parentCwd, {
        senderSessionId: opts.parentSessionId,
        recipientSessionId: childSessionId
      })
      for (const update of fallbackUpdates) {
        await opts.publish(childSessionId, update)
      }
      fallbackEmitted = true
    }

    resumableChildren.push({
      childSessionId,
      title: meta.title,
      description: meta.description,
      cwd: meta.cwd,
      sessionFile: snapshot.sessionFile,
      status: snapshot.status,
      tailer,
      fallbackEmitted
    })
  }

  return isActiveAsync && run.asyncDir
    ? { toolCallId: opts.toolCallId, asyncDir: run.asyncDir, children: resumableChildren }
    : null
}
