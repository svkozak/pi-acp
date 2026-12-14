import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

class ExitingPiRpcProcess extends FakePiRpcProcess {
  private exitHandlers: Array<(error: Error) => void> = []
  onExit(handler: (error: Error) => void) {
    this.exitHandlers.push(handler)
    return () => {}
  }
  exit() {
    const error = new Error('pi process exited (code=1, signal=null):\nstderr line with /private/path and secret')
    for (const handler of this.exitHandlers) handler(error)
  }
}

function setup(compactionUpdates: boolean, proc = new FakePiRpcProcess()) {
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'compaction',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    compactionUpdates
  })
  return { session, proc, conn }
}

function compactions(conn: FakeAgentSideConnection) {
  return conn.updates.flatMap(({ update }) => (update.sessionUpdate === 'compaction_update' ? [update] : []))
}

function texts(conn: FakeAgentSideConnection) {
  return conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text] : []
  )
}

function finish(proc: FakePiRpcProcess) {
  proc.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } })
  proc.emit({ type: 'agent_settled' })
}

for (const [start, end, reason] of [
  ['compaction_start', 'compaction_end', 'threshold'],
  ['compaction_start', 'compaction_end', 'overflow'],
  ['auto_compaction_start', 'auto_compaction_end', undefined]
] as const) {
  test(`${start} ${reason ?? 'legacy'} becomes one compaction entry without its summary`, async () => {
    const { session, proc, conn } = setup(true)
    const prompt = session.prompt('one')
    proc.emit({ type: start, reason })
    proc.emit({ type: end, reason, result: { summary: 'Private summary', tokensBefore: 900 }, aborted: false })
    finish(proc)
    assert.equal(await prompt, 'end_turn')

    const [first, last, ...rest] = compactions(conn)
    assert.equal(rest.length, 0)
    assert.equal(typeof first?.compactionId, 'string')
    assert.deepEqual(first, {
      sessionUpdate: 'compaction_update',
      compactionId: first.compactionId,
      status: 'in_progress'
    })
    assert.deepEqual(last, {
      sessionUpdate: 'compaction_update',
      compactionId: first.compactionId,
      status: 'completed'
    })
    assert.deepEqual(texts(conn), [])
  })
}

test('each compaction gets its own id', async () => {
  const { proc, conn } = setup(true)
  for (let i = 0; i < 2; i++) {
    proc.emit({ type: 'compaction_start', reason: 'threshold' })
    proc.emit({ type: 'compaction_end', reason: 'threshold', result: { summary: 's' }, aborted: false })
  }
  await tick()
  const ids = compactions(conn).map(update => update.compactionId)
  assert.equal(ids.length, 4)
  assert.equal(ids[0], ids[1])
  assert.equal(ids[2], ids[3])
  assert.notEqual(ids[0], ids[2])
})

test('a failed compaction reports fixed text, not the raw provider error, and still fails the prompt', async () => {
  const { session, proc, conn } = setup(true)
  const raw = `Summary failed: 400 {"error":{"message":"secret-token in prompt"}}\n${'x'.repeat(10_000)}`
  const failed = assert.rejects(session.prompt('one'), /Summary failed/)
  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({
    type: 'compaction_end',
    reason: 'threshold',
    result: undefined,
    aborted: false,
    errorMessage: raw
  })
  proc.emit({ type: 'agent_settled' })
  await failed
  assert.deepEqual(
    compactions(conn).map(({ status, error }) => ({ status, error })),
    [
      { status: 'in_progress', error: undefined },
      { status: 'failed', error: 'Compaction failed.' }
    ]
  )
  assert.deepEqual(texts(conn), [])
})

test('an aborted compaction is cancelled and keeps the existing turn error', async () => {
  const { session, proc, conn } = setup(true)
  const failed = assert.rejects(session.prompt('one'), /Compaction was cancelled/)
  proc.emit({ type: 'compaction_start', reason: 'overflow' })
  proc.emit({ type: 'compaction_end', reason: 'overflow', result: undefined, aborted: true })
  proc.emit({ type: 'agent_settled' })
  await failed
  assert.deepEqual(
    compactions(conn).map(update => update.status),
    ['in_progress', 'cancelled']
  )
})

test('a compaction end without a start still opens the entry before closing it', async () => {
  const { session, proc, conn } = setup(true)
  const failed = assert.rejects(session.prompt('one'), /recovery failed/)
  proc.emit({
    type: 'compaction_end',
    reason: 'overflow',
    result: undefined,
    aborted: false,
    errorMessage: 'Context overflow recovery failed'
  })
  proc.emit({ type: 'agent_settled' })
  await failed
  const [opened, closed, ...rest] = compactions(conn)
  assert.equal(rest.length, 0)
  assert.equal(opened?.status, 'in_progress')
  assert.equal(closed?.status, 'failed')
  assert.equal(closed?.compactionId, opened?.compactionId)
})

test('a failed retry after overflow compaction leaves the completed entry as the only one', async () => {
  const { session, proc, conn } = setup(true)
  const failed = assert.rejects(session.prompt('one'), /recovery failed/)
  proc.emit({ type: 'compaction_start', reason: 'overflow' })
  proc.emit({ type: 'compaction_end', reason: 'overflow', result: { summary: 's' }, aborted: false, willRetry: true })
  proc.emit({
    type: 'compaction_end',
    reason: 'overflow',
    result: undefined,
    aborted: false,
    willRetry: false,
    errorMessage: 'Context overflow recovery failed after one compact-and-retry attempt.'
  })
  proc.emit({ type: 'agent_settled' })
  await failed
  const [opened, closed, ...rest] = compactions(conn)
  assert.equal(rest.length, 0)
  assert.equal(opened?.status, 'in_progress')
  assert.deepEqual(closed, {
    sessionUpdate: 'compaction_update',
    compactionId: opened?.compactionId,
    status: 'completed'
  })
})

