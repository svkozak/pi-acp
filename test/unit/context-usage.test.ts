import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { SESSION_STATS_TIMEOUT_MS } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  maybeGet(sessionId: string) {
    if (sessionId !== this.session.sessionId) return undefined
    return this.session
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) {
      throw new Error(`Unknown sessionId: ${sessionId}`)
    }
    return this.session
  }
}

/** Let the `setTimeout(..., 0)` continuations scheduled after session/new or session/load run. */
async function drainScheduledWork(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

function makeSession(proc: FakePiRpcProcess, conn: FakeAgentSideConnection): PiAcpSession {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: []
  })
}

test('PiAcpSession: context usage request specifies the auxiliary timeout', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  let requestedTimeout: number | undefined
  proc.getSessionStats = async (timeoutMs?: number) => {
    requestedTimeout = timeoutMs
    return { contextUsage: { tokens: 100, contextWindow: 100_000 } }
  }

  await makeSession(proc, conn).publishContextUsage()

  assert.equal(requestedTimeout, SESSION_STATS_TIMEOUT_MS)
  assert.deepEqual(conn.updates, [
    { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 100, size: 100_000 } }
  ])
})

test('PiAcpSession: usage_update carries the session cost in USD', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStats = { cost: 0.0906, contextUsage: { tokens: 100, contextWindow: 100_000 } }

  await makeSession(proc, conn).publishContextUsage()

  assert.deepEqual(conn.updates, [
    {
      sessionId: 's1',
      update: { sessionUpdate: 'usage_update', used: 100, size: 100_000, cost: { amount: 0.0906, currency: 'USD' } }
    }
  ])
})

test('PiAcpSession: usage_update omits a missing, zero or unusable cost', async () => {
  for (const cost of [undefined, 0, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const conn = new FakeAgentSideConnection()
    const proc = new FakePiRpcProcess()
    proc.sessionStats = { cost, contextUsage: { tokens: 100, contextWindow: 100_000 } }

    await makeSession(proc, conn).publishContextUsage()

    assert.deepEqual(conn.updates, [
      { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 100, size: 100_000 } }
    ])
  }
})

test('PiAcpAgent: newSession publishes context usage only after the response is returned', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStats = { contextUsage: { tokens: 1_234, contextWindow: 100_000 } }
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  const session = makeSession(proc, conn)

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
  assert.equal(result.sessionId, 's1')
  assert.equal(
    conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
    false
  )

  await drainScheduledWork()

  assert.deepEqual(
    conn.updates.filter(u => u.update.sessionUpdate === 'usage_update'),
    [{ sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 1_234, size: 100_000 } }]
  )
})

test('PiAcpAgent: newSession tolerates a failing get_session_stats', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.sessionStatsError = new Error('pi get_session_stats failed: unsupported')
  proc.getState = async () => ({ thinkingLevel: 'medium' })
  const session = makeSession(proc, conn)

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
  assert.equal(result.sessionId, 's1')

  await drainScheduledWork()

  assert.equal(
    conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
    false
  )
})

test('PiAcpAgent: switching the model config option refreshes context usage', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const state: { thinkingLevel: string; model: { provider: string; id: string } } = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  proc.getAvailableModels = async () => ({
    models: [
      { provider: 'test', id: 'alpha', name: 'Alpha' },
      { provider: 'test', id: 'beta', name: 'Beta' }
    ]
  })
  proc.getState = async () => state
  ;(proc as any).setModel = async (provider: string, modelId: string) => {
    state.model = { provider, id: modelId }
    proc.sessionStats = { contextUsage: { tokens: 500, contextWindow: modelId === 'beta' ? 200_000 : 100_000 } }
  }
  proc.sessionStats = { contextUsage: { tokens: 500, contextWindow: 100_000 } }

  const session = makeSession(proc, conn)
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value: 'test/beta' } as any)

  assert.deepEqual(
    conn.updates.map(u => u.update.sessionUpdate),
    ['current_mode_update', 'config_option_update', 'usage_update']
  )
  assert.deepEqual(conn.updates.at(-1), {
    sessionId: 's1',
    update: { sessionUpdate: 'usage_update', used: 500, size: 200_000 }
  })
})

