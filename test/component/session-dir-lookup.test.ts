import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-session-dir-'))
  const agentDir = join(root, 'agent')
  const project = join(root, 'project')
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  t.after(() => {
    delete process.env.PI_CODING_AGENT_SESSION_DIR
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(agentDir)
  mkdirSync(join(project, '.pi'), { recursive: true })

  const addSession = (dir: string, id: string, cwd = project) => {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${id}.jsonl`)
    writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n')
    return file
  }
  const setSessionDir = (settingsDir: string, sessionDir: string) =>
    writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ sessionDir }))
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const list = async (cwd = project) => (await agent.listSessions({ cwd })).sessions.map(s => s.sessionId)
  return { root, agentDir, project, addSession, setSessionDir, agent, list }
}

test('sessions are listed from the directory pi uses for the project', async t => {
  const { root, agentDir, project, addSession, setSessionDir, list } = setup(t)
  addSession(join(agentDir, 'sessions'), 'default')
  addSession(join(project, 'relative'), 'global-setting')
  addSession(join(root, 'by-project'), 'project-setting')
  addSession(join(root, 'by-env'), 'env')

  assert.deepEqual(await list(), ['default'])
  setSessionDir(agentDir, 'relative')
  assert.deepEqual(await list(), ['global-setting'])
  setSessionDir(join(project, '.pi'), join(root, 'by-project'))
  assert.deepEqual(await list(), ['project-setting'])
  process.env.PI_CODING_AGENT_SESSION_DIR = join(root, 'by-env')
  assert.deepEqual(await list(), ['env'])
})

test('a session listed from a project directory can be deleted after listing another project', async t => {
  const { root, agentDir, project, addSession, setSessionDir, agent, list } = setup(t)
  setSessionDir(join(project, '.pi'), join(root, 'by-project'))
  const file = addSession(join(root, 'by-project'), 'mine')
  const other = join(root, 'other')
  const otherFile = addSession(join(agentDir, 'sessions'), 'theirs', other)

  assert.deepEqual(await list(), ['mine'])
  assert.deepEqual(await list(other), ['theirs'])
  await agent.deleteSession({ sessionId: 'mine' })
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(otherFile), true)
})
