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

// Not in the SDK's SessionUpdate union yet: https://agentclientprotocol.com/rfds/subagents#session-directed-messages
export type SubagentSessionMessageUpdate = {
  sessionUpdate: 'session_message'
  messageId: string
  senderSessionId?: string
  recipientSessionId?: string
  content: ContentBlock[]
}

export type ChildTranscriptUpdate = SessionUpdate | SubagentSessionMessageUpdate

export type MessageParticipants = { senderSessionId: string; recipientSessionId: string }

const READ_CHUNK_BYTES = 64 * 1024
const MAX_LINE_BYTES = 16 * 1024 * 1024

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function absolutePathString(value: unknown): string | undefined {
  const path = nonEmptyString(value)
  return path && isAbsolute(path) ? path : undefined
}

function textChunk(sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: unknown): SessionUpdate[] {
  return typeof text === 'string' && text ? [{ sessionUpdate, content: { type: 'text', text } }] : []
}

/** Translates the messages of one child pi session into ACP updates for that child's session. */
export class ChildTranscript {
  private readonly participants: MessageParticipants | undefined
  private readonly toolCalls = new Set<string>()
  private readonly bashToolCalls = new Set<string>()
  private messageCount = 0

  constructor(participants?: MessageParticipants) {
    this.participants = participants
  }

  translate(message: unknown, cwd: string, messageId?: string): ChildTranscriptUpdate[] {
    const record = asRecord(message)
    if (record?.role === 'user') return this.userMessage(record, messageId)
    if (record?.role === 'assistant') return this.assistantMessage(record, cwd)
    if (record?.role === 'toolResult') return this.toolResult(record, cwd)
    return []
  }

  // A child's "user" is the session that delegated to it, so its prompts are session messages:
  // a `user_message_chunk` would attribute them to the human.
  private userMessage(record: Record<string, unknown>, messageId?: string): ChildTranscriptUpdate[] {
    const text = normalizePiMessageText(record.content)
    if (!text) return []
    this.messageCount += 1
    return [
      {
        sessionUpdate: 'session_message',
        messageId: messageId ?? `msg-${this.messageCount}`,
        ...this.participants,
        content: [{ type: 'text', text }]
      }
    ]
  }

  private assistantMessage(record: Record<string, unknown>, cwd: string): ChildTranscriptUpdate[] {
    if (typeof record.content === 'string') return textChunk('agent_message_chunk', record.content)
    if (!Array.isArray(record.content)) return []

    return record.content.flatMap((rawBlock): ChildTranscriptUpdate[] => {
      const block = asRecord(rawBlock)
      if (block?.type === 'thinking') return textChunk('agent_thought_chunk', block.thinking ?? block.text)
      if (block?.type === 'text') return textChunk('agent_message_chunk', block.text)
      const toolCallId = block?.type === 'toolCall' ? nonEmptyString(block.id) : undefined
      return toolCallId ? [this.toolCall(toolCallId, cwd, nonEmptyString(block?.name), block?.arguments)] : []
    })
  }