test('a new compaction after an overflow retry still gets its own entry', async () => {
  const { session, proc, conn } = setup(true)
  const failed = assert.rejects(session.prompt('one'), /Compaction failed/)
  proc.emit({ type: 'compaction_start', reason: 'overflow' })
  proc.emit({ type: 'compaction_end', reason: 'overflow', result: { summary: 's' }, aborted: false, willRetry: true })
  proc.emit({ type: 'compaction_start', reason: 'overflow' })
  proc.emit({
    type: 'compaction_end',
    reason: 'overflow',
    result: undefined,
    aborted: false,
    willRetry: false,
    errorMessage: 'Compaction failed'
  })
  proc.emit({ type: 'agent_settled' })
  await failed
  const updates = compactions(conn)
  assert.deepEqual(
    updates.map(update => update.status),
    ['in_progress', 'completed', 'in_progress', 'failed']
  )
  assert.notEqual(updates[2]?.compactionId, updates[0]?.compactionId)
  assert.equal(updates[3]?.compactionId, updates[2]?.compactionId)
})

test('pi exiting during a compaction fails it once', async () => {
  const proc = new ExitingPiRpcProcess()
  const { session, conn } = setup(true, proc)
  const failed = assert.rejects(session.prompt('one'), (error: Error) => {
    assert.match(error.message, /pi process exited/)
    assert.doesNotMatch(error.message, /stderr line/)
    return true
  })
  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.exit()
  proc.emit({ type: 'compaction_end', reason: 'threshold', result: undefined, aborted: true })
  await failed
  await tick()
  assert.deepEqual(
    compactions(conn).map(({ status, error }) => ({ status, error })),
    [
      { status: 'in_progress', error: undefined },
      { status: 'failed', error: 'The pi process exited during compaction.' }
    ]
  )
})

test('closing the session during a compaction cancels it once and sends nothing else', async () => {
  const { session, proc, conn } = setup(true)
  const prompt = session.prompt('one')
  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'queued text' } })
  await session.dispose()
  await session.dispose()
  assert.equal(await prompt, 'cancelled')
  await tick()
  const delivered = conn.updates.map(({ update }) => update)
  const opened = delivered.findIndex(update => update.sessionUpdate === 'compaction_update')
  const [first, last, ...rest] = compactions(conn)
  assert.equal(rest.length, 0)
  assert.equal(first?.status, 'in_progress')
  assert.deepEqual(last, { sessionUpdate: 'compaction_update', compactionId: first?.compactionId, status: 'cancelled' })
  assert.deepEqual(
    delivered.slice(opened).map(update => update.sessionUpdate),
    ['compaction_update', 'compaction_update']
  )
})

for (const ending of ['completed', 'failed'] as const) {
  test(`closing the session keeps a ${ending} compaction that is still queued`, async () => {
    const { session, proc, conn } = setup(true)
    conn.sessionUpdateDelayMs = 20
    const prompt = session.prompt('one')
    proc.emit({ type: 'compaction_start', reason: 'threshold' })
    proc.emit({
      type: 'compaction_end',
      reason: 'threshold',
      aborted: false,
      ...(ending === 'completed' ? { result: { summary: 's' } } : { result: undefined, errorMessage: 'x' })
    })
    await session.dispose()
    await prompt.catch(() => {})
    const [first, last, ...rest] = compactions(conn)
    assert.equal(rest.length, 0)
    assert.equal(first?.status, 'in_progress')
    assert.equal(last?.compactionId, first?.compactionId)
    assert.equal(last?.status, ending)
  })
}

test('closing a session with no compaction does not wait for queued updates', async () => {
  const { session, proc, conn } = setup(true)
  conn.sessionUpdateDelayMs = 1000
  const prompt = session.prompt('one')
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'text' } })
  const started = Date.now()
  await session.dispose()
  assert.ok(Date.now() - started < 100)
  assert.equal(await prompt, 'cancelled')
})

test('manual compaction sends no compaction entry', async () => {
  const { session, proc, conn } = setup(true)
  const prompt = session.prompt('one')
  proc.emit({ type: 'compaction_start', reason: 'manual' })
  proc.emit({ type: 'compaction_end', reason: 'manual', result: { summary: 'Summary' }, aborted: false })
  finish(proc)
  assert.equal(await prompt, 'end_turn')
  assert.deepEqual(compactions(conn), [])
})

test('a client without the compaction capability keeps the plain text notices', async () => {
  const { session, proc, conn } = setup(false)
  const prompt = session.prompt('one')
  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({ type: 'compaction_end', reason: 'threshold', result: { summary: 'Summary' }, aborted: false })
  finish(proc)
  assert.equal(await prompt, 'end_turn')
  assert.deepEqual(compactions(conn), [])
  assert.deepEqual(texts(conn), [
    'Context nearing limit, running automatic compaction...',
    'Automatic compaction finished; context was summarized to continue the session.'
  ])
})
