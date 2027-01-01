import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function makeSession(proc: FakePiRpcProcess, conn: FakeAgentSideConnection, restored = false): PiAcpSession {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    restored
  })
}

test('PiAcpSession: promptWithUsage reports each turn as a delta of cumulative tokens', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = makeSession(proc, conn)

  proc.sessionStats = {
    tokens: { input: 1_000, output: 100, cacheRead: 400, cacheWrite: 50, total: 1_550 },
    contextUsage: { tokens: 100, contextWindow: 100_000 }
  }
  const first = session.promptWithUsage('one')
  proc.emit({ type: 'agent_settled' })
  assert.deepEqual(await first, {
    stopReason: 'end_turn',
    usage: {
      totalTokens: 1_550,
      inputTokens: 1_000,
      outputTokens: 100,
      cachedReadTokens: 400,
      cachedWriteTokens: 50
    }
  })

  proc.sessionStats = {
    tokens: { input: 1_600, output: 180, cacheRead: 700, cacheWrite: 50, total: 2_530 },
    contextUsage: { tokens: 150, contextWindow: 100_000 }
  }
  const second = session.promptWithUsage('two')
  proc.emit({ type: 'agent_settled' })
  assert.deepEqual(await second, {
    stopReason: 'end_turn',
    usage: {
      totalTokens: 980,
      inputTokens: 600,
      outputTokens: 80,
      cachedReadTokens: 300
    }
  })
})

test('PiAcpSession: a restored session excludes prior history from its first turn', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = makeSession(proc, conn, true)

  proc.sessionStats = {
    tokens: { input: 5_000, output: 500, cacheRead: 0, cacheWrite: 0, total: 5_500 },
    contextUsage: { tokens: 500, contextWindow: 100_000 }
  }
  const prompt = session.promptWithUsage('hello')
  proc.sessionStats = {
    tokens: { input: 5_200, output: 560, cacheRead: 0, cacheWrite: 0, total: 5_760 },
    contextUsage: { tokens: 600, contextWindow: 100_000 }
  }
  proc.emit({ type: 'agent_settled' })

  assert.deepEqual(await prompt, {
    stopReason: 'end_turn',
    usage: { totalTokens: 260, inputTokens: 200, outputTokens: 60 }
  })
})

test('PiAcpAgent: prompt response carries per-turn usage and keeps usage_update unchanged', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = makeSession(proc, conn)
  proc.sessionStats = {
    tokens: { input: 1_200, output: 80, cacheRead: 300, cacheWrite: 0, total: 1_580 },
    cost: 0.02,
    contextUsage: { tokens: 700, contextWindow: 200_000 }
  }

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = { maybeGet: () => session, get: () => session }

  const running = agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] } as any)
  await new Promise(resolve => setImmediate(resolve))
  proc.emit({ type: 'agent_settled' })

  assert.deepEqual(await running, {
    stopReason: 'end_turn',
    usage: { totalTokens: 1_580, inputTokens: 1_200, outputTokens: 80, cachedReadTokens: 300 }
  })
  assert.deepEqual(
    conn.updates.filter(u => u.update.sessionUpdate === 'usage_update').map(u => u.update),
    [
      {
        sessionUpdate: 'usage_update',
        used: 700,
        size: 200_000,
        cost: { amount: 0.02, currency: 'USD' }
      }
    ]
  )
})
