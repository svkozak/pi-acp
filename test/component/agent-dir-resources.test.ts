import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import { renderMarkdownEscapes } from '../helpers/markdown.js'

function resourceFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-agent-dir-'))
  const home = join(root, 'home')
  const defaultAgent = join(home, '.pi', 'agent')
  const customAgent = join(root, 'custom-agent')
  const project = join(root, '.project')
  const previousEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const files = [
    [join(project, 'AGENTS.md'), ''],
    [join(defaultAgent, 'extensions', 'default-extension.ts'), ''],
    [join(customAgent, 'extensions', 'custom-extension.js'), '']
  ]
  for (const [path, content] of files) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.PI_CODING_AGENT_DIR
  // Keep startup version checks offline and independent of installed pi/npm binaries.
  process.env.PATH = ''
  return { defaultAgent, customAgent, project }
}

// Regression for the startup resource paths reported in #167.
for (const custom of [false, true]) {
  test(`startup info lists extensions from the ${custom ? 'custom' : 'default'} agent directory`, async t => {
    const { customAgent, defaultAgent, project } = resourceFixture(t)
    if (custom) process.env.PI_CODING_AGENT_DIR = customAgent
    t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)
    const proc = new FakePiRpcProcess()
    t.mock.method(proc, 'getState', async () => ({ thinkingLevel: 'medium' }))
    let emittedStartupInfo: string | undefined
    const session = {
      sessionId: 'startup-session',
      cwd: project,
      proc,
      setStartupInfo(text: string) {
        emittedStartupInfo = text
      },
      sendStartupInfoIfPending() {}
    }
    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    Object.defineProperty(agent, 'sessions', {
      value: {
        async create() {
          return session
        }
      }
    })
    const response = await agent.newSession({ cwd: project, mcpServers: [] })
    const startupInfo = response._meta.piAcp.startupInfo
    assert.ok(startupInfo)
    assert.equal(emittedStartupInfo, startupInfo)
    const startupLine = (...parts: string[]) => `- ${join(...parts)}`
    const context = startupInfo.split('## Context\n')[1]?.split('\n## ')[0]?.split('\n')[0]
    assert.equal(context && renderMarkdownEscapes(context), startupLine(project, 'AGENTS.md'))
    const content = startupInfo.split('## Extensions\n')[1]?.split('\n## ')[0]
    assert.ok(content)
    const items = content
      .split('\n')
      .filter(line => line.startsWith('- '))
      .map(renderMarkdownEscapes)
      .sort()
    assert.deepEqual(items, [
      startupLine(
        custom ? customAgent : defaultAgent,
        'extensions',
        custom ? 'custom-extension.js' : 'default-extension.ts'
      )
    ])
  })
}
