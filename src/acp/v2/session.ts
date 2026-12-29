import type * as v1 from '@agentclientprotocol/sdk/unstable'
import { methods, RequestError, type AgentContext } from '@agentclientprotocol/sdk/experimental/v2'
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { randomUUID } from 'node:crypto'
import type { DialogOptions, UpdateOrigin } from '../connection.js'
import { toPromptError } from '../prompt-error.js'
import type { PiAcpSession, TurnObserver, TurnOutcome } from '../session.js'
import type { PromptLog } from './prompt-log.js'
import { isMessageChunk, toV2Notice, toV2Updates, type V1MessageChunk, type V2ToolCallUpdate } from './updates.js'

/** Updates that show part of the conversation, rather than the session's settings or usage. */
const CONVERSATION_UPDATES = new Set<string>([
  'user_message',
  'agent_message',
  'agent_message_chunk',
  'agent_thought',
  'agent_thought_chunk',
  'tool_call_update',
  'terminal_update',
  'terminal_output_chunk'
])

type SubmittedPrompt = {
  messageId: string
  content: v2.ContentBlock[]
  idempotencyKey?: string
  /** The prompt is in the conversation: pi runs it now. */
  inserted: () => void
}

/** Something that keeps the session from being idle: a prompt, or a run pi started on its own. */
type Work = { cancelled: boolean }

type State = 'running' | 'requires_action' | 'idle'

/** What ACP v2 needs to know about a session beyond what v1 does. */
export class V2Session {
  /** Bumped by every cancel, so one that arrives before a prompt has started covers it too. */
  cancelCount = 0
  /** Prompts sent with an idempotency key on this connection. */
  readonly keyedPrompts = new Map<string, Promise<v2.PromptResponse>>()

  private readonly work = new Set<Work>()
  private untrackedRun: Work | null = null
  private readonly dialogs = new Set<AbortController>()
  /** The dialogs that the work in progress waits for. */
  private readonly blockingDialogs = new Set<AbortController>()
  private reportedState: State = 'idle'
  private sentState: State = 'idle'

  // The conversation since the session was last idle. A replay repeats it, because pi's history
  // lacks what is still in progress.
  private current: v2.SessionUpdate[] = []
  private readonly currentMessages = new Set<string>()
  private readonly startedToolCalls = new Set<string>()
  private readonly openTerminals = new Set<string>()
  private isCurrentCancelled = false
  private readonly replayedMessages = new Map<string, number>()
  private replay = Promise.resolve()
  private endReplay = () => {}

  constructor(
    private readonly client: AgentContext,
    /** Replaced when a crashed pi is restarted. */
    public pi: PiAcpSession,
    readonly prompts: PromptLog
  ) {}

  async update(update: v1.SessionUpdate, origin: UpdateOrigin = {}): Promise<void> {
    // Built-in commands send their updates directly, not through the queue that a replay holds.
    if (!origin.replayed) await this.replay
    if (!isMessageChunk(update)) {
      for (const next of toV2Updates(update, this.pi.cwd, origin)) {
        await (origin.replayed ? this.send(next) : this.sendLive(next))
      }
      return
    }
    if (isBlank(update) && !origin.messageKey) return
    const notice = toV2Notice(update)
    if (notice) return this.send(notice)
    const message = this.toMessage(update, origin)
    // pi has saved an extension's message by the time it is shown, so a replay already has it.
    await (origin.replayed || origin.customMessage ? this.send(message) : this.sendLive(message))
  }

  /** Holds live updates while `run` replays the history. */
  async whileReplaying<Result>(run: () => Promise<Result>): Promise<Result> {
    await this.pi.hold()
    this.replayedMessages.clear()
    this.replay = new Promise(resolve => (this.endReplay = resolve))
    try {
      return await run()
    } finally {
      this.endReplay()
      this.pi.announce()
    }
  }

  /** Repeats the work in progress after the history, and marks where live updates begin. */
  async completeReplay(): Promise<void> {
    for (const update of [...this.current]) await this.send(update)
    await this.send({ sessionUpdate: 'replay_complete' })
  }

  /** Follows a prompt from the moment pi runs it. */
  promptObserver(prompt: SubmittedPrompt): TurnObserver {
    const work: Work = { cancelled: false }
    const { messageId, content, idempotencyKey } = prompt
    return {
      started: () => {
        this.begin(work)
        this.pi.deliver(() => this.sendLive({ sessionUpdate: 'user_message', messageId, content }))
        prompt.inserted()
      },
      saved: piMessage => this.prompts.add({ messageId, piMessage, idempotencyKey }),
      ended: outcome => this.end(work, outcome)
    }
  }