  private toolCall(toolCallId: string, cwd: string, toolName = 'tool', args?: unknown): SessionUpdate {
    this.toolCalls.add(toolCallId)
    const locations = toToolCallLocations(args, cwd)

    if (isBashTool(toolName)) {
      this.bashToolCalls.add(toolCallId)
      return {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: bashCommand(args) ?? toolName,
        kind: 'execute',
        status: 'in_progress',
        locations,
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
      locations,
      rawInput: args
    }
  }

  private toolResult(record: Record<string, unknown>, cwd: string): ChildTranscriptUpdate[] {
    const toolCallId = nonEmptyString(record.toolCallId)
    if (!toolCallId) return []

    const isError = Boolean(record.isError)
    const status = isError ? 'failed' : 'completed'
    const updates = this.toolCalls.has(toolCallId)
      ? []
      : [this.toolCall(toolCallId, cwd, nonEmptyString(record.toolName))]

    if (this.bashToolCalls.has(toolCallId)) {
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
    return updates
  }
}

/** The transcript of a child that left no session file, from what the subagent tool reported about it. */
export function fallbackTranscript(
  child: { task?: string; messages?: unknown[]; finalOutput?: string; error?: string },
  cwd: string,
  participants?: MessageParticipants
): ChildTranscriptUpdate[] {
  const transcript = new ChildTranscript(participants)
  const updates = (child.messages ?? []).flatMap(message => transcript.translate(message, cwd))
  if (updates.length > 0) return updates

  return [
    ...transcript.translate({ role: 'user', content: child.task }, cwd),
    ...transcript.translate({ role: 'assistant', content: child.finalOutput ?? child.error }, cwd)
  ]
}

/** Follows a child's pi session file (JSONL) and translates the entries appended since the last read. */
export class ChildSessionTailer {
  readonly path: string
  /** From the session header; unset until the child has written it. */
  cwd: string | undefined
  /** The child's own name for its session, once it has one. */
  title: string | undefined
  hasMessages = false

  private readonly fallbackCwd: string
  private readonly maxLineBytes: number
  private readonly transcript: ChildTranscript
  private createdAt: string | undefined
  private offset = 0
  private line: Buffer[] = []
  private lineBytes = 0

  constructor(path: string, opts: { cwd: string; participants?: MessageParticipants; maxLineBytes?: number }) {
    this.path = path
    this.fallbackCwd = opts.cwd
    this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES
    this.transcript = new ChildTranscript(opts.participants)
  }

  /**
   * Reads to the current end of the file. A last line without a newline may still be being
   * written, so it waits for the next read unless `final` says the child has finished.
   */
  read(final = false): ChildTranscriptUpdate[] {
    const updates: ChildTranscriptUpdate[] = []
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return updates
    }

    try {
      if (fstatSync(fd).size < this.offset) {
        this.offset = 0
        this.line = []
        this.lineBytes = 0
      }

      const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
      for (;;) {
        const bytesRead = readSync(fd, chunk, 0, chunk.length, this.offset)
        if (bytesRead <= 0) break
        this.offset += bytesRead

        const data = chunk.subarray(0, bytesRead)
        let start = 0
        for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
          this.appendToLine(data.subarray(start, end))
          this.endLine(updates)
          start = end + 1
        }
        this.appendToLine(data.subarray(start))
      }
      if (final) this.endLine(updates)
    } catch {
      // Keep what was read; the next read continues from the same offset.
    } finally {
      closeSync(fd)
    }
    return updates
  }

  // Lines are split on the newline byte and decoded whole, so a multi-byte character is never
  // cut. A line over the limit is dropped rather than buffered without bound.
  private appendToLine(bytes: Buffer): void {
    this.lineBytes += bytes.length
    if (this.lineBytes > this.maxLineBytes) this.line = []
    else if (bytes.length > 0) this.line.push(Buffer.from(bytes))
  }

  private endLine(updates: ChildTranscriptUpdate[]): void {
    const text = this.lineBytes > this.maxLineBytes ? '' : Buffer.concat(this.line).toString('utf8')
    this.line = []
    this.lineBytes = 0
    if (!text.trim()) return

    let entry: Record<string, unknown> | null
    try {
      entry = asRecord(JSON.parse(text))
    } catch {
      return
    }

    if (entry?.type === 'session') {
      this.cwd = absolutePathString(entry.cwd) ?? this.cwd
      this.createdAt = nonEmptyString(entry.timestamp)
      return
    }
    // A forked child's file starts with a copy of its parent's history, which predates the file's
    // own header (both carry ISO timestamps). That history is the parent's, not the child's.
    if (this.createdAt && typeof entry?.timestamp === 'string' && entry.timestamp < this.createdAt) return

    if (entry?.type === 'session_info') {
      this.title = nonEmptyString(entry.name) ?? this.title
    } else if (entry?.type === 'message') {
      const cwd = this.cwd ?? this.fallbackCwd
      const translated = this.transcript.translate(entry.message, cwd, nonEmptyString(entry.id))
      this.hasMessages ||= translated.length > 0
      updates.push(...translated)
    }
  }
}
