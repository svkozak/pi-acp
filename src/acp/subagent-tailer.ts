import type { ContentBlock, SessionUpdate, ToolCallContent } from '@agentclientprotocol/sdk'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute } from 'node:path'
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

export type SubagentSessionMessageUpdate = {
  sessionUpdate: 'session_message'
  messageId: string
  senderSessionId?: string
  recipientSessionId?: string
  content: ContentBlock[]
}

export type ChildTranscriptUpdate = SessionUpdate | SubagentSessionMessageUpdate

export type ChildSessionTailResult = {
  updates: ChildTranscriptUpdate[]
  cwd?: string
  title?: string
}

export type ChildSessionTailBatchResult = ChildSessionTailResult & {
  hasMore: boolean
  fileSize: number
}

export type FallbackTranscriptInput = {
  task?: string
  messages?: unknown[]
  finalOutput?: string
  error?: string
}

export type MessageParticipantContext = {
  messageId?: string
  senderSessionId?: string
  recipientSessionId?: string
}

export type ToolTrackingState = {
  emittedToolCalls: Set<string>
  bashToolCalls: Set<string>
  messageSeq?: number
}

const DEFAULT_BATCH_BYTES = 4 * 1024 * 1024
const MAX_LINE_BYTES = 16 * 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
const EMPTY_BUFFER = Buffer.alloc(0)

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

function textChunk(sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: string): SessionUpdate {
  return {
    sessionUpdate,
    content: { type: 'text', text } satisfies ContentBlock
  }
}

function sessionMessage(
  text: string,
  messageId: string,
  ctx?: MessageParticipantContext
): SubagentSessionMessageUpdate {
  return {
    sessionUpdate: 'session_message',
    messageId,
    ...(ctx?.senderSessionId ? { senderSessionId: ctx.senderSessionId } : {}),
    ...(ctx?.recipientSessionId ? { recipientSessionId: ctx.recipientSessionId } : {}),
    content: [{ type: 'text', text }]
  }
}

function makeToolCallUpdate(
  toolCallId: string,
  toolName: string,
  rawInput: unknown,
  cwd: string,
  state: ToolTrackingState,
  includeRawInput: boolean
): SessionUpdate {
  state.emittedToolCalls.add(toolCallId)
  if (isBashTool(toolName) || state.bashToolCalls.has(toolCallId)) {
    state.bashToolCalls.add(toolCallId)
    return {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: bashCommand(rawInput) ?? toolName,
      kind: 'execute',
      status: 'in_progress',
      ...(includeRawInput ? { locations: toToolCallLocations(rawInput, cwd) } : {}),
      content: bashTerminalContent(toolCallId),
      _meta: bashTerminalInfoMeta(toolCallId, cwd)
    }
  }

  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: toolName,
    kind: toToolKind(toolName),
    status: 'in_progress',
    ...(includeRawInput ? { locations: toToolCallLocations(rawInput, cwd), rawInput } : {})
  }
}