test('PiAcpAgent: unstable_setSessionModel refreshes context usage', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const state: { thinkingLevel: string; model: { provider: string; id: string } } = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  proc.getAvailableModels = async () => ({
    models: [
      { provider: 'test', id: 'alpha', name: 'Alpha' },
      { provider: 'test', id: 'beta', name: 'Beta' }
    ]
  })
  proc.getState = async () => state
  ;(proc as any).setModel = async (provider: string, modelId: string) => {
    state.model = { provider, id: modelId }
    proc.sessionStats = { contextUsage: { tokens: 700, contextWindow: modelId === 'beta' ? 200_000 : 100_000 } }
  }
  proc.sessionStats = { contextUsage: { tokens: 700, contextWindow: 100_000 } }

  const session = makeSession(proc, conn)
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.unstable_setSessionModel({ sessionId: 's1', modelId: 'test/beta' })

  assert.equal(proc.getSessionStatsCount, 1)
  assert.deepEqual(
    conn.updates.map(u => u.update.sessionUpdate),
    ['current_mode_update', 'config_option_update', 'usage_update']
  )
  assert.deepEqual(conn.updates.at(-1), {
    sessionId: 's1',
    update: { sessionUpdate: 'usage_update', used: 700, size: 200_000 }
  })
})

test('PiAcpAgent: switching the thinking level does not publish context usage', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const state: { thinkingLevel: string; model: { provider: string; id: string } } = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  proc.getState = async () => state
  ;(proc as any).setThinkingLevel = async (level: string) => {
    state.thinkingLevel = level
  }
  proc.sessionStats = { contextUsage: { tokens: 500, contextWindow: 100_000 } }

  const session = makeSession(proc, conn)
  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.setSessionConfigOption({ sessionId: 's1', configId: 'thought_level', value: 'high' } as any)

  assert.equal(proc.getSessionStatsCount, 0)
  assert.equal(
    conn.updates.some(u => u.update.sessionUpdate === 'usage_update'),
    false
  )
})

const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await tick()
  assert.ok(condition())
}
const usageUpdates = (conn: FakeAgentSideConnection) =>
  conn.updates.flatMap(({ update }) => (update.sessionUpdate === 'usage_update' ? [update.used] : []))
const stats = (tokens: number) => ({ contextUsage: { tokens, contextWindow: 100_000 } })

/** Holds each stats request until the test releases it; answers with the stats at request time. */
class SlowStatsProcess extends FakePiRpcProcess {
  readonly requests: Array<() => void> = []
  override async getSessionStats() {
    this.getSessionStatsCount += 1
    const snapshot = this.sessionStats
    await new Promise<void>(resolve => this.requests.push(resolve))
    return snapshot
  }
}

test('PiAcpSession: context usage refreshes as each message of a turn ends', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = makeSession(proc, conn)
  const prompt = session.prompt('read the file')

  for (const [role, tokens] of [
    ['user', 100],
    ['assistant', 250],
    ['toolResult', 900],
    ['assistant', 1_000]
  ] as const) {
    proc.sessionStats = stats(tokens)
    proc.emit({ type: 'message_end', message: { role, content: [], stopReason: 'stop' } })
    await until(() => usageUpdates(conn).at(-1) === tokens)
  }

  assert.deepEqual(usageUpdates(conn), [100, 250, 900, 1_000])
  proc.sessionStats = stats(1_000)
  proc.emit({ type: 'agent_settled' })
  assert.equal(await prompt, 'end_turn')
  // The final count matches the last refresh, so settling doesn't repeat it.
  assert.deepEqual(usageUpdates(conn), [100, 250, 900, 1_000])
})

