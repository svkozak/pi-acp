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

/** Index `toolCall` blocks of an assistant message by id; toolResult messages carry no arguments. */
export function indexPiToolCalls(index: Map<string, unknown>, content: unknown): void {
  if (!Array.isArray(content)) return
  for (const block of content as PiToolCallBlock[]) {
    if (block?.type !== 'toolCall' || typeof block.id !== 'string' || !block.id) continue
    if (!index.has(block.id)) index.set(block.id, block.arguments)
  }
}

interface PiToolCallBlock {
  type?: unknown
  id?: unknown
  arguments?: unknown
}
