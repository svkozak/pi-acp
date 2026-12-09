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
