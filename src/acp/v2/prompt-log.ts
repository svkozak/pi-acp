import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getPiAcpDir } from '../paths.js'

/** One prompt that pi saved: `piMessage` is the key of pi's user message (see piMessageKey). */
export type LoggedPrompt = { messageId: string; piMessage: string; idempotencyKey?: string }

/**
 * The message IDs given to a session's prompts. ACP v2 names a prompt's message before pi has saved
 * it, and the replayed message must carry that name, also after a restart. pi has no field for it.
 */
export class PromptLog {
  private readonly path: string
  private readonly prompts: LoggedPrompt[]

  constructor(sessionId: string) {
    this.path = promptLogPath(sessionId)
    this.prompts = readPrompts(this.path)
  }

  add(prompt: LoggedPrompt): void {
    this.prompts.push(prompt)
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      // The line break comes first, so a line that a crash cut short doesn't spoil this one.
      appendFileSync(this.path, `\n${JSON.stringify(prompt)}`)
    } catch {
      // The IDs still hold for as long as this process runs.
    }
  }

  messageIdOf(piMessage: string): string | undefined {
    return this.prompts.find(prompt => prompt.piMessage === piMessage)?.messageId
  }

  withIdempotencyKey(key: string): string | undefined {
    return this.prompts.find(prompt => prompt.idempotencyKey === key)?.messageId
  }
}

export function deletePromptLog(sessionId: string): void {
  try {
    rmSync(promptLogPath(sessionId), { force: true })
  } catch {
    // best-effort cleanup
  }
}

function promptLogPath(sessionId: string): string {
  return join(getPiAcpDir(), 'prompts', `${encodeURIComponent(sessionId)}.jsonl`)
}

function readPrompts(path: string): LoggedPrompt[] {
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return []
  }
  const prompts: LoggedPrompt[] = []
  for (const line of text.split('\n')) {
    try {
      const prompt = JSON.parse(line) as LoggedPrompt | null
      if (prompt?.messageId && prompt.piMessage) prompts.push(prompt)
    } catch {
      // An empty line, or one that a crash cut short.
    }
  }
  return prompts
}
