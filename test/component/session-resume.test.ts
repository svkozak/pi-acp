import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { SessionStore } from '../../src/acp/session-store.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class HistoryPiProcess extends FakePiRpcProcess {
  override async getState() {
    return { thinkingLevel: 'medium' }
  }

  override async getMessages() {
    return {
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: [{ type: 'text', text: 'Hi there!' }] }
      ]
    }
  }
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-resume-'))
  const sessionFile = join(root, 'sessions', 'history.jsonl')
  mkdirSync(join(root, 'sessions'))
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: 'resumed', cwd: root }) + '\n')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  const store = new SessionStore(join(root, 'session-map.json'))
  store.upsert({ sessionId: 'resumed', cwd: root, sessionFile })
  Object.defineProperty(agent, 'store', { value: store })
  const proc = new HistoryPiProcess()
  const spawn = t.mock.method(PiRpcProcess, 'spawn', async () => proc as unknown as PiRpcProcess)

  t.after(() => {
    agent.dispose()
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(root, { recursive: true, force: true })
  })
  return { root, conn, agent, proc, spawn, store }
}

const historyUpdates = (conn: FakeAgentSideConnection) =>
  conn.updates.filter(({ update }) =>
    ['user_message_chunk', 'agent_message_chunk', 'tool_call'].includes(update.sessionUpdate)
  )

test('initialize advertises session/resume', async t => {
  const { agent } = setup(t)
  const init = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
  assert.deepEqual(init.agentCapabilities?.sessionCapabilities?.resume, {})
})

test('session/resume restores a stopped session without replaying its history', async t => {
  const { root, conn, agent, spawn } = setup(t)

  const res = await agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: [] })
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(spawn.mock.callCount(), 1)
  assert.ok(res.configOptions?.length)
  assert.deepEqual(historyUpdates(conn), [])
})

test('session/set_title uses the listed file over a stale mapping and cleans up on failure', async t => {
  const { root, agent, proc, store, conn } = setup(t)
  const sessionId = 'resumed'
  store.upsert({ sessionId, cwd: root, sessionFile: join(root, 'old.jsonl') })
  const dispose = t.mock.fn()
  Object.assign(proc, {
    getState: async () => ({ sessionId }),
    setSessionName: async () => {
      throw new Error('Write failed')
    },
    dispose
  })

  await assert.rejects(agent.setSessionTitle({ sessionId, title: 'Work' }), /Write failed/)
  assert.equal(dispose.mock.callCount(), 1)
  assert.deepEqual(conn.updates, [])
})

test('a saved title update followed by resume and delete does not restore the deleted session', async t => {
  const { root, agent, spawn, store } = setup(t)
  const sessionId = 'resumed'
  const dispose = t.mock.fn()
  const writer = {
    getState: async () => ({ sessionId }),
    setSessionName: async () => {},
    dispose
  }
  spawn.mock.mockImplementationOnce(async () => writer as unknown as PiRpcProcess)

  const rename = agent.setSessionTitle({ sessionId, title: 'Work' })
  const resume = agent.resumeSession({ sessionId, cwd: root, mcpServers: [] })
  const remove = agent.deleteSession({ sessionId })
  await Promise.all([rename, resume, remove])
  assert.equal(dispose.mock.callCount(), 1)
  assert.equal(store.get(sessionId), null)
  assert.deepEqual((await agent.listSessions({})).sessions, [])
})

test('session/load still replays the history', async t => {
  const { root, conn, agent } = setup(t)
  await agent.loadSession({ sessionId: 'resumed', cwd: root, mcpServers: [] })
  assert.equal(historyUpdates(conn).length, 2)
})

test('session/resume of a running session keeps its pi process and the turn in progress', async t => {
  const { root, agent, proc, spawn } = setup(t)
  await agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: [] })
  const running = agent.prompt({ sessionId: 'resumed', prompt: [{ type: 'text', text: 'work' }] })
  await new Promise(resolve => setImmediate(resolve))

  await agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: [] })
  proc.emit({ type: 'agent_settled' })

  assert.equal((await running).stopReason, 'end_turn')
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal(proc.abortCount, 0)
})