export function translatePiMessageToUpdates(
  message: unknown,
  cwd: string,
  state: ToolTrackingState,
  ctx?: MessageParticipantContext
): ChildTranscriptUpdate[] {
  const record = asRecord(message)
  if (!record) return []

  const role = nonEmptyString(record.role)
  const updates: ChildTranscriptUpdate[] = []

  if (role === 'user') {
    const text = normalizePiMessageText(record.content)
    if (text) {
      state.messageSeq = (state.messageSeq ?? 0) + 1
      const messageId = nonEmptyString(ctx?.messageId) ?? nonEmptyString(record.id) ?? `msg-${state.messageSeq}`
      updates.push(sessionMessage(text, messageId, ctx))
    }
    return updates
  }

  if (role === 'assistant') {
    if (typeof record.content === 'string') {
      if (record.content) updates.push(textChunk('agent_message_chunk', record.content))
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
        if (thinking) updates.push(textChunk('agent_thought_chunk', thinking))
      } else if (blockType === 'text') {
        if (typeof block.text === 'string' && block.text) updates.push(textChunk('agent_message_chunk', block.text))
      } else if (blockType === 'toolCall') {
        const toolCallId = nonEmptyString(block.id)
        if (!toolCallId) continue
        const toolName = nonEmptyString(block.name) ?? 'tool'
        updates.push(makeToolCallUpdate(toolCallId, toolName, block.arguments, cwd, state, true))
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
    const bash = isBashTool(toolName) || state.bashToolCalls.has(toolCallId)

    if (!state.emittedToolCalls.has(toolCallId)) {
      updates.push(makeToolCallUpdate(toolCallId, toolName, record, cwd, state, false))
    }

    if (bash) {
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
    } else {
      const text = toolResultToText(record)
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        content: text
          ? ([{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[])
          : undefined,
        rawOutput: record
      })
    }
  }

  return updates
}

export function buildFallbackTranscriptUpdates(
  snapshot: FallbackTranscriptInput,
  cwd: string,
  opts?: Omit<MessageParticipantContext, 'messageId'>
): ChildTranscriptUpdate[] {
  const updates: ChildTranscriptUpdate[] = []
  if (snapshot.messages && snapshot.messages.length > 0) {
    const toolState: ToolTrackingState = {
      emittedToolCalls: new Set<string>(),
      bashToolCalls: new Set<string>()
    }
    for (const message of snapshot.messages) {
      updates.push(...translatePiMessageToUpdates(message, cwd, toolState, opts))
    }
    if (updates.length > 0) return updates
  }

  if (snapshot.task) {
    updates.push(sessionMessage(snapshot.task, 'task', opts))
  }
  const output = snapshot.finalOutput ?? snapshot.error
  if (output) updates.push(textChunk('agent_message_chunk', output))
  return updates
}

export class ChildSessionTailer {
  readonly path: string
  private readonly maxLineBytes: number
  private readonly senderSessionId?: string
  private readonly recipientSessionId?: string
  private byteOffset = 0
  private pendingChunks: Buffer[] = []
  private pendingBytes = 0
  private discardingOversizedLine = false
  private readonly toolState: ToolTrackingState = {
    emittedToolCalls: new Set<string>(),
    bashToolCalls: new Set<string>()
  }
  private sessionCwd: string | undefined
  sessionTitle: string | undefined
  emittedTranscript = false

  constructor(path: string, opts?: { maxLineBytes?: number; senderSessionId?: string; recipientSessionId?: string }) {
    this.path = path
    this.maxLineBytes = Math.max(1, opts?.maxLineBytes ?? MAX_LINE_BYTES)
    this.senderSessionId = opts?.senderSessionId
    this.recipientSessionId = opts?.recipientSessionId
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
    const entryType = nonEmptyString(entry?.type)
    if (!entry || !entryType) return

    if (entryType === 'session') {
      const cwd = absolutePathString(entry.cwd)
      if (cwd) {
        this.sessionCwd = cwd
        acc.cwd = cwd
      }
    } else if (entryType === 'session_info') {
      const name = nonEmptyString(entry.name)
      if (name) {
        this.sessionTitle = name
        acc.title = name
      }
    } else if (entryType === 'message') {
      const translated = translatePiMessageToUpdates(entry.message, this.sessionCwd ?? fallbackCwd, this.toolState, {
        messageId: nonEmptyString(entry.id),
        senderSessionId: this.senderSessionId,
        recipientSessionId: this.recipientSessionId
      })
      if (translated.length > 0) {
        this.emittedTranscript = true
        acc.updates.push(...translated)
      }
    }
  }

  private completeLine(segment: Buffer, fallbackCwd: string, acc: ChildSessionTailResult): void {
    if (this.discardingOversizedLine || this.pendingBytes + segment.length > this.maxLineBytes) {
      this.resetLineBuffer()
      return
    }

    let lineBuf: Buffer
    if (this.pendingChunks.length === 0) {
      lineBuf = segment
    } else {
      if (segment.length > 0) this.pendingChunks.push(segment)
      lineBuf = this.pendingChunks.length === 1 ? this.pendingChunks[0] : Buffer.concat(this.pendingChunks)
      this.pendingChunks = []
      this.pendingBytes = 0
    }

    if (lineBuf.length > 0) {
      this.parseLine(lineBuf.toString('utf8'), fallbackCwd, acc)
    }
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
        this.toolState.messageSeq = 0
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
      if (final && reachedTarget && (this.pendingBytes > 0 || this.discardingOversizedLine)) {
        this.completeLine(EMPTY_BUFFER, fallbackCwd, acc)
      }

      return { updates: acc.updates, cwd: acc.cwd, title: acc.title, hasMore: !reachedTarget, fileSize }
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
    if (!opts?.final) {
      const { updates, cwd, title } = this.readBatch(fallbackCwd, { final: false, maxBytes: opts?.maxBytes })
      return { updates, cwd, title }
    }

    const updates: ChildTranscriptUpdate[] = []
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
