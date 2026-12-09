import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function setup() {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc,
    conn: asAgentConn(conn),
    autoTitle: false
  })
  proc.getState = async () => ({})
  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = { maybeGet: () => session, get: () => session }
  return { agent, session, proc, conn }
}

const steerParams = (extra: Record<string, unknown> = {}) => ({
  sessionId: 's1',
  prompt: [{ type: 'text', text: 'do this instead' }],
  ...extra
})

test('PiAcpAgent: advertises steering support on initialize', async () => {
  const { agent } = setup()
  const res: any = await agent.initialize({ protocolVersion: 1 } as any)
  assert.equal(res._meta?.steering?.supported, true)
})

test('PiAcpAgent: _session/steering injects into a running turn', async () => {
  const { agent, session, proc } = setup()
  const turn = session.prompt('first')
  proc.emit({ type: 'agent_start' })

  const res = await agent.extMethod!('_session/steering', steerParams())

  assert.deepEqual(res, { outcome: 'injected' })
  assert.deepEqual(proc.steers, [{ message: 'do this instead', images: [] }])

  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  await turn
})

test('PiAcpAgent: _session/steering reports failed when pi rejects the steer', async () => {
  const { agent, session, proc } = setup()
  const turn = session.prompt('first')
  proc.steerError = new Error('nope')

  const res = await agent.extMethod!('_session/steering', steerParams())

  assert.deepEqual(res, { outcome: 'failed' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  await turn
})

test('PiAcpAgent: _session/steering honors promptRequired when idle', async () => {
  const { agent, proc } = setup()

  const res = await agent.extMethod!(
    '_session/steering',
    steerParams({ _meta: { steering: { idleBehavior: 'promptRequired' } } })
  )

  assert.deepEqual(res, { outcome: 'promptRequired', reason: 'noRunningTurn' })
  assert.equal(proc.steers.length, 0)
  assert.equal(proc.prompts.length, 0)
})

test('PiAcpAgent: _session/steering starts a new turn when idle', async () => {
  const { agent, proc } = setup()

  const res = await agent.extMethod!('_session/steering', steerParams())

  assert.deepEqual(res, { outcome: 'startedNewTurn', detached: true })
  assert.equal(proc.steers.length, 0)
  assert.equal(proc.prompts[0]?.message, 'do this instead')
})

test('PiAcpAgent: _session/steering is not injected once pi has settled the turn', async () => {
  const { agent, session, proc } = setup()
  let releaseStats!: () => void
  proc.getSessionStats = () => new Promise(resolve => (releaseStats = () => resolve({})))
  const turn = session.prompt('first')
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'agent_settled' })

  const res = await agent.extMethod!(
    '_session/steering',
    steerParams({ _meta: { steering: { idleBehavior: 'promptRequired' } } })
  )

  assert.deepEqual(res, { outcome: 'promptRequired', reason: 'noRunningTurn' })
  assert.equal(proc.steers.length, 0)
  releaseStats()
  await turn
})

test('PiAcpAgent: _session/steering injects into a run pi started on its own, even after a cancel', async () => {
  const { agent, session, proc } = setup()
  const turn = session.prompt('first')
  await session.cancel()
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')

  proc.emit({ type: 'agent_start' })
  const res = await agent.extMethod!('_session/steering', steerParams())

  assert.deepEqual(res, { outcome: 'injected' })
  assert.deepEqual(proc.steers, [{ message: 'do this instead', images: [] }])
})

test('PiAcpAgent: _session/steering sends a command typed after spaces as a command', async () => {
  const { agent, session, proc } = setup()
  const turn = session.prompt('first')
  proc.emit({ type: 'agent_start' })

  await agent.extMethod!('_session/steering', steerParams({ prompt: [{ type: 'text', text: '  /skill:fix it' }] }))

  assert.equal(proc.steers[0]?.message, '/skill:fix it')
  proc.emit({ type: 'agent_settled' })
  await turn
})

test('PiAcpAgent: _session/steering runs built-in commands when idle', async () => {
  const { agent, proc } = setup()
  proc.getSessionStats = async () => ({ sessionId: 'pi-1' })

  const res = await agent.extMethod!('_session/steering', steerParams({ prompt: [{ type: 'text', text: '/session' }] }))
  await tick()

  assert.deepEqual(res, { outcome: 'startedNewTurn', detached: true })
  assert.equal(proc.prompts.length, 0)
})

test('PiAcpAgent: _session/steering shows an error from the turn it started', async () => {
  const { agent, proc, conn } = setup()
  proc.prompt = async () => {
    throw new Error('model unavailable')
  }

  await agent.extMethod!('_session/steering', steerParams())
  await tick()
  await tick()

  const texts = conn.updates.map(u => (u.update as { content?: { text?: string } }).content?.text)
  assert.ok(texts.some(t => t?.includes('model unavailable')))
})

test('PiAcpAgent: unknown extension methods are rejected', async () => {
  const { agent } = setup()
  await assert.rejects(() => agent.extMethod!('_nope', {}))
})

test('PiAcpSession: cancel clears queued steering messages before aborting', async () => {
  const { session, proc } = setup()
  const calls: string[] = []
  proc.clearQueue = async () => {
    calls.push('clear_queue')
  }
  proc.abort = async () => {
    calls.push('abort')
  }

  const turn = session.prompt('first')
  await session.steer('steered')
  await session.cancel()

  assert.deepEqual(calls, ['clear_queue', 'abort'])
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
})

test('PiAcpSession: cancel clears the queue after steers pi is still queueing', async () => {
  const { session, proc } = setup()
  const calls: string[] = []
  let releaseSteer!: () => void
  proc.steer = () => new Promise<void>(resolve => (releaseSteer = resolve)).then(() => void calls.push('steer'))
  proc.clearQueue = async () => {
    calls.push('clear_queue')
  }

  const turn = session.prompt('first')
  const steering = session.steer('steered')
  const cancelling = session.cancel()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(proc.abortCount, 1)
  assert.deepEqual(calls, [])

  releaseSteer()
  await Promise.all([steering, cancelling])
  assert.deepEqual(calls, ['steer', 'clear_queue'])
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
})

test('PiAcpAgent: _session/steering does not inject into a cancelled turn', async () => {
  const { agent, session, proc } = setup()
  const turn = session.prompt('first')
  await session.cancel()

  const res = await agent.extMethod!(
    '_session/steering',
    steerParams({ _meta: { steering: { idleBehavior: 'promptRequired' } } })
  )

  assert.deepEqual(res, { outcome: 'promptRequired', reason: 'noRunningTurn' })
  assert.equal(proc.steers.length, 0)
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
})

test('PiAcpSession: cancel sends abort without waiting for clear_queue', async () => {
  const { session, proc } = setup()
  let releaseClear!: () => void
  proc.clearQueue = () => new Promise<void>(resolve => (releaseClear = resolve))

  const turn = session.prompt('first')
  const cancelling = session.cancel()

  assert.equal(proc.abortCount, 1)
  releaseClear()
  await cancelling
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'cancelled')
})
