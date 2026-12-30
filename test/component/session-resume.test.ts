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
  commands: Array<{ name: string; source: string }> = []

  async getCommands() {
    return { commands: this.commands }
  }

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
  return { root, conn, agent, proc, spawn }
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

const server = (name: string) => ({ name, command: '/bin/server', args: [], env: [{ name: 'TOKEN', value: 'secret' }] })

test('session/resume gives a running session its new MCP servers', async t => {
  const { root, agent, proc, spawn } = setup(t)
  const prompt = t.mock.method(proc, 'prompt')
  proc.commands = [{ name: 'pi-acp-mcp-servers', source: 'extension' }]
  const resume = (names: string[]) =>
    agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: names.map(server) })

  await resume(['a'])
  await resume(['a'])
  await resume(['b'])
  assert.deepEqual(
    prompt.mock.calls.map(call => String(call.arguments[0]).match(/"name":"(.)"/)?.[1]),
    ['a', 'b']
  )
  assert.equal(spawn.mock.callCount(), 1)
})

test('MCP servers are never sent to a pi without the bridge, and do not interrupt its turn', async t => {
  const { root, agent, proc, spawn } = setup(t)
  const prompt = t.mock.method(proc, 'prompt')
  await agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: [] })
  const running = agent.prompt({ sessionId: 'resumed', prompt: [{ type: 'text', text: 'work' }] })
  await new Promise(resolve => setImmediate(resolve))

  await agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: [server('a')] })
  assert.equal(spawn.mock.callCount(), 1)
  proc.emit({ type: 'agent_settled' })
  assert.equal((await running).stopReason, 'end_turn')

  await agent.resumeSession({ sessionId: 'resumed', cwd: root, mcpServers: [server('a')] })
  assert.equal(spawn.mock.callCount(), 2)
  assert.equal(JSON.stringify(prompt.mock.calls.map(call => call.arguments)).includes('secret'), false)
})