  /** Follows a run that pi started on its own: it began or, with an outcome, ended. */
  untrackedRunChanged(outcome?: TurnOutcome): void {
    if (!outcome) {
      this.untrackedRun = { cancelled: false }
      this.begin(this.untrackedRun)
    } else if (this.untrackedRun) {
      this.end(this.untrackedRun, outcome)
      this.untrackedRun = null
    }
  }

  /** Marks everything in progress as cancelled and withdraws the questions it asked the user. */
  cancel(): void {
    this.cancelCount++
    if (this.work.size > 0) this.isCurrentCancelled = true
    for (const work of this.work) work.cancelled = true
    for (const dialog of this.dialogs) dialog.abort()
  }

  /** Cancels all work and reports its end, before the session is closed. */
  async finish(): Promise<void> {
    this.cancel()
    await this.pi.finish()
    for (const work of this.work) this.end(work, { stopReason: 'cancelled' })
    await this.pi.flushEmits()
  }

  /** Asks the user something. The session requires action until they answer or pi goes on without them. */
  async ask<Response>(
    request: (options: v2.SendRequestOptions) => Promise<Response>,
    { timeout }: DialogOptions = {}
  ): Promise<Response> {
    if (this.isCancelling) throw RequestError.requestCancelled()
    const dialog = new AbortController()
    const timer = timeout === undefined ? undefined : setTimeout(() => dialog.abort(), timeout)
    this.dialogs.add(dialog)
    this.blockingDialogs.add(dialog)
    if (this.work.size > 0) this.reportState()
    await this.pi.flushEmits()
    try {
      return await request({ cancellationSignal: dialog.signal, stopWaitingOnCancel: true })
    } finally {
      clearTimeout(timer)
      this.dialogs.delete(dialog)
      this.blockingDialogs.delete(dialog)
      this.reportChange()
    }
  }

  /** Sends the session's current title and state, for a client that has just resumed it. */
  synchronize(): void {
    this.pi.deliver(() => this.send({ sessionUpdate: 'session_info_update', title: this.pi.title }))
    this.reportState()
  }

  private begin(work: Work): void {
    this.work.add(work)
    this.reportChange()
  }

  private end(work: Work, outcome: TurnOutcome): void {
    if (!this.work.delete(work)) return
    const error = 'error' in outcome ? toErrorObject(outcome.error) : undefined
    // A cancel is reported even if a new prompt has already begun, which then is running again.
    if (this.work.size === 0 || (work.cancelled && !this.isCancelling)) {
      if (work.cancelled) this.reportIdle({ stopReason: 'cancelled' })
      else if (error) this.reportIdle({ stopReason: 'error', error })
      else this.reportIdle(outcome as { stopReason: string })
    } else if (error && !work.cancelled) {
      this.pi.deliver(() => this.send({ sessionUpdate: 'notice', severity: 'error', title: error.message }))
    }
    this.reportChange()
  }

  private get isCancelling(): boolean {
    return [...this.work].some(work => work.cancelled)
  }

  private get state(): State {
    if (this.work.size === 0) return 'idle'
    return this.blockingDialogs.size > 0 ? 'requires_action' : 'running'
  }

  private reportChange(): void {
    if (this.state !== this.reportedState) this.reportState()
  }

  private reportState(): void {
    const { state } = this
    this.reportedState = state
    this.pi.deliver(() => this.send({ sessionUpdate: 'state_update', state } as v2.SessionUpdate))
  }

  private reportIdle(end: { stopReason: string; error?: v2.Error }): void {
    this.reportedState = 'idle'
    // A dialog that is still open, e.g. one that an extension gave up on, doesn't hold up the next prompt.
    this.blockingDialogs.clear()
    this.pi.deliver(() => {
      this.forgetCurrent()
      return this.send({ sessionUpdate: 'state_update', state: 'idle', ...end } as v2.SessionUpdate)
    })
  }

  private forgetCurrent(): void {
    this.current = []
    this.currentMessages.clear()
    this.startedToolCalls.clear()
    this.openTerminals.clear()
    this.isCurrentCancelled = false
  }

