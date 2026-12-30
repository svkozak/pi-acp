import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RequestError } from '@agentclientprotocol/sdk/unstable'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

type SpawnParams = Parameters<typeof PiRpcProcess.spawn>[0]

class ForkPiProcess extends FakePiRpcProcess {
  disposed = false
  models: unknown[] = [{ provider: 'test', id: 'model', name: 'model' }]
  stateError: Error | null = null

  constructor(
    private readonly state: { sessionId?: string; sessionFile?: string },
    private readonly options: { onFork?: () => void } = {}
  ) {
    super()
  }

  override async getState() {
    if (this.stateError) throw this.stateError
    return { ...this.state, thinkingLevel: 'medium' }
  }

  override async getAvailableModels() {
    return { models: this.models }
  }

  dispose() {
    this.disposed = true
  }
}

function setup(
  t: TestContext,
  opts: { onFork?: (source: string) => void; configure?: (p: ForkPiProcess) => void } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-fork-'))
  const project = join(root, 'project')
  const sessions = join(root, 'agent', 'sessions', '--project--')
  mkdirSync(project, { recursive: true })
  mkdirSync(sessions, { recursive: true })
  const header = (id: string) =>
    JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-10-27T00:00:00Z', cwd: project })
  const source = join(sessions, '0000_source.jsonl')
  writeFileSync(source, header('source') + '\n')

  // A home per test keeps one test's session map from leaking into the next; Windows reads USERPROFILE.
  const previousEnv = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    agentDir: process.env.PI_CODING_AGENT_DIR
  }
  process.env.HOME = root
  process.env.USERPROFILE = root
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent')

  const spawns: SpawnParams[] = []
  const procs: ForkPiProcess[] = []
  t.mock.method(PiRpcProcess, 'spawn', async (params: SpawnParams) => {
    spawns.push(params)
    let file = params.sessionPath
    if (params.fork) {
      // Like pi, the fork is a copy of the source under the new id.
      file = join(sessions, `0001_${params.fork.sessionId}.jsonl`)
      writeFileSync(file, header(params.fork.sessionId) + '\n')
      opts.onFork?.(source)
    }
    const proc = new ForkPiProcess({ sessionId: params.fork?.sessionId, sessionFile: file })
    opts.configure?.(proc)
    procs.push(proc)
    return proc as unknown as PiRpcProcess
  })

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  t.after(() => {
    agent.dispose()
    for (const [key, value] of [
      ['HOME', previousEnv.home],
      ['USERPROFILE', previousEnv.userProfile],
      ['PI_CODING_AGENT_DIR', previousEnv.agentDir]
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const forkFiles = () => readdirSync(sessions).filter(f => f.startsWith('0001_'))
  return { root, project, source, conn, agent, spawns, procs, forkFiles }
}

const fork = (agent: PiAcpAgent, cwd: string) =>
  agent.unstable_forkSession({ sessionId: 'source', cwd, mcpServers: [] })

test('initialize advertises session/fork', async t => {
  const { agent } = setup(t)
  const res = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
  assert.deepEqual(res.agentCapabilities?.sessionCapabilities?.fork, {})
})

test('session/fork lets pi copy the session and keeps that process for the first load', async t => {
  const { agent, spawns, procs, project, source } = setup(t)
  const before = readFileSync(source)
  const res = await fork(agent, project)

  assert.notEqual(res.sessionId, 'source')
  assert.deepEqual(spawns, [
    { cwd: project, fork: { sessionPath: source, sessionId: res.sessionId }, piCommand: process.env.PI_ACP_PI_COMMAND }
  ])
  assert.ok(res.configOptions?.some(option => option.id === 'thought_level'))
  assert.ok(readFileSync(source).equals(before))

  await agent.loadSession({ sessionId: res.sessionId, cwd: project, mcpServers: [] })
  assert.equal(spawns.length, 1)
  assert.equal(procs[0]?.disposed, false)

  // Later loads are reloads and get a fresh process as before.
  await agent.loadSession({ sessionId: res.sessionId, cwd: project, mcpServers: [] })
  assert.equal(spawns.length, 2)
  assert.equal(procs[0]?.disposed, true)
})

test('a forked session can be prompted right away', async t => {
  const { agent, procs, project } = setup(t)
  const { sessionId } = await fork(agent, project)
  await new Promise(resolve => setTimeout(resolve, 0))

  const running = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'go on' }] })
  await new Promise(resolve => setImmediate(resolve))
  procs[0]?.emit({ type: 'agent_settled' })

  assert.equal((await running).stopReason, 'end_turn')
  assert.deepEqual(
    procs[0]?.prompts.map(p => p.message),
    ['go on']
  )
})

test('session/fork removes the copy if the source changed meanwhile', async t => {
  const { agent, procs, project, forkFiles } = setup(t, {
    onFork: source => appendFileSync(source, '{"type":"message"}\n')
  })
  await assert.rejects(
    fork(agent, project),
    (e: unknown) => e instanceof RequestError && /changed while it was being forked/.test(e.message)
  )
  assert.equal(procs[0]?.disposed, true)
  assert.deepEqual(forkFiles(), [])
})

test('session/fork removes a copy pi wrote before failing', async t => {
  const { agent, project, forkFiles } = setup(t, {
    configure: p => (p.stateError = new Error('pi stopped answering'))
  })
  await assert.rejects(fork(agent, project), /pi stopped answering/)
  assert.deepEqual(forkFiles(), [])
})

test('session/fork asks for authentication when pi has no models', async t => {
  const { agent, project, forkFiles } = setup(t, { configure: p => (p.models = []) })
  const authRequired = RequestError.authRequired().code
  await assert.rejects(fork(agent, project), (e: unknown) => e instanceof RequestError && e.code === authRequired)
  assert.deepEqual(forkFiles(), [])
})

test('session/fork refuses another project directory or a session with nothing saved yet', async t => {
  const { agent, spawns, root, project, source } = setup(t)
  const invalidParams = (e: unknown) => e instanceof RequestError && e.code === -32602

  await assert.rejects(fork(agent, root), invalidParams)
  rmSync(source)
  await assert.rejects(fork(agent, project), invalidParams)
  assert.equal(spawns.length, 0)
})
