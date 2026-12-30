import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

test('PiAcpSession: cancel clears queued prompts', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const first = session.prompt('one')
  const second = session.prompt('two')
  const third = session.prompt('three')

  // first started, second+third queued
  assert.equal(proc.prompts.length, 1)

  await session.cancel()

  assert.equal(proc.abortCount, 1)

  // queued prompts should resolve as cancelled
  assert.equal(await second, 'cancelled')
  assert.equal(await third, 'cancelled')

  // finish first prompt as cancelled after abort
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await first, 'cancelled')

  // queue should have been cleared, so no further prompt started
  assert.equal(proc.prompts.length, 1)
})

// pi ignores an abort while it still prepares a prompt, e.g. while an extension's input hook runs.
test('PiAcpSession: a cancel before pi starts the run aborts it once it starts', async () => {
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(new FakeAgentSideConnection())
  })

  const turn = session.prompt('one')
  await session.cancel()
  proc.emit({ type: 'agent_start' })
  assert.equal(proc.abortCount, 2)
  proc.emit({ type: 'agent_start' })
  assert.equal(proc.abortCount, 2, 'a run is aborted once')
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
})

// 1. The first turn settles, and pi-acp asks pi for stats before answering it.
// 2. A second prompt arrives and is queued behind the first.
// 3. Cancel starts and waits for pi's clear_queue.
// 4. The stats arrive, so the first turn finishes settling during that wait.
// 5. The queued prompt must have been dropped by the cancel, not started.
test('PiAcpSession: cancel during settlement does not start a queued prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  let releaseStats!: () => void
  proc.getSessionStats = () => new Promise(resolve => (releaseStats = () => resolve({})))
  let releaseClear!: () => void
  proc.clearQueue = () => new Promise<void>(resolve => (releaseClear = resolve))

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  const first = session.prompt('one')
  proc.emit({ type: 'agent_settled' })
  const second = session.prompt('two')

  const cancelling = session.cancel()
  releaseStats()
  assert.equal(await first, 'cancelled')
  releaseClear()
  await cancelling

  assert.deepEqual(
    proc.prompts.map(p => p.message),
    ['one']
  )
  assert.equal(await second, 'cancelled')
})