  private toMessage({ sessionUpdate, content }: V1MessageChunk, origin: UpdateOrigin): v2.SessionUpdate {
    const kind = sessionUpdate.slice(0, -'_chunk'.length) as 'user_message' | 'agent_message' | 'agent_thought'
    const { messageKey, replayed, images = [] } = origin
    const messageId = messageKey ? this.messageId(kind, messageKey, replayed) : randomUUID()
    if (!messageKey || replayed) {
      // pi-acp sets off text of its own as a paragraph for v1 clients, which join adjacent chunks.
      const text = content.type === 'text' ? { ...content, text: content.text.replace(/^\n+|\n+$/g, '') } : content
      return {
        sessionUpdate: kind,
        messageId,
        content: isBlank({ content }) ? images : [text, ...images]
      } as v2.SessionUpdate
    }
    // The first piece replaces the message, so a replay followed by live text doesn't show it twice.
    const isNew = !this.currentMessages.has(messageId)
    this.currentMessages.add(messageId)
    return (
      isNew ? { sessionUpdate: kind, messageId, content: [content] } : { sessionUpdate, messageId, content }
    ) as v2.SessionUpdate
  }

  private messageId(kind: string, messageKey: string, replayed?: boolean): string {
    const messageId = (kind === 'user_message' && this.prompts.messageIdOf(messageKey)) || `${kind}-${messageKey}`
    if (!replayed) return messageId
    // Messages that an extension sent within one millisecond share a key.
    const count = (this.replayedMessages.get(messageId) ?? 0) + 1
    this.replayedMessages.set(messageId, count)
    return count === 1 ? messageId : `${messageId}-${count}`
  }

  /** Sends a live update and keeps it for a replay if it is part of the conversation. */
  private async sendLive(update: v2.SessionUpdate): Promise<void> {
    if (!CONVERSATION_UPDATES.has(update.sessionUpdate)) return this.send(update)
    if (update.sessionUpdate === 'tool_call_update') return this.sendToolCall(update as V2ToolCallUpdate)
    if (update.sessionUpdate === 'terminal_update') this.noteTerminal(update as v2.TerminalUpdate)
    this.current.push(update)
    await this.sendProgress(update)
  }

  private noteTerminal({ terminalId, cwd, output, exitStatus }: v2.TerminalUpdate): void {
    if (cwd) this.openTerminals.add(terminalId)
    if (exitStatus) this.openTerminals.delete(terminalId)
    if (cwd || !output) return
    // New output replaces what the terminal showed, so a replay needs no earlier output.
    this.current = this.current.filter(earlier => {
      const { sessionUpdate, ...rest } = earlier as v2.TerminalUpdate & { sessionUpdate: string }
      const isOutput = sessionUpdate === 'terminal_output_chunk' || (rest.output && !rest.cwd)
      return rest.terminalId !== terminalId || !isOutput
    })
  }

  private async sendToolCall({ status, ...update }: V2ToolCallUpdate): Promise<void> {
    const { toolCallId } = update
    if (status === 'in_progress') this.startedToolCalls.add(toolCallId)
    // A started call that waits for the user doesn't go back to `pending`; the session requires action.
    if (status === 'pending' && this.startedToolCalls.has(toolCallId)) status = undefined
    if (status === 'completed' || status === 'failed') {
      // pi reports a tool that it aborted as failed, and a command it never ran has no exit code.
      if (status === 'failed' && this.isCurrentCancelled) status = 'cancelled'
      if (this.openTerminals.has(toolCallId)) {
        await this.sendLive({ sessionUpdate: 'terminal_update', terminalId: toolCallId, exitStatus: {} })
      }
    }

    // Each update holds all of a tool's output so far, so keep a single one per call.
    const next = withoutUndefined({ ...update, status }) as V2ToolCallUpdate
    if (Object.keys(next).every(key => key === 'sessionUpdate' || key === 'toolCallId')) return
    const kept = this.current.find(
      (earlier): earlier is V2ToolCallUpdate =>
        earlier.sessionUpdate === 'tool_call_update' && earlier.toolCallId === toolCallId
    )
    if (kept) Object.assign(kept, next)
    else this.current.push({ ...next })
    await this.sendProgress(next)
  }

  private async sendProgress(update: v2.SessionUpdate): Promise<void> {
    // pi goes on, so it isn't waiting for the user any more, e.g. because an extension gave up on a dialog.
    if (this.sentState === 'requires_action') await this.send({ sessionUpdate: 'state_update', state: 'running' })
    await this.send(update)
  }

  private send(update: v2.SessionUpdate): Promise<void> {
    if (update.sessionUpdate === 'state_update') this.sentState = update.state as State
    return this.client.notify(methods.client.session.update, { sessionId: this.pi.sessionId, update })
  }
}

/** Without the error's data, which lists auth methods in their v1 form. */
function toErrorObject(error: unknown): v2.Error {
  const { code, message } = toPromptError(error)
  return { code, message }
}

function isBlank({ content }: Pick<V1MessageChunk, 'content'>): boolean {
  return content.type === 'text' && !content.text.trim()
}

function withoutUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>
}
