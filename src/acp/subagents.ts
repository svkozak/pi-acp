import type { ContentBlock, SessionUpdate, Stream, ToolCallContent } from '@agentclientprotocol/sdk'
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  bashCommand,
  bashExitCode,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.js'
import { normalizePiMessageText } from './translate/pi-messages.js'
import { toToolCallLocations, toToolKind, toolResultToText } from './translate/pi-tools.js'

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

export type SubagentNotificationUpdate = SessionUpdate | SubagentSessionUpdate

export type SubagentPublisher = (sessionId: string, update: SubagentNotificationUpdate) => void

export type ChildWorkStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export type SubagentChildSnapshot = {
  key: string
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

export type ResumableChildState = {
  childSessionId: string
  key: string
  index?: number
  title?: string
  description?: string
  cwd?: string
  sessionFile?: string
  status: ChildWorkStatus
  tailer?: ChildSessionTailer
}

export type ResumableAsyncSubagentRun = {
  toolCallId: string
  asyncDir: string
  children: ResumableChildState[]
}

const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_BATCH_BYTES = 4 * 1024 * 1024
const MAX_LINE_BYTES = 16 * 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
const MAX_TITLE_CHARS = 80
const MAX_CONSECUTIVE_STATUS_ERRORS = 20
const PRESERVED_SUBAGENTS_META_KEY = '__piAcpSubagentsCapability'

const ACTIVE_RUN_STATES = new Set(['queued', 'running'])

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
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
  if (!params) return message

  const caps = asRecord(params.clientCapabilities)
  if (!caps) return message

  const rawSubagents = asRecord(caps.subagents)
  const existingMeta = asRecord(caps._meta)
  if (caps._meta !== undefined && caps._meta !== null && existingMeta === null) {
    return message
  }

  if (!rawSubagents) {
    if (!existingMeta || !Object.hasOwn(existingMeta, PRESERVED_SUBAGENTS_META_KEY)) {
      return message
    }
    const sanitizedMeta = { ...existingMeta }
    delete sanitizedMeta[PRESERVED_SUBAGENTS_META_KEY]
    return {
      ...msg,
      params: {
        ...params,
        clientCapabilities: {
          ...caps,
          _meta: sanitizedMeta
        }
      }
    } as T
  }

  return {
    ...msg,
    params: {
      ...params,
      clientCapabilities: {
        ...caps,
        _meta: {
          ...(existingMeta ?? {}),
          [PRESERVED_SUBAGENTS_META_KEY]: rawSubagents
        }
      }
    }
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
  const record = asRecord(args)
  if (!record) return true
  const action = nonEmptyString(record.action)
  if (!action) return true
  return action.toLowerCase() === 'resume'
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
  const progress = asRecord(record.progress)
  const fromProgress = mapStatusString(progress?.status)
  if (fromProgress) return fromProgress

  if (record.stopped === true || record.interrupted === true) return 'cancelled'
  const exitCode = finiteNumber(record.exitCode)
  if ((exitCode !== undefined && exitCode !== 0) || nonEmptyString(record.error) !== undefined) {
    return 'failed'
  }
  return 'completed'
}

function statusToStateUpdate(status: ChildWorkStatus): SubagentStateUpdate {
  switch (status) {
    case 'running':
      return { state: 'running' }
    case 'cancelled':
      return { state: 'idle', stopReason: 'cancelled' }
    case 'failed':
      return { state: 'idle', stopReason: 'error' }
    case 'completed':
      return { state: 'idle', stopReason: 'end_turn' }
  }
}

function mergeChildSnapshot(
  existing: SubagentChildSnapshot | undefined,
  incoming: SubagentChildSnapshot
): SubagentChildSnapshot {
  if (!existing) return incoming
  return {
    key: existing.key,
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

function formatChildLabels(snapshot: SubagentChildSnapshot): { title?: string; description?: string } {
  const agent = nonEmptyString(snapshot.agent)
  const sessionName = nonEmptyString(snapshot.sessionName)
  const taskSummary = snapshot.task ? summarizeTitle(snapshot.task) : undefined
  const title = sessionName ?? (taskSummary || undefined) ?? agent ?? snapshot.key
  const description = agent && title && agent.toLowerCase() !== title.toLowerCase() ? agent : undefined
  return { title, description }
}

export function extractSubagentRun(toolCallId: string, result: unknown): ExtractedSubagentRun | null {
  const resultRecord = asRecord(result)
  const details = asRecord(resultRecord?.details)
  if (!details) return null

  const mode = nonEmptyString(details.mode)
  if (!mode || mode === 'management') return null

  const asyncDir = absolutePathString(details.asyncDir)
  const byKey = new Map<string, SubagentChildSnapshot>()
  const indexToKey = new Map<number, string>()
  const sessionFileToKey = new Map<string, string>()

  const upsert = (preferredKey: string, snapshot: SubagentChildSnapshot): string => {
    const key = (snapshot.sessionFile ? sessionFileToKey.get(snapshot.sessionFile) : undefined) ?? preferredKey
    const merged = mergeChildSnapshot(byKey.get(key), { ...snapshot, key })
    byKey.set(key, merged)
    if (merged.sessionFile) sessionFileToKey.set(merged.sessionFile, key)
    return key
  }

  const rawResults = Array.isArray(details.results) ? details.results : []
  for (let i = 0; i < rawResults.length; i += 1) {
    const item = asRecord(rawResults[i])
    if (!item) continue
    const index = finiteNumber(item.index) ?? i
    const preferredKey = nonEmptyString(item.workflowKey) ?? String(index)
    const progress = asRecord(item.progress)
    const key = upsert(preferredKey, {
      key: preferredKey,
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
    indexToKey.set(index, key)
  }

  const rawProgress = Array.isArray(details.progress) ? details.progress : []
  for (let i = 0; i < rawProgress.length; i += 1) {
    const item = asRecord(rawProgress[i])
    if (!item) continue
    const index = finiteNumber(item.index) ?? i
    const preferredKey = indexToKey.get(index) ?? String(index)
    const status = mapStatusString(item.status) ?? 'running'
    const key = upsert(preferredKey, {
      key: preferredKey,
      index,
      agent: nonEmptyString(item.agent),
      sessionName: nonEmptyString(item.sessionName),
      task: nonEmptyString(item.task),
      sessionFile: absolutePathString(item.sessionFile),
      status,
      error: nonEmptyString(item.error)
    })
    indexToKey.set(index, key)
  }

  const workflowChildren = asRecord(details.workflowChildren)
  const rawWorkflowChildren = Array.isArray(workflowChildren?.children) ? workflowChildren.children : []
  for (let i = 0; i < rawWorkflowChildren.length; i += 1) {
    const item = asRecord(rawWorkflowChildren[i])
    if (!item) continue
    const preferredKey = nonEmptyString(item.childId) ?? String(i)
    const status = mapStatusString(item.state) ?? 'running'
    upsert(preferredKey, {
      key: preferredKey,
      index: finiteNumber(item.index),
      agent: nonEmptyString(item.agent),
      sessionName: nonEmptyString(item.sessionName),
      sessionFile: absolutePathString(item.sessionFile),
      status
    })
  }

  if (byKey.size === 0 && !asyncDir) return null
  void toolCallId

  return {
    mode,
    asyncDir,
    children: [...byKey.values()]
  }
}

export type AsyncSubagentStatusSnapshot = {
  active: boolean
  stopReason?: SubagentStopReason
  children: SubagentChildSnapshot[]
}

export function readAsyncSubagentStatus(asyncDir: string): AsyncSubagentStatusSnapshot | null {
  let raw: string
  try {
    raw = readFileSync(join(asyncDir, 'status.json'), 'utf8')
  } catch {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return null
  }

  const status = asRecord(parsed)
  if (!status) return null

  const runState = nonEmptyString(status.state) ?? 'running'
  const active = ACTIVE_RUN_STATES.has(runState)
  const runStopReason: SubagentStopReason | undefined = active
    ? undefined
    : runState === 'stopped' || runState === 'paused'
      ? 'cancelled'
      : runState === 'failed' || runState === 'rejected' || runState === 'partial'
        ? 'error'
        : 'end_turn'
  const fallbackStatus: ChildWorkStatus = active
    ? 'running'
    : runStopReason === 'cancelled'
      ? 'cancelled'
      : runStopReason === 'error'
        ? 'failed'
        : 'completed'

  const byKey = new Map<string, SubagentChildSnapshot>()
  const sessionFileToKey = new Map<string, string>()

  const upsert = (preferredKey: string, snapshot: SubagentChildSnapshot): void => {
    const key = (snapshot.sessionFile ? sessionFileToKey.get(snapshot.sessionFile) : undefined) ?? preferredKey
    const merged = mergeChildSnapshot(byKey.get(key), { ...snapshot, key })
    byKey.set(key, merged)
    if (merged.sessionFile) sessionFileToKey.set(merged.sessionFile, key)
  }

  const topSessionFile = absolutePathString(status.sessionFile)
  const rawSteps = Array.isArray(status.steps) ? status.steps : []
  for (let i = 0; i < rawSteps.length; i += 1) {
    const step = asRecord(rawSteps[i])
    if (!step) continue
    const index = finiteNumber(step.index) ?? i
    const preferredKey = nonEmptyString(step.childId) ?? nonEmptyString(step.workflowKey) ?? String(index)
    const stepStatus = mapStatusString(step.status) ?? fallbackStatus
    upsert(preferredKey, {
      key: preferredKey,
      index,
      agent: nonEmptyString(step.agent),
      sessionName: nonEmptyString(step.sessionName),
      task: nonEmptyString(step.description) ?? nonEmptyString(step.label),
      sessionFile: absolutePathString(step.sessionFile) ?? (rawSteps.length === 1 ? topSessionFile : undefined),
      cwd: absolutePathString(step.worktreePath),
      status: stepStatus,
      error: nonEmptyString(step.error)
    })
  }

  const workflowChildren = asRecord(status.workflowChildren)
  const rawWorkflowChildren = Array.isArray(workflowChildren?.children) ? workflowChildren.children : []
  for (let i = 0; i < rawWorkflowChildren.length; i += 1) {
    const child = asRecord(rawWorkflowChildren[i])
    if (!child) continue
    const preferredKey = nonEmptyString(child.childId) ?? String(i)
    const childStatus = mapStatusString(child.state) ?? fallbackStatus
    upsert(preferredKey, {
      key: preferredKey,
      index: finiteNumber(child.index),
      agent: nonEmptyString(child.agent),
      sessionName: nonEmptyString(child.sessionName),
      sessionFile: absolutePathString(child.sessionFile),
      status: childStatus
    })
  }

  if (byKey.size === 0 && (topSessionFile || nonEmptyString(status.agent))) {
    upsert('0', {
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

  return {
    active,
    stopReason: runStopReason,
    children: [...byKey.values()]
  }
}

type ToolTrackingState = {
  emittedToolCalls: Set<string>
  bashToolCalls: Set<string>
}

export function translatePiMessageToUpdates(message: unknown, cwd: string, state: ToolTrackingState): SessionUpdate[] {
  const record = asRecord(message)
  if (!record) return []

  const role = nonEmptyString(record.role)
  const updates: SessionUpdate[] = []

  if (role === 'user') {
    const text = normalizePiMessageText(record.content)
    if (text) {
      updates.push({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text } satisfies ContentBlock
      })
    }
    return updates
  }

  if (role === 'assistant') {
    if (typeof record.content === 'string') {
      if (record.content) {
        updates.push({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: record.content } satisfies ContentBlock
        })
      }
      return updates
    }

    if (!Array.isArray(record.content)) return updates
    for (const rawBlock of record.content) {
      const block = asRecord(rawBlock)
      if (!block) continue
      const blockType = nonEmptyString(block.type)

      if (blockType === 'thinking') {
        const thinking =
          typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : ''
        if (thinking) {
          updates.push({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: thinking } satisfies ContentBlock
          })
        }
        continue
      }

      if (blockType === 'text') {
        const text = typeof block.text === 'string' ? block.text : ''
        if (text) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text } satisfies ContentBlock
          })
        }
        continue
      }

      if (blockType === 'toolCall') {
        const toolCallId = nonEmptyString(block.id)
        if (!toolCallId) continue
        const toolName = nonEmptyString(block.name) ?? 'tool'
        const rawInput = block.arguments
        state.emittedToolCalls.add(toolCallId)

        if (isBashTool(toolName)) {
          state.bashToolCalls.add(toolCallId)
          updates.push({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: bashCommand(rawInput) ?? toolName,
            kind: 'execute',
            status: 'in_progress',
            locations: toToolCallLocations(rawInput, cwd),
            content: bashTerminalContent(toolCallId),
            _meta: bashTerminalInfoMeta(toolCallId, cwd)
          })
        } else {
          updates.push({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: toolName,
            kind: toToolKind(toolName),
            status: 'in_progress',
            locations: toToolCallLocations(rawInput, cwd),
            rawInput
          })
        }
      }
    }
    return updates
  }

  if (role === 'toolResult') {
    const toolCallId = nonEmptyString(record.toolCallId)
    if (!toolCallId) return updates
    const toolName = nonEmptyString(record.toolName) ?? 'tool'
    const isError = Boolean(record.isError)
    const status = isError ? 'failed' : 'completed'

    if (isBashTool(toolName) || state.bashToolCalls.has(toolCallId)) {
      if (!state.emittedToolCalls.has(toolCallId)) {
        state.emittedToolCalls.add(toolCallId)
        state.bashToolCalls.add(toolCallId)
        updates.push({
          sessionUpdate: 'tool_call',
          toolCallId,
          title: bashCommand(record) ?? toolName,
          kind: 'execute',
          status: 'in_progress',
          content: bashTerminalContent(toolCallId),
          _meta: bashTerminalInfoMeta(toolCallId, cwd)
        })
      }
      const text = bashResultText(record)
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        _meta: {
          ...(text ? bashTerminalOutputMeta(toolCallId, text) : {}),
          ...bashTerminalExitMeta(toolCallId, bashExitCode(record, isError))
        }
      })
      return updates
    }

    if (!state.emittedToolCalls.has(toolCallId)) {
      state.emittedToolCalls.add(toolCallId)
      updates.push({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: toolName,
        kind: toToolKind(toolName),
        status: 'in_progress'
      })
    }

    const text = toolResultToText(record)
    updates.push({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status,
      content: text ? ([{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[]) : undefined,
      rawOutput: record
    })
  }

  return updates
}

export type ChildSessionTailResult = {
  updates: SessionUpdate[]
  cwd?: string
  title?: string
}

export type ChildSessionTailBatchResult = ChildSessionTailResult & {
  hasMore: boolean
  fileSize: number
}

export class ChildSessionTailer {
  readonly path: string
  private readonly maxLineBytes: number
  private byteOffset = 0
  private pendingChunks: Buffer[] = []
  private pendingBytes = 0
  private discardingOversizedLine = false
  private readonly toolState: ToolTrackingState = {
    emittedToolCalls: new Set<string>(),
    bashToolCalls: new Set<string>()
  }
  private sessionCwd: string | undefined
  emittedTranscript = false

  constructor(path: string, opts?: { maxLineBytes?: number }) {
    this.path = path
    this.maxLineBytes = Math.max(1, opts?.maxLineBytes ?? MAX_LINE_BYTES)
  }

  private resetLineBuffer(): void {
    this.pendingChunks = []
    this.pendingBytes = 0
    this.discardingOversizedLine = false
  }

  private appendPending(slice: Buffer): void {
    if (slice.length === 0 || this.discardingOversizedLine) return
    if (this.pendingBytes + slice.length > this.maxLineBytes) {
      this.pendingChunks = []
      this.pendingBytes = 0
      this.discardingOversizedLine = true
      return
    }
    this.pendingChunks.push(Buffer.from(slice))
    this.pendingBytes += slice.length
  }

  private parseLine(rawLine: string, fallbackCwd: string, acc: ChildSessionTailResult): void {
    const line = rawLine.trim()
    if (!line) return

    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      return
    }

    const entry = asRecord(parsed)
    if (!entry) return
    const entryType = nonEmptyString(entry.type)

    if (entryType === 'session') {
      const cwd = absolutePathString(entry.cwd)
      if (cwd) {
        this.sessionCwd = cwd
        acc.cwd = cwd
      }
      return
    }

    if (entryType === 'session_info') {
      const name = nonEmptyString(entry.name)
      if (name) acc.title = name
      return
    }

    if (entryType === 'message') {
      const effectiveCwd = this.sessionCwd ?? fallbackCwd
      const translated = translatePiMessageToUpdates(entry.message, effectiveCwd, this.toolState)
      if (translated.length > 0) {
        this.emittedTranscript = true
        acc.updates.push(...translated)
      }
    }
  }

  private completeLine(segment: Buffer, fallbackCwd: string, acc: ChildSessionTailResult): void {
    if (this.discardingOversizedLine) {
      this.resetLineBuffer()
      return
    }
    if (this.pendingBytes + segment.length > this.maxLineBytes) {
      this.resetLineBuffer()
      return
    }

    let lineBuf: Buffer
    if (this.pendingChunks.length === 0) {
      lineBuf = segment
    } else {
      if (segment.length > 0) this.pendingChunks.push(segment)
      lineBuf = Buffer.concat(this.pendingChunks)
      this.pendingChunks = []
      this.pendingBytes = 0
    }

    if (lineBuf.length === 0) return
    this.parseLine(lineBuf.toString('utf8'), fallbackCwd, acc)
  }

  private flushPending(fallbackCwd: string, acc: ChildSessionTailResult): void {
    if (this.discardingOversizedLine) {
      this.resetLineBuffer()
      return
    }
    if (this.pendingChunks.length === 0) return
    const lineBuf = this.pendingChunks.length === 1 ? this.pendingChunks[0] : Buffer.concat(this.pendingChunks)
    this.pendingChunks = []
    this.pendingBytes = 0
    this.parseLine(lineBuf.toString('utf8'), fallbackCwd, acc)
  }

  readBatch(
    fallbackCwd: string,
    opts?: { final?: boolean; maxBytes?: number; stopAtOffset?: number }
  ): ChildSessionTailBatchResult {
    const final = opts?.final ?? false
    const maxBytes = Math.max(1, opts?.maxBytes ?? DEFAULT_BATCH_BYTES)
    const acc: ChildSessionTailResult = { updates: [] }

    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return { updates: [], hasMore: false, fileSize: 0 }
    }

    let fileSize = 0
    try {
      fileSize = fstatSync(fd).size
      let truncated = false
      if (fileSize < this.byteOffset) {
        this.byteOffset = 0
        this.resetLineBuffer()
        truncated = true
      }

      const targetEnd =
        !truncated && typeof opts?.stopAtOffset === 'number' ? Math.min(fileSize, opts.stopAtOffset) : fileSize

      let remaining = Math.min(Math.max(0, targetEnd - this.byteOffset), maxBytes)
      let pos = this.byteOffset
      let hitEof = false

      while (remaining > 0) {
        const len = Math.min(remaining, READ_CHUNK_BYTES)
        const buf = Buffer.allocUnsafe(len)
        const bytesRead = readSync(fd, buf, 0, len, pos)
        if (bytesRead <= 0) {
          hitEof = true
          break
        }
        const chunk = bytesRead === len ? buf : buf.subarray(0, bytesRead)
        pos += bytesRead
        remaining -= bytesRead

        let start = 0
        while (start < chunk.length) {
          const nl = chunk.indexOf(0x0a, start)
          if (nl === -1) {
            this.appendPending(chunk.subarray(start))
            break
          }
          this.completeLine(chunk.subarray(start, nl), fallbackCwd, acc)
          start = nl + 1
        }
      }

      this.byteOffset = pos
      const reachedTarget = hitEof || this.byteOffset >= targetEnd
      if (final && reachedTarget) {
        this.flushPending(fallbackCwd, acc)
      }

      return {
        updates: acc.updates,
        cwd: acc.cwd,
        title: acc.title,
        hasMore: !reachedTarget,
        fileSize
      }
    } catch {
      return { updates: acc.updates, cwd: acc.cwd, title: acc.title, hasMore: false, fileSize }
    } finally {
      try {
        closeSync(fd)
      } catch {
        // ignore close failures
      }
    }
  }

  readUpdates(fallbackCwd: string, opts?: { final?: boolean; maxBytes?: number }): ChildSessionTailResult {
    const final = opts?.final ?? false
    if (!final) {
      const batch = this.readBatch(fallbackCwd, { final: false, maxBytes: opts?.maxBytes })
      return { updates: batch.updates, cwd: batch.cwd, title: batch.title }
    }

    const updates: SessionUpdate[] = []
    let cwd: string | undefined
    let title: string | undefined
    while (true) {
      const batch = this.readBatch(fallbackCwd, { final: true, maxBytes: opts?.maxBytes })
      if (batch.cwd) cwd = batch.cwd
      if (batch.title) title = batch.title
      if (batch.updates.length > 0) updates.push(...batch.updates)
      if (!batch.hasMore) break
    }
    return { updates, cwd, title }
  }
}

