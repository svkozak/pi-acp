import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  client as createClientApp,
  methods,
  ndJsonStream,
  type RequestPermissionResponse,
  type SessionUpdate
} from '@agentclientprotocol/sdk/experimental/v2'
import { servePiAcp } from '../../src/acp/serve.js'
import { PromptLog } from '../../src/acp/v2/prompt-log.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakePiRpcProcess } from '../helpers/fakes.js'

const { session } = methods.agent
const tick = (ms = 1) => new Promise(resolve => setTimeout(resolve, ms))
const text = (value: string) => [{ type: 'text' as const, text: value }]

/** A pi that the test plays, with a session file and saved messages that outlive the process. */
class ScriptedPi extends FakePiRpcProcess {
  disposed = false
  disposition: 'started' | 'handled' = 'started'
  private exitHandlers: Array<(error: Error) => void> = []

  constructor(
    readonly sessionId: string,
    readonly sessionFile: string,
    readonly saved: Array<Record<string, unknown>>
  ) {
    super()
  }
  onExit(handler: (error: Error) => void) {
    this.exitHandlers.push(handler)
    return () => {}
  }
  private exited = false
  exit() {
    this.exited = true
    for (const handler of this.exitHandlers) handler(new Error('pi process exited'))
  }
  dispose() {
    this.disposed = true
  }
  /** What an extension does once pi has loaded it, before pi answers a request. */
  onLoaded?: (pi: ScriptedPi) => void
  override async getState() {
    if (this.exited) throw new Error('pi process exited')
    this.onLoaded?.(this)
    this.onLoaded = undefined
    return { sessionId: this.sessionId, sessionFile: this.sessionFile, thinkingLevel: 'medium' }
  }
  override async getMessages() {
    return { messages: this.saved }
  }
  async getCommands() {
    return { commands: [] }
  }
  async setSessionName() {}
  async setThinkingLevel() {}
  finishCompaction = () => {}
  compact() {
    return new Promise(resolve => (this.finishCompaction = () => resolve({})))
  }
  onPrompt?: () => void
  override async prompt(message: string): Promise<never> {
    await super.prompt(message)
    this.onPrompt?.()
    return this.disposition as never
  }

  /** Starts a run with the user message that caused it. */
  start(message: string, timestamp: number) {
    const user = { role: 'user', content: message, timestamp }
    this.emit({ type: 'agent_start' })
    this.emit({ type: 'message_start', message: user })
    this.saved.push(user)
  }
  /** Streams part of an answer. */
  stream(timestamp: number, ...deltas: string[]) {
    this.emit({ type: 'message_start', message: { role: 'assistant', timestamp } })
    for (const delta of deltas) this.delta(delta)
  }
  delta(delta: string) {
    this.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } })
  }
  save(timestamp: number, answer: string) {
    const message = { role: 'assistant', content: text(answer), timestamp, stopReason: 'stop' }
    this.emit({ type: 'message_end', message })
    this.saved.push(message)
  }
  settle() {
    this.emit({ type: 'agent_settled' })
  }
}

type Received = SessionUpdate & Record<string, unknown>

let sessionCount = 0

