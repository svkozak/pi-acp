export function normalizePiMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('')
}

export type AssistantReplayChunk = { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'; text: string }

/**
 * Text and thinking blocks of a saved assistant message, in order, as the chunks streaming sent.
 * Thinking matters most for aborted messages, which often hold nothing else.
 */
export function piAssistantReplayChunks(content: unknown): AssistantReplayChunk[] {
  if (!Array.isArray(content)) return []
  const chunks: AssistantReplayChunk[] = []
  for (const c of content as unknown[]) {
    if (!c || typeof c !== 'object') continue
    const block = c as { type?: unknown; text?: unknown; thinking?: unknown; redacted?: unknown }
    let chunk: AssistantReplayChunk | undefined
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      chunk = { sessionUpdate: 'agent_message_chunk', text: block.text }
    } else if (
      block.type === 'thinking' &&
      block.redacted !== true &&
      typeof block.thinking === 'string' &&
      block.thinking
    ) {
      chunk = { sessionUpdate: 'agent_thought_chunk', text: block.thinking }
    }
    if (!chunk) continue
    const last = chunks.at(-1)
    if (last?.sessionUpdate === chunk.sessionUpdate) last.text += chunk.text
    else chunks.push(chunk)
  }
  return chunks
}

/**
 * Text of a custom message an extension asked pi to display (`display: true`), or '' otherwise.
 * Clients join adjacent agent chunks, so it is set off as its own paragraph.
 */
export function displayedCustomMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const m = message as { role?: unknown; display?: unknown; content?: unknown }
  if (m.role !== 'custom' || m.display !== true) return ''
  const text = normalizePiMessageText(m.content).trim()
  return text ? `\n\n${text}\n\n` : ''
}

type CustomMessageFields = { role?: unknown; customType?: unknown; content?: unknown; timestamp?: unknown }

/**
 * Whether `saved`, from the session history, is the stored copy of the live custom message `live`.
 * pi timestamps the stored entry separately, a little after the live message, so the timestamps
 * only bound the match: an identical message saved earlier (e.g. a previous welcome) is not it.
 */
export function isSavedCustomMessage(saved: unknown, live: unknown): boolean {
  if (!saved || typeof saved !== 'object' || !live || typeof live !== 'object') return false
  const s = saved as CustomMessageFields
  const l = live as CustomMessageFields
  return (
    s.role === 'custom' &&
    l.role === 'custom' &&
    s.customType === l.customType &&
    typeof s.timestamp === 'number' &&
    typeof l.timestamp === 'number' &&
    s.timestamp >= l.timestamp &&
    normalizePiMessageText(s.content) === normalizePiMessageText(l.content)
  )
}

/**
 * ACP message ID for a pi message. pi keeps a message's timestamp from the moment it starts, so the
 * ID is the same while streaming and on every reload. Forks copy messages with their timestamps, so
 * the session is part of the ID.
 */
export function piMessageId(sessionId: string, message: unknown): string {
  const { role, timestamp } = (message ?? {}) as { role?: unknown; timestamp?: unknown }
  return typeof timestamp === 'number' ? `${sessionId}-${String(role)}-${timestamp}` : crypto.randomUUID()
}