type TrackedSubagent = {
  childSessionId: string
  key: string
  toolCallId: string
  announced: boolean
  title?: string
  description?: string
  cwd?: string
  lastStateKey?: string
  active: boolean
  sessionFile?: string
  tailer?: ChildSessionTailer
  fallbackEmitted: boolean
}

type ActiveToolCallState = {
  allowLaunch: boolean
  childSessionIds: Set<string>
  indexToChildId: Map<number, string>
}

type AsyncWatcherState = {
  toolCallId: string
  asyncDir: string
  childSessionIds: Set<string>
  indexToChildId: Map<number, string>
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
      childSessionIds: new Set<string>(),
      indexToChildId: new Map<number, string>()
    })
  }

  onToolUpdate(toolCallId: string, partialResult: unknown): void {
    if (this.disposed) return
    const active = this.activeToolCalls.get(toolCallId)
    if (!active || !active.allowLaunch) return

    const run = extractSubagentRun(toolCallId, partialResult)
    if (!run) return

    for (const snapshot of run.children) {
      const child = this.upsertChild(toolCallId, snapshot, active.childSessionIds, active.indexToChildId)
      this.syncChild(child, snapshot, { final: snapshot.status !== 'running' })
    }

    this.syncPollTimer()
  }

  onToolEnd(toolCallId: string, result: unknown, isError: boolean): void {
    if (this.disposed) return
    const active = this.activeToolCalls.get(toolCallId)
    this.activeToolCalls.delete(toolCallId)
    if (!active || !active.allowLaunch) return

    const run = extractSubagentRun(toolCallId, result)
    const watchingAsync = !isError && Boolean(run?.asyncDir)

    const seenInFinal = new Set<string>()
    if (run) {
      for (const snapshot of run.children) {
        const finalStatus: ChildWorkStatus =
          snapshot.status === 'running' && !watchingAsync
            ? this.parentCancelled
              ? 'cancelled'
              : isError
                ? 'failed'
                : 'completed'
            : snapshot.status
        const adjusted = finalStatus === snapshot.status ? snapshot : { ...snapshot, status: finalStatus }
        const child = this.upsertChild(toolCallId, adjusted, active.childSessionIds, active.indexToChildId)
        seenInFinal.add(child.childSessionId)
        this.syncChild(child, adjusted, { final: adjusted.status !== 'running' })
      }
    }

    if (watchingAsync && run?.asyncDir) {
      this.watchAsyncRun(toolCallId, run.asyncDir, active.childSessionIds, active.indexToChildId)
    } else {
      for (const childId of active.childSessionIds) {
        if (seenInFinal.has(childId)) continue
        const child = this.children.get(childId)
        if (!child || !child.active) continue
        this.drainChildTailer(child, true)
        const stopReason: SubagentStopReason = this.parentCancelled ? 'cancelled' : isError ? 'error' : 'end_turn'
        this.publishState(child, { state: 'idle', stopReason })
      }
    }

    this.syncPollTimer()
  }

  onParentCancelled(): void {
    this.parentCancelled = true
  }

  resumeAsyncRuns(runs: ResumableAsyncSubagentRun[]): void {
    if (this.disposed || runs.length === 0) return

    for (const run of runs) {
      const childIds = new Set<string>()
      const indexToChildId = new Map<number, string>()
      for (const restored of run.children) {
        childIds.add(restored.childSessionId)
        if (restored.index !== undefined) indexToChildId.set(restored.index, restored.childSessionId)
        const child: TrackedSubagent = {
          childSessionId: restored.childSessionId,
          key: restored.key,
          toolCallId: run.toolCallId,
          announced: true,
          title: restored.title,
          description: restored.description,
          cwd: restored.cwd,
          active: restored.status === 'running',
          sessionFile: restored.sessionFile,
          tailer: restored.tailer,
          fallbackEmitted: false
        }
        this.children.set(restored.childSessionId, child)
        if (restored.status === 'running') {
          this.publishState(child, { state: 'running' })
        }
      }
      this.watchAsyncRun(run.toolCallId, run.asyncDir, childIds, indexToChildId)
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

  private watchAsyncRun(
    toolCallId: string,
    asyncDir: string,
    childSessionIds: Set<string>,
    indexToChildId: Map<number, string>
  ): void {
    if (this.asyncWatchers.has(asyncDir)) return
    const watcher: AsyncWatcherState = {
      toolCallId,
      asyncDir,
      childSessionIds: new Set(childSessionIds),
      indexToChildId: new Map(indexToChildId),
      consecutiveErrors: 0
    }
    this.asyncWatchers.set(asyncDir, watcher)
    this.pollAsyncWatcher(watcher)
  }

  private upsertChild(
    toolCallId: string,
    snapshot: SubagentChildSnapshot,
    groupIds: Set<string>,
    indexToChildId: Map<number, string>
  ): TrackedSubagent {
    const preferredId = makeChildSessionId(toolCallId, snapshot.key)
    let existing = this.children.get(preferredId)

    // Correlate by sessionFile or launch-local index when a child's key changes
    // between an early numeric progress index and a named workflow key/childId.
    if (!existing && snapshot.sessionFile) {
      for (const id of groupIds) {
        const candidate = this.children.get(id)
        if (candidate?.sessionFile && candidate.sessionFile === snapshot.sessionFile) {
          existing = candidate
          break
        }
      }
    }

    if (!existing && snapshot.index !== undefined) {
      const aliasedId = indexToChildId.get(snapshot.index)
      if (aliasedId) {
        existing = this.children.get(aliasedId)
      }
    }

    if (existing) {
      groupIds.add(existing.childSessionId)
      if (snapshot.index !== undefined) indexToChildId.set(snapshot.index, existing.childSessionId)
      return existing
    }

    const child: TrackedSubagent = {
      childSessionId: preferredId,
      key: snapshot.key,
      toolCallId,
      announced: false,
      active: snapshot.status === 'running',
      sessionFile: snapshot.sessionFile,
      fallbackEmitted: false
    }
    this.children.set(preferredId, child)
    groupIds.add(preferredId)
    if (snapshot.index !== undefined) indexToChildId.set(snapshot.index, preferredId)
    return child
  }

  private syncChild(child: TrackedSubagent, snapshot: SubagentChildSnapshot, opts: { final: boolean }): void {
    const labels = formatChildLabels(snapshot)
    const reportedCwd = snapshot.cwd && snapshot.cwd !== this.parentCwd ? snapshot.cwd : undefined
    const targetState = statusToStateUpdate(snapshot.status)

    if (!child.announced) {
      const initialState: SubagentStateUpdate = { state: 'running' }
      child.announced = true
      child.title = labels.title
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
      const patch: SubagentSessionUpdate = {
        sessionUpdate: 'subagent_update',
        sessionId: child.childSessionId
      }
      let hasPatch = false

      if (labels.title && labels.title !== child.title) {
        child.title = labels.title
        patch.title = labels.title
        hasPatch = true
      }
      if (labels.description && labels.description !== child.description) {
        child.description = labels.description
        patch.description = labels.description
        hasPatch = true
      }
      if (reportedCwd && reportedCwd !== child.cwd) {
        child.cwd = reportedCwd
        patch.cwd = reportedCwd
        hasPatch = true
      }

      if (hasPatch) {
        this.publish(this.parentSessionId, patch)
      }
    }

    if (snapshot.sessionFile && snapshot.sessionFile !== child.sessionFile) {
      child.sessionFile = snapshot.sessionFile
      child.tailer = new ChildSessionTailer(snapshot.sessionFile)
    } else if (child.sessionFile && !child.tailer) {
      child.tailer = new ChildSessionTailer(child.sessionFile)
    }

    this.drainChildTailer(child, opts.final)

    if (opts.final && !child.fallbackEmitted && !(child.tailer?.emittedTranscript ?? false)) {
      this.emitFallbackTranscript(child, snapshot)
    }

    // Emit terminal state transitions after draining the child's transcript so
    // the client sees final output before the subagent becomes idle.
    this.publishState(child, targetState)
  }

  private drainChildTailer(child: TrackedSubagent, final: boolean): void {
    if (!child.tailer) return

    while (true) {
      const result = child.tailer.readBatch(child.cwd ?? this.parentCwd, { final })

      const patch: SubagentSessionUpdate = {
        sessionUpdate: 'subagent_update',
        sessionId: child.childSessionId
      }
      let hasPatch = false

      if (result.title && result.title !== child.title) {
        child.title = result.title
        patch.title = result.title
        hasPatch = true
      }
      if (result.cwd && result.cwd !== this.parentCwd && result.cwd !== child.cwd) {
        child.cwd = result.cwd
        patch.cwd = result.cwd
        hasPatch = true
      }
      if (hasPatch) {
        this.publish(this.parentSessionId, patch)
      }

      for (const update of result.updates) {
        this.publish(child.childSessionId, update)
      }

      if (!final || !result.hasMore) break
    }
  }

  private emitFallbackTranscript(child: TrackedSubagent, snapshot: SubagentChildSnapshot): void {
    child.fallbackEmitted = true
    const effectiveCwd = child.cwd ?? this.parentCwd
    let emittedAny = false

    if (snapshot.messages && snapshot.messages.length > 0) {
      const toolState: ToolTrackingState = {
        emittedToolCalls: new Set<string>(),
        bashToolCalls: new Set<string>()
      }
      for (const message of snapshot.messages) {
        const updates = translatePiMessageToUpdates(message, effectiveCwd, toolState)
        for (const update of updates) {
          emittedAny = true
          this.publish(child.childSessionId, update)
        }
      }
      if (emittedAny) return
    }

    if (snapshot.task) {
      this.publish(child.childSessionId, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: snapshot.task } satisfies ContentBlock
      })
    }

    const output = snapshot.finalOutput ?? snapshot.error
    if (output) {
      this.publish(child.childSessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: output } satisfies ContentBlock
      })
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
        for (const childId of watcher.childSessionIds) {
          const child = this.children.get(childId)
          if (!child || !child.active) continue
          this.drainChildTailer(child, true)
          this.publishState(child, { state: 'idle', stopReason: 'error' })
        }
      }
      return
    }

    watcher.consecutiveErrors = 0
    const seen = new Set<string>()

    for (const snapshot of status.children) {
      const effectiveStatus: ChildWorkStatus =
        !status.active && snapshot.status === 'running'
          ? status.stopReason === 'cancelled'
            ? 'cancelled'
            : status.stopReason === 'error'
              ? 'failed'
              : 'completed'
          : snapshot.status
      const adjusted = effectiveStatus === snapshot.status ? snapshot : { ...snapshot, status: effectiveStatus }
      const child = this.upsertChild(watcher.toolCallId, adjusted, watcher.childSessionIds, watcher.indexToChildId)
      seen.add(child.childSessionId)
      this.syncChild(child, adjusted, { final: adjusted.status !== 'running' })
    }

    if (!status.active) {
      for (const childId of watcher.childSessionIds) {
        if (seen.has(childId)) continue
        const child = this.children.get(childId)
        if (!child || !child.active) continue
        this.drainChildTailer(child, true)
        this.publishState(child, { state: 'idle', stopReason: status.stopReason ?? 'end_turn' })
      }
      this.asyncWatchers.delete(watcher.asyncDir)
    }
  }

  private pollTick(): void {
    if (this.disposed) return

    for (const watcher of [...this.asyncWatchers.values()]) {
      this.pollAsyncWatcher(watcher)
    }

    for (const child of this.children.values()) {
      if (child.active) {
        this.drainChildTailer(child, false)
      }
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

  const run = extractSubagentRun(opts.toolCallId, opts.result)
  if (!run) return null

  const isError = Boolean(asRecord(opts.result)?.isError)
  const asyncStatus = !isError && run.asyncDir ? readAsyncSubagentStatus(run.asyncDir) : null
  const isActiveAsync = Boolean(run.asyncDir && asyncStatus?.active)
  const children = asyncStatus && asyncStatus.children.length > 0 ? asyncStatus.children : run.children
  const resumableChildren: ResumableChildState[] = []

  for (const snapshot of children) {
    const childSessionId = makeChildSessionId(opts.toolCallId, snapshot.key)
    const labels = formatChildLabels(snapshot)
    const final = !(isActiveAsync && snapshot.status === 'running')
    const tailer = snapshot.sessionFile ? new ChildSessionTailer(snapshot.sessionFile) : undefined

    const firstBatch = tailer
      ? tailer.readBatch(snapshot.cwd ?? opts.parentCwd, { final, maxBytes: opts.batchBytes })
      : null

    let title = firstBatch?.title ?? labels.title
    let cwd = firstBatch?.cwd ?? snapshot.cwd
    let reportedCwd = cwd && cwd !== opts.parentCwd ? cwd : undefined

    await opts.publish(opts.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: childSessionId,
      ...(title ? { title } : {}),
      ...(labels.description ? { description: labels.description } : {}),
      ...(reportedCwd ? { cwd: reportedCwd } : {})
    })

    if (tailer && firstBatch) {
      for (const update of firstBatch.updates) {
        await opts.publish(childSessionId, update)
      }

      const stopAtOffset = final ? undefined : firstBatch.fileSize
      let hasMore = firstBatch.hasMore
      while (hasMore) {
        const batch = tailer.readBatch(cwd ?? opts.parentCwd, {
          final,
          maxBytes: opts.batchBytes,
          stopAtOffset
        })

        const patch: SubagentSessionUpdate = {
          sessionUpdate: 'subagent_update',
          sessionId: childSessionId
        }
        let hasPatch = false

        if (batch.title && batch.title !== title) {
          title = batch.title
          patch.title = batch.title
          hasPatch = true
        }
        if (batch.cwd && batch.cwd !== opts.parentCwd && batch.cwd !== reportedCwd) {
          cwd = batch.cwd
          reportedCwd = batch.cwd
          patch.cwd = batch.cwd
          hasPatch = true
        }
        if (hasPatch) {
          await opts.publish(opts.parentSessionId, patch)
        }

        for (const update of batch.updates) {
          await opts.publish(childSessionId, update)
        }

        hasMore = batch.hasMore
      }
    }

    if (!(tailer?.emittedTranscript ?? false)) {
      if (snapshot.messages && snapshot.messages.length > 0) {
        const toolState: ToolTrackingState = {
          emittedToolCalls: new Set<string>(),
          bashToolCalls: new Set<string>()
        }
        for (const message of snapshot.messages) {
          for (const update of translatePiMessageToUpdates(message, cwd ?? opts.parentCwd, toolState)) {
            await opts.publish(childSessionId, update)
          }
        }
      } else if (final) {
        if (snapshot.task) {
          await opts.publish(childSessionId, {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: snapshot.task } satisfies ContentBlock
          })
        }
        const output = snapshot.finalOutput ?? snapshot.error
        if (output) {
          await opts.publish(childSessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: output } satisfies ContentBlock
          })
        }
      }
    }

    resumableChildren.push({
      childSessionId,
      key: snapshot.key,
      index: snapshot.index,
      title,
      description: labels.description,
      cwd: reportedCwd,
      sessionFile: snapshot.sessionFile,
      status: snapshot.status,
      tailer
    })
  }

  if (isActiveAsync && run.asyncDir) {
    return {
      toolCallId: opts.toolCallId,
      asyncDir: run.asyncDir,
      children: resumableChildren
    }
  }

  return null
}