/** Connects a v2 client. Given an earlier connection, it opens the same session in a new process. */
async function setup(t: TestContext, earlier?: { root: string; saved: ScriptedPi['saved']; sessionId: string }) {
  const root = earlier?.root ?? mkdtempSync(join(tmpdir(), 'pi-acp-v2-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  })

  const saved = earlier?.saved ?? []
  const sessionId = earlier?.sessionId ?? `s${++sessionCount}`
  const pis: ScriptedPi[] = []
  const onLoaded: { run?: ScriptedPi['onLoaded'] } = {}
  const spawning: { until?: Promise<void> } = {}
  t.mock.method(PiRpcProcess, 'spawn', async () => {
    await spawning.until
    const file = join(root, `${sessionId}.jsonl`)
    writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: root })}\n`)
    const pi = new ScriptedPi(sessionId, file, saved)
    pis.push(pi)
    pi.onLoaded = onLoaded.run
    return pi
  })

  const pipe = () => new TransformStream<Uint8Array, Uint8Array>()
  const toAgent = pipe()
  const toClient = pipe()
  const served = servePiAcp(ndJsonStream(toClient.writable, toAgent.readable))
  t.after(() => served.dispose())

  const updates: Received[] = []
  const waiting = new Set<() => void>()
  const permission: { params?: unknown; signal?: AbortSignal; answer: Promise<RequestPermissionResponse> } = {
    answer: Promise.resolve({ outcome: { outcome: 'selected', optionId: 'yes' } })
  }
  const { agent } = createClientApp()
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update as Received)
      for (const check of waiting) check()
    })
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) => {
      Object.assign(permission, { params, signal })
      return permission.answer
    })
    .connect(ndJsonStream(toAgent.writable, toClient.readable))

  /** Resolves once an update matches, counting those that have already arrived since `clear()`. */
  const until = (matches: (update: Received) => boolean) =>
    new Promise<void>(resolve => {
      const check = () => {
        if (!updates.some(matches)) return
        waiting.delete(check)
        resolve()
      }
      waiting.add(check)
      check()
    })
  const state = (name: string) => until(update => update.sessionUpdate === 'state_update' && update.state === name)
  const clear = () => void updates.splice(0)

  const initialized = await agent.request(methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: 'test', version: '1' }
  })
  const open = async () => {
    await agent.request(session.new, { cwd: root })
    // The updates that follow session/new are not part of what the tests look at.
    await tick(5)
    clear()
    return pis[0]
  }
  const prompt = (value: string, idempotencyKey?: string) =>
    agent.request(session.prompt, { sessionId, prompt: text(value), idempotencyKey })
  const cancel = () => agent.notify(session.cancel, { sessionId })
  const resume = (replay = true) =>
    agent.request(session.resume, { sessionId, cwd: root, ...(replay ? { replayFrom: { type: 'start' } } : {}) })

  return {
    agent,
    initialized,
    open,
    prompt,
    cancel,
    resume,
    until,
    state,
    clear,
    updates,
    permission,
    pis,
    onLoaded,
    spawning,
    root,
    saved,
    sessionId
  }
}

/** What the updates say, without titles and usage. */
function conversation(updates: Received[]) {
  return updates.flatMap(update => {
    const { sessionUpdate: kind } = update
    if (kind === 'state_update') return [[update.state, ...(update.stopReason ? [update.stopReason] : [])].join(' ')]
    if (kind === 'replay_complete') return [kind]
    const [content] = [update.content].flat() as Array<{ text?: string } | undefined>
    return content?.text === undefined ? [] : [`${kind} ${content.text}`]
  })
}

test('ACP v2: reports a prompt as a message and its turn as session states', { timeout: 5000 }, async t => {
  const { initialized, open, prompt, state, updates } = await setup(t)
  assert.equal(initialized.protocolVersion, 2)
  assert.deepEqual(initialized.capabilities, { session: { prompt: { image: {} }, delete: {} } })
  const pi = await open()

  const { messageId } = await prompt('hi')
  pi.start('hi', 1000)
  pi.stream(1001, 'hel', 'lo')
  pi.save(1001, 'hello')
  pi.settle()
  await state('idle')

  assert.deepEqual(conversation(updates), [
    'running',
    'user_message hi',
    'agent_message hel',
    'agent_message_chunk lo',
    'idle end_turn'
  ])
  const ids = updates.filter(update => update.messageId).map(update => update.messageId)
  assert.equal(ids[0], messageId)
  assert.equal(ids[1], ids[2])
})

test('ACP v2: reports a run that pi starts on its own', { timeout: 5000 }, async t => {
  const { open, prompt, until, state, updates } = await setup(t)
  const pi = await open()

  // For example an extension that sends a user message once a background job is done.
  pi.start('job done', 1000)
  pi.stream(1001, 'noted')
  await state('running')
  const queued = prompt('next')
  await tick(10)
  assert.equal(pi.prompts.length, 0, 'a prompt waits for the run')
  pi.settle()
  await queued
  await until(update => update.sessionUpdate === 'user_message')
  assert.deepEqual(conversation(updates), [
    'running',
    'agent_message noted',
    'idle end_turn',
    'running',
    'user_message next'
  ])
})

test('ACP v2: a cancel covers the running prompt and those waiting for it', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, state, updates } = await setup(t)
  const pi = await open()
  await prompt('one')
  pi.start('one', 1000)
  const waiting = prompt('two')
  await tick(10)

  await agent.notify(session.cancel, { sessionId })
  await assert.rejects(waiting, { code: -32800 })
  assert.equal(pi.abortCount, 1)
  pi.settle()
  await state('idle')
  assert.deepEqual(conversation(updates), ['running', 'user_message one', 'idle cancelled'])
})

test('ACP v2: a cancel is reported before a built-in command that follows it ends', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, until, updates } = await setup(t)
  const pi = await open()
  await prompt('one')
  pi.start('one', 1000)
  await agent.notify(session.cancel, { sessionId })
  await prompt('/compact')
  pi.settle()
  await until(update => update.stopReason === 'cancelled')
  pi.finishCompaction()
  await until(update => update.stopReason === 'end_turn')
  assert.deepEqual(
    conversation(updates).filter(entry => /^(running|idle)/.test(entry)),
    ['running', 'idle cancelled', 'running', 'idle end_turn']
  )
})

test('ACP v2: a failed turn ends with its error', { timeout: 5000 }, async t => {
  const { open, prompt, state, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.emit({
    type: 'message_end',
    message: { role: 'assistant', content: [], timestamp: 1001, stopReason: 'error', errorMessage: 'overloaded' }
  })
  pi.settle()
  await state('idle')
  const { stopReason, error } = updates.at(-1) as Received
  assert.deepEqual(
    { stopReason, error },
    { stopReason: 'error', error: { code: -32603, message: 'Internal error: overloaded' } }
  )
})

test('ACP v2: a session goes on after pi crashes', { timeout: 5000 }, async t => {
  const { open, prompt, state, clear, updates, pis } = await setup(t)
  const pi = await open()
  await prompt('one')
  pi.exit()
  await state('idle')
  assert.equal(updates.at(-1)?.stopReason, 'error')

  clear()
  await prompt('two')
  assert.equal(pis.length, 2)
  pis[1].start('two', 2000)
  pis[1].settle()
  await state('idle')
  assert.deepEqual(conversation(updates), ['running', 'user_message two', 'idle end_turn'])
})

test('ACP v2: a dialog makes the session require action until it is answered', { timeout: 5000 }, async t => {
  const { sessionId, open, prompt, until, state, permission, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.emit({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Run it?', message: 'rm -rf build' })
  await state('requires_action')
  await until(update => update === updates.at(-1) && update.state === 'running')

  assert.deepEqual(permission.params, {
    sessionId,
    title: 'Run it?',
    description: 'rm -rf build',
    options: [
      { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
      { optionId: 'no', name: 'No', kind: 'reject_once' }
    ]
  })
  assert.deepEqual(pi.extensionUiResponses, [{ id: 'd1', confirmed: true }])
})

test('ACP v2: a dialog that pi gives up on is withdrawn', { timeout: 5000 }, async t => {
  const { open, prompt, state, clear, permission, updates } = await setup(t)
  permission.answer = new Promise(() => {})
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.emit({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Run it?', timeout: 20 })
  await state('requires_action')
  while (!permission.signal?.aborted) await tick()

  // An extension can also give up without telling pi's clients.
  clear()
  pi.emit({ type: 'extension_ui_request', id: 'd2', method: 'confirm', title: 'And this?' })
  await state('requires_action')
  pi.stream(1001, 'going on')
  pi.settle()
  await state('idle')
  await prompt('next')
  await tick(5)
  assert.deepEqual(conversation(updates).slice(-5), [
    'running',
    'agent_message going on',
    'idle end_turn',
    'running',
    'user_message next'
  ])
})

test('ACP v2: a cancel withdraws an open dialog', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, state, permission, updates } = await setup(t)
  permission.answer = new Promise(() => {})
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.emit({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Run it?' })
  await state('requires_action')
  while (!permission.signal) await tick()

  await agent.notify(session.cancel, { sessionId })
  if (!permission.signal.aborted) {
    await new Promise(resolve => permission.signal?.addEventListener('abort', resolve))
  }
  // The client never answers, but the extension hears that the dialog is gone.
  while (pi.extensionUiResponses.length === 0) await tick()
  permission.signal = undefined
  pi.emit({ type: 'extension_ui_request', id: 'd2', method: 'confirm', title: 'And this?' })
  while (pi.extensionUiResponses.length === 1) await tick()
  assert.equal(permission.signal, undefined, 'cancelled work asks nothing more')
  pi.settle()
  await state('idle')
  assert.deepEqual(pi.extensionUiResponses, [
    { id: 'd1', cancelled: true },
    { id: 'd2', cancelled: true }
  ])
  assert.equal(updates.at(-1)?.stopReason, 'cancelled')
})

test('ACP v2: replays history under the IDs it was sent with, also after a restart', { timeout: 5000 }, async t => {
  const first = await setup(t)
  const pi = await first.open()
  const { messageId } = await first.prompt('hi', 'key-1')
  pi.start('hi', 1000)
  pi.stream(1001, 'hello')
  pi.save(1001, 'hello')
  pi.settle()
  await first.state('idle')
  const answerId = first.updates.find(update => update.sessionUpdate === 'agent_message')?.messageId
  // A message typed in pi's own terminal, and two that an extension sent at once.
  first.saved.push(
    { role: 'user', content: 'from pi', timestamp: 2000 },
    { role: 'custom', display: true, content: 'note one', timestamp: 2001 },
    { role: 'custom', display: true, content: 'note two', timestamp: 2001 }
  )

  const second = await setup(t, first)
  for (const { resume, updates, clear } of [first, second]) {
    clear()
    await resume()
    assert.deepEqual(conversation(updates), [
      'user_message hi',
      'agent_message hello',
      'user_message from pi',
      'agent_message note one',
      'agent_message note two',
      'replay_complete',
      'idle'
    ])
    const ids = updates.filter(update => update.messageId).map(update => update.messageId)
    assert.deepEqual(ids.slice(0, 2), [messageId, answerId])
    assert.equal(new Set(ids).size, 5)
    assert.ok(updates.some(update => update.sessionUpdate === 'session_info_update'))
  }

  second.clear()
  assert.deepEqual(await second.prompt('hi', 'key-1'), { messageId }, 'the key still names the first message')
  await second.resume(false)
  assert.deepEqual(conversation(second.updates), ['idle'])
})

test('ACP v2: a message that an extension command sends is not the prompt itself', { timeout: 5000 }, async t => {
  const { open, prompt, resume, state, clear, updates } = await setup(t)
  const pi = await open()
  pi.disposition = 'handled'
  pi.onPrompt = () => pi.start('do it', 1000)
  const { messageId } = await prompt('/ext')
  pi.settle()
  await state('idle')
  clear()
  await resume()
  assert.deepEqual(conversation(updates).slice(0, 2), ['user_message do it', 'replay_complete'])
  assert.notEqual(updates[0].messageId, messageId)
})

test('ACP v2: each text block of an answer is a message', { timeout: 5000 }, async t => {
  const { open, prompt, until, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.stream(1001)
  const event = (type: string, contentIndex: number, delta: string) =>
    pi.emit({ type: 'message_update', assistantMessageEvent: { type, contentIndex, delta } })
  event('thinking_delta', 0, 'hm')
  event('text_delta', 1, 'one')
  event('text_delta', 2, 'two')
  await until(update => conversation([update])[0] === 'agent_message two')
  const answers = updates.filter(update => update.sessionUpdate === 'agent_message')
  assert.deepEqual(conversation(answers), ['agent_message one', 'agent_message two'])
})

test('ACP v2: replays the images of a prompt', { timeout: 5000 }, async t => {
  const { open, resume, updates, saved } = await setup(t)
  await open()
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
  saved.push(
    { role: 'user', content: [...text('look'), image], timestamp: 1000 },
    { role: 'user', content: [image], timestamp: 2000 }
  )
  await resume()
  assert.deepEqual(
    updates.filter(update => update.sessionUpdate === 'user_message').map(update => update.content),
    [[...text('look'), image], [image]]
  )
})

test('ACP v2: holds live updates while it replays', { timeout: 5000 }, async t => {
  const { open, prompt, until, resume, updates, pis } = await setup(t)
  const pi = await open()
  await prompt('/compact')
  await until(update => update.sessionUpdate === 'user_message')
  pi.saved.push({ role: 'user', content: 'earlier', timestamp: 1000 })
  const getMessages = pi.getMessages.bind(pi)
  pi.getMessages = async () => {
    void prompt('next')
    await tick(10)
    pi.emit({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'live' })
    pi.finishCompaction()
    await tick(5)
    return getMessages()
  }
  await resume()
  await until(update => conversation([update])[0] === 'user_message next')
  const kinds = updates.map(update => update.sessionUpdate)
  const replayed = kinds.indexOf('replay_complete')
  assert.ok(kinds.indexOf('notice') > replayed)
  assert.ok(kinds.lastIndexOf('user_message') > replayed)
  assert.ok(kinds.lastIndexOf('agent_message') > replayed, 'the output of /compact waits too')
  assert.equal(pis.length, 1)
})

test('ACP v2: reports a run that an extension starts while pi loads', { timeout: 5000 }, async t => {
  const first = await setup(t)
  await first.open()
  const second = await setup(t, first)
  second.onLoaded.run = pi => pi.start('go on', 1000)
  await second.resume()
  assert.equal(conversation(second.updates).at(-1), 'running')
  second.pis[0].emit({
    type: 'message_end',
    message: { role: 'assistant', content: [], timestamp: 1001, stopReason: 'error', errorMessage: 'overloaded' }
  })
  second.pis[0].settle()
  await second.state('idle')
  assert.deepEqual(second.updates.at(-1)?.error, { code: -32603, message: 'Internal error: overloaded' })

  second.clear()
  second.pis[0].start('once more', 2000)
  await second.state('running')
  await second.cancel()
  while (second.pis[0].abortCount === 0) await tick()
  second.pis[0].settle()
  await second.state('idle')
  assert.deepEqual(conversation(second.updates), ['running', 'idle cancelled'])
})

test('ACP v2: a failed resume leaves an open session as it was', { timeout: 5000 }, async t => {
  const { open, prompt, resume, state, updates, pis } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.getMessages = async () => {
    throw new Error('busy')
  }
  await assert.rejects(resume())
  pi.stream(1001, 'still here')
  pi.settle()
  await state('idle')
  assert.equal(pis.length, 1)
  assert.deepEqual(conversation(updates), ['running', 'user_message hi', 'agent_message still here', 'idle end_turn'])
})

test('ACP v2: resuming a running session keeps it running and shows its turn so far', { timeout: 5000 }, async t => {
  const { open, prompt, resume, until, state, clear, updates, pis } = await setup(t)
  const pi = await open()
  const { messageId } = await prompt('hi')
  pi.start('hi', 1000)
  pi.stream(1001, 'one ', 'two ')
  await until(update => conversation([update])[0] === 'agent_message_chunk two ')

  clear()
  const resumed = resume()
  pi.delta('three')
  await resumed
  assert.equal(pis.length, 1)
  pi.settle()
  await state('idle')

  // Replays the text from pi's history first, and then as it was streamed, under the same ID.
  assert.deepEqual(
    conversation(updates).filter(entry => !entry.endsWith('three')),
    [
      'user_message hi',
      'user_message hi',
      'agent_message one ',
      'agent_message_chunk two ',
      'replay_complete',
      'running',
      'idle end_turn'
    ]
  )
  const users = updates.filter(update => update.sessionUpdate === 'user_message')
  assert.deepEqual(
    users.map(update => update.messageId),
    [messageId, messageId]
  )
})

test('ACP v2: shows a command in a terminal and closes it when it is cancelled', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, state, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  const call = (toolCallId: string) => ({ toolCallId, toolName: 'bash' })
  const output = (value: string) => ({ content: text(value) })
  pi.emit({ type: 'tool_execution_start', ...call('c1'), args: { command: 'ls' } })
  pi.emit({ type: 'tool_execution_update', ...call('c1'), partialResult: output('a\n') })
  pi.emit({ type: 'tool_execution_end', ...call('c1'), result: output('a\nb\n') })
  pi.emit({ type: 'tool_execution_start', ...call('c2'), args: { command: 'sleep 60' } })
  await agent.notify(session.cancel, { sessionId })
  while (pi.abortCount === 0) await tick()
  pi.settle()
  await state('idle')

  const of = (id: string) => updates.filter(update => update.terminalId === id)
  assert.equal(of('c1')[0].command, 'ls')
  assert.deepEqual(
    of('c1')
      .filter(update => update.sessionUpdate === 'terminal_output_chunk')
      .map(update => Buffer.from(update.data as string, 'base64').toString()),
    ['a\r\n', 'b\r\n']
  )
  assert.deepEqual(of('c1').at(-1)?.exitStatus, { exitCode: 0 })
  assert.deepEqual(of('c2').at(-1)?.exitStatus, {})
  const last = (id: string) => updates.filter(update => update.toolCallId === id).at(-1)?.status
  assert.deepEqual([last('c1'), last('c2')], ['completed', 'cancelled'])
})

test('ACP v2: replaces the output of a command once pi keeps only its end', { timeout: 5000 }, async t => {
  const { open, prompt, until, resume, clear, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  const call = { toolCallId: 'c1', toolName: 'bash' }
  pi.emit({ type: 'tool_execution_start', ...call, args: { command: 'seq 9' } })
  for (const output of ['1\n2\n', '1\n2\n3\n', '2\n3\n4\n', '3\n4\n5\n']) {
    pi.emit({ type: 'tool_execution_update', ...call, partialResult: { content: text(output) } })
  }
  const shown = () =>
    updates.reduce((screen, { output, data }) => {
      const decode = (value: unknown) => Buffer.from(String(value), 'base64').toString()
      if (output) return decode((output as { data: string }).data)
      return data === undefined ? screen : screen + decode(data)
    }, '')
  await until(() => shown() === '3\r\n4\r\n5\r\n')

  clear()
  await resume()
  assert.equal(shown(), '3\r\n4\r\n5\r\n')
  const outputs = updates.filter(update => update.data || (update.output as { data?: string } | undefined)?.data)
  assert.equal(outputs.length, 1, 'a replay leaves out output that was replaced')
})

test('ACP v2: a call that waits for the user stays in progress', { timeout: 5000 }, async t => {
  const { open, prompt, state, until, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a' } })
  pi.emit({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Read it?' })
  await state('requires_action')
  await until(update => update === updates.at(-1) && update.status === 'in_progress')
  const statuses = updates.filter(update => update.toolCallId === 'c1').map(update => update.status)
  assert.deepEqual(new Set(statuses), new Set(['in_progress']))
})

test('ACP v2: closing a session cancels its work first', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, updates } = await setup(t)
  const pi = await open()
  await prompt('one')
  pi.start('one', 1000)
  const waiting = assert.rejects(prompt('two'), { code: -32800 })
  await tick(10)

  assert.deepEqual(await agent.request(session.close, { sessionId }), {})
  await waiting
  assert.equal(pi.disposed, true)
  assert.deepEqual(conversation(updates), ['running', 'user_message one', 'idle cancelled'])
  await assert.rejects(prompt('three'), { code: -32002, data: { sessionId } })
})

test('ACP v2: closing a session while pi restarts leaves no pi behind', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, spawning, pis } = await setup(t)
  const pi = await open()
  pi.exit()
  let spawn = () => {}
  spawning.until = new Promise(resolve => (spawn = resolve))
  const waiting = assert.rejects(prompt('hi'), { code: -32800 })
  const closed = agent.request(session.close, { sessionId })
  await tick(10)
  spawn()
  await Promise.all([waiting, closed])
  assert.deepEqual(
    pis.map(({ disposed }) => disposed),
    [true, true]
  )
})

test('ACP v2: deleting a session forgets its prompts', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt } = await setup(t)
  const pi = await open()
  await prompt('hi', 'key')
  pi.start('hi', 1000)
  while (!new PromptLog(sessionId).withIdempotencyKey('key')) await tick()
  assert.deepEqual(await agent.request(session.delete, { sessionId }), {})
  assert.equal(new PromptLog(sessionId).withIdempotencyKey('key'), undefined)
  await assert.rejects(agent.request(session.resume, { sessionId, cwd: tmpdir() }), { code: -32002 })
})

test('ACP v2: runs built-in commands as turns and shows extension notifications as notices', async t => {
  const { open, prompt, cancel, state, clear, updates } = await setup(t)
  const pi = await open()
  await prompt('/session')
  await state('idle')
  assert.equal(pi.prompts.length, 0)
  const [running, user, answer, idle] = conversation(updates)
  assert.deepEqual([running, user, idle], ['running', 'user_message /session', 'idle end_turn'])
  assert.match(answer, /^agent_message Session/)

  clear()
  await prompt('/compact')
  await cancel()
  while (pi.abortCount === 0) await tick()
  pi.finishCompaction()
  await state('idle')
  assert.equal(conversation(updates).at(-1), 'idle cancelled')

  clear()
  pi.disposition = 'handled'
  pi.emit({
    type: 'extension_ui_request',
    id: 'n1',
    method: 'notify',
    message: 'Saved\nto disk',
    notifyType: 'warning'
  })
  await prompt('/ext')
  await state('idle')
  const { sessionUpdate, severity, title, description } = updates[0]
  assert.deepEqual([sessionUpdate, severity, title, description], ['notice', 'warning', 'Saved', 'to disk'])
})

test('ACP v2: a built-in command that fails during a run says so', { timeout: 5000 }, async t => {
  const { open, prompt, until, updates } = await setup(t)
  const pi = await open()
  await prompt('hi')
  pi.start('hi', 1000)
  pi.compact = async () => {
    throw new Error('Nothing to compact')
  }
  await prompt('/compact')
  await until(update => update.sessionUpdate === 'notice')
  const { severity, title } = updates.at(-1) as Received
  assert.equal(severity, 'error')
  assert.match(title as string, /Nothing to compact/)
})

test('ACP v2: sends a prompt once per idempotency key', { timeout: 5000 }, async t => {
  const { open, prompt, cancel, state } = await setup(t)
  const pi = await open()
  await prompt('one')
  const waiting = [prompt('two', 'key'), prompt('two', 'key')]
  await tick(10)
  await cancel()
  for (const request of waiting) await assert.rejects(request, { code: -32800 })
  pi.settle()
  await state('idle')

  const [first, second] = await Promise.all([prompt('two', 'key'), prompt('two', 'key')])
  assert.deepEqual(first, second)
  assert.deepEqual(
    pi.prompts.map(({ message }) => message),
    ['one', 'two']
  )
})

test('ACP v2: resuming a session in another directory ends its work there', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, prompt, state, updates, pis } = await setup(t)
  const pi = await open()
  await prompt('one')
  await agent.request(session.resume, { sessionId, cwd: tmpdir() })
  await state('idle')
  assert.equal(updates.find(update => update.state === 'idle')?.stopReason, 'cancelled')
  assert.equal(pi.disposed, true)
  assert.equal(pis.length, 2)
})

test('ACP v2: changes an option after pi has crashed', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, pis } = await setup(t)
  const pi = await open()
  pi.exit()
  await agent.request(session.setConfigOption, { sessionId, configId: 'thought_level', type: 'id', value: 'high' })
  assert.equal(pis.length, 2)
})

test('ACP v2: rejects what it does not support without inserting anything', { timeout: 5000 }, async t => {
  const { agent, sessionId, open, updates, root } = await setup(t)
  await open()
  const invalid = { code: -32602 }
  const audio = { type: 'audio' as const, data: '', mimeType: 'audio/wav' }
  await assert.rejects(agent.request(session.prompt, { sessionId, prompt: [audio] }), invalid)
  await assert.rejects(agent.request(session.prompt, { sessionId, prompt: [] }), invalid)
  await assert.rejects(agent.request(session.new, { cwd: 'relative' }), invalid)
  await assert.rejects(agent.request(session.list, { cursor: 'nope' }), invalid)
  await assert.rejects(agent.request(session.resume, { sessionId, cwd: root, replayFrom: { type: '_x' } }), invalid)
  await assert.rejects(agent.request(session.resume, { sessionId: 'none', cwd: root }), { code: -32002 })
  const set = (configId: string, value: string) =>
    agent.request(session.setConfigOption, { sessionId, configId, type: 'id', value })
  await assert.rejects(set('nope', 'high'), invalid)
  await assert.rejects(set('thought_level', 'nope'), invalid)
  assert.deepEqual(conversation(updates), [])
})

for (const [name, requested, options, selected] of [
  ['v1 to a client that asks for it', 1, {}, 1],
  ['only v1 when v2 is off', 2, { v2: false }, 1]
] as const) {
  test(`serves ${name}`, { timeout: 5000 }, async t => {
    const toAgent = new TransformStream<Uint8Array, Uint8Array>()
    const toClient = new TransformStream<Uint8Array, Uint8Array>()
    const served = servePiAcp(ndJsonStream(toClient.writable, toAgent.readable), options)
    t.after(() => served.dispose())
    const writer = toAgent.writable.getWriter()
    const params = { protocolVersion: requested, info: { name: 'test', version: '1' }, clientCapabilities: {} }
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params })
    void writer.write(new TextEncoder().encode(`${line}\n`))
    const { value } = await toClient.readable.getReader().read()
    const { result } = JSON.parse(new TextDecoder().decode(value)) as { result: Record<string, unknown> }
    assert.equal(result.protocolVersion, selected)
    assert.ok(result.agentCapabilities)
  })
}
