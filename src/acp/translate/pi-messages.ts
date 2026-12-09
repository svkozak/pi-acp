export function normalizePiMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('')
}

export function normalizePiAssistantText(content: unknown): string {
  // Assistant content is typically an array of blocks; only replay text blocks for MVP.
  if (!Array.isArray(content)) return ''
  return content
    .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('')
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