test('PiAcpSession: messages that end during a stats request share one follow-up request', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new SlowStatsProcess()
  makeSession(proc, conn)

  proc.sessionStats = stats(100)
  proc.emit({ type: 'message_end', message: { role: 'toolResult', content: [] } })
  for (const tokens of [200, 300, 400]) {
    proc.sessionStats = stats(tokens)
    proc.emit({ type: 'message_end', message: { role: 'toolResult', content: [] } })
  }
  assert.equal(proc.getSessionStatsCount, 1)

  proc.requests.shift()!()
  await until(() => proc.requests.length === 1)
  assert.equal(proc.getSessionStatsCount, 2)
  proc.requests.shift()!()
  await until(() => usageUpdates(conn).length === 2)

  assert.equal(proc.getSessionStatsCount, 2)
  assert.deepEqual(usageUpdates(conn), [100, 400])
})

test('PiAcpSession: explicit context usage publishes repeat an unchanged value', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = makeSession(proc, conn)
  proc.sessionStats = stats(500)

  proc.emit({ type: 'message_end', message: { role: 'user', content: [] } })
  await tick()
  await session.publishContextUsage()

  assert.deepEqual(usageUpdates(conn), [500, 500])
})

test('PiAcpSession: settling waits for a fresh request when a message ended during the one in flight', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new SlowStatsProcess()
  const session = makeSession(proc, conn)
  let settled = false
  const prompt = session.prompt('hi').finally(() => {
    settled = true
  })

  proc.sessionStats = stats(100)
  proc.emit({ type: 'message_end', message: { role: 'toolResult', content: [] } })
  proc.sessionStats = stats(200)
  proc.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } })
  proc.emit({ type: 'agent_settled' })

  proc.requests.shift()!()
  await until(() => proc.requests.length === 1)
  assert.equal(settled, false)
  proc.requests.shift()!()
  assert.equal(await prompt, 'end_turn')

  assert.deepEqual(usageUpdates(conn), [100, 200])
  await tick()
  assert.equal(proc.getSessionStatsCount, 2)
  assert.deepEqual(usageUpdates(conn), [100, 200])
})

test('PiAcpSession: settling shares the request in flight when nothing changed since it started', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new SlowStatsProcess()
  const session = makeSession(proc, conn)
  const prompt = session.prompt('hi')

  proc.sessionStats = stats(100)
  proc.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } })
  proc.emit({ type: 'agent_settled' })
  await tick()
  proc.requests.shift()!()

  assert.equal(await prompt, 'end_turn')
  assert.equal(proc.getSessionStatsCount, 1)
  assert.deepEqual(usageUpdates(conn), [100])
})

test('PiAcpSession: settling waits at most one stats timeout for context usage', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const conn = new FakeAgentSideConnection()
  const proc = new SlowStatsProcess()
  const session = makeSession(proc, conn)
  let settled = false
  const prompt = session.prompt('hi').finally(() => {
    settled = true
  })

  proc.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } })
  proc.emit({ type: 'agent_settled' })
  await tick()
  t.mock.timers.tick(SESSION_STATS_TIMEOUT_MS - 1)
  await tick()
  assert.equal(settled, false)

  t.mock.timers.tick(1)
  assert.equal(await prompt, 'end_turn')
})

test('PiAcpSession: an explicit publish does not reuse a request started before it', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new SlowStatsProcess()
  const session = makeSession(proc, conn)

  proc.sessionStats = { contextUsage: { tokens: 100, contextWindow: 200_000 } }
  proc.emit({ type: 'message_end', message: { role: 'toolResult', content: [] } })
  // e.g. the model changed to one with a larger window
  proc.sessionStats = { contextUsage: { tokens: 100, contextWindow: 1_000_000 } }
  const published = session.publishContextUsage()

  proc.requests.shift()!()
  await until(() => proc.requests.length === 1)
  proc.requests.shift()!()
  await published

  assert.deepEqual(
    conn.updates.flatMap(({ update }) => (update.sessionUpdate === 'usage_update' ? [update.size] : [])),
    [200_000, 1_000_000]
  )
})
