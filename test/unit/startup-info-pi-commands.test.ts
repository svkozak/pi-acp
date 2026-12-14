import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import { renderMarkdownEscapes } from '../helpers/markdown.js'

async function startupInfo(t: TestContext, getCommands: (timeoutMs?: number) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-startup-commands-'))
  const previousEnv = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PATH: process.env.PATH }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = root
  // Keep startup version checks offline and independent of installed pi/npm binaries.
  process.env.PATH = ''
  writeFileSync(join(root, 'settings.json'), '{"quietStartup":false}')
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)

  const proc = new FakePiRpcProcess()
  t.mock.method(proc, 'getState', async () => ({ thinkingLevel: 'medium' }))
  Object.assign(proc, { getCommands: getCommands })
  const session = {
    sessionId: 'startup-commands',
    cwd: root,
    proc,
    setStartupInfo() {},
    sendStartupInfoIfPending() {}
  }
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  Object.defineProperty(agent, 'sessions', { value: { create: async () => session } })
  const response = await agent.newSession({ cwd: root, mcpServers: [] })
  return response._meta.piAcp.startupInfo ?? ''
}

const rawSection = (info: string, title: string) =>
  info
    .split(`## ${title}\n`)[1]
    ?.split('\n## ')[0]
    .split('\n')
    .filter(line => line.startsWith('- '))

const section = (info: string, title: string) => rawSection(info, title)?.map(renderMarkdownEscapes)

test('PiAcpAgent: startup info lists the skills and prompts pi reports as loaded', async t => {
  const info = await startupInfo(t, async () => ({
    commands: [
      { name: 'deploy', source: 'extension', sourceInfo: { path: '/ext/deploy.ts' } },
      { name: 'review', source: 'prompt', sourceInfo: { path: '/repo/.pi/prompts/review.md' } },
      { name: 'skill:repo', source: 'skill', sourceInfo: { path: '/repo/.agents/skills/repo/SKILL.md' } },
      { name: 'skill:home', source: 'skill', sourceInfo: { path: '/home/u/.agents/skills/home/SKILL.md' } }
    ]
  }))
  assert.deepEqual(section(info, 'Skills'), [
    '- /repo/.agents/skills/repo/SKILL.md',
    '- /home/u/.agents/skills/home/SKILL.md'
  ])
  assert.deepEqual(section(info, 'Prompts'), ['- /review'])
})

for (const path of [
  String.raw`C:\Users\Ada\.agents\skills\review\SKILL.md`,
  String.raw`\\server\share\.pi\skills\review\SKILL.md`,
  '/home/u/_drafts_/[wip]*old*/`x`/<a>&amp;/SKILL.md'
]) {
  test(`PiAcpAgent: startup info renders the skill path ${path} unchanged`, async t => {
    const info = await startupInfo(t, async () => ({
      commands: [{ name: 'skill:review', source: 'skill', sourceInfo: { path } }]
    }))
    assert.deepEqual(section(info, 'Skills'), [`- ${path}`])
  })
}

test('PiAcpAgent: startup info escapes Markdown punctuation in items', async t => {
  const info = await startupInfo(t, async () => ({
    commands: [{ name: 'skill:review', source: 'skill', sourceInfo: { path: String.raw`C:\a_b\[c]*d*.md` } }]
  }))
  assert.deepEqual(rawSection(info, 'Skills'), [String.raw`- C\:\\a\_b\\\[c\]\*d\*\.md`])
})

test('PiAcpAgent: startup info leaves out skills and prompts when pi cannot list its commands', async t => {
  const info = await startupInfo(t, async () => {
    throw new Error('get_commands failed')
  })
  assert.equal(section(info, 'Skills'), undefined)
  assert.equal(section(info, 'Prompts'), undefined)
})

test('PiAcpAgent: session/new bounds its wait for the command list', async t => {
  let timeoutMs: number | undefined
  await startupInfo(t, async ms => {
    timeoutMs = ms
    return { commands: [] }
  })
  assert.ok(typeof timeoutMs === 'number' && timeoutMs > 0)
})
