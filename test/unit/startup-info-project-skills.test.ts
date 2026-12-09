import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

class FakeSessions<T> {
  constructor(private readonly session: T) {}
  async create() {
    return this.session
  }
  closeAllExcept() {}
}

const skillPath = (dir: string, configDir: '.pi' | '.agents', name: string) =>
  join(dir, configDir, 'skills', name, 'SKILL.md')

const cases: Array<{
  name: string
  layout: (projectDir: string, homeDir: string) => { cwd: string; skills: string[] }
}> = [
  {
    name: 'lists project .agents/skills alongside .pi/skills',
    layout: projectDir => ({
      cwd: projectDir,
      skills: [skillPath(projectDir, '.pi', 'existing-skill'), skillPath(projectDir, '.agents', 'web-api-design')]
    })
  },
  {
    name: 'lists .pi/skills when project .agents/skills is absent',
    layout: projectDir => ({ cwd: projectDir, skills: [skillPath(projectDir, '.pi', 'existing-skill')] })
  },
  {
    name: 'lists .agents/skills in parent directories up to the git root',
    layout: projectDir => {
      const cwd = join(projectDir, 'packages', 'app')
      mkdirSync(join(projectDir, '.git'), { recursive: true })
      const aboveRepo = skillPath(dirname(projectDir), '.agents', 'outside-repo')
      mkdirSync(dirname(aboveRepo), { recursive: true })
      writeFileSync(aboveRepo, '')
      return { cwd, skills: [skillPath(cwd, '.agents', 'app-skill'), skillPath(projectDir, '.agents', 'repo-skill')] }
    }
  },
  {
    name: 'lists ~/.agents/skills once when cwd is the home directory',
    layout: (_projectDir, homeDir) => ({ cwd: homeDir, skills: [skillPath(homeDir, '.agents', 'home-skill')] })
  }
]

for (const { name, layout } of cases) {
  test(`PiAcpAgent: startup info ${name}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'pi-acp-project-skills-'))
    const previousEnv = {
      HOME: process.env.HOME,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      PATH: process.env.PATH
    }
    const timeoutMock = t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)

    try {
      process.env.HOME = join(root, 'home')
      process.env.PI_CODING_AGENT_DIR = join(root, 'agent')
      // Prevent startup version checks from invoking pi or npm on the host.
      process.env.PATH = ''
      mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true })
      writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), '{"quietStartup":false}')

      const { cwd: projectDir, skills: expectedSkills } = layout(join(root, 'project'), join(root, 'home'))
      for (const path of expectedSkills) {
        mkdirSync(join(path, '..'), { recursive: true })
        writeFileSync(path, '---\nname: example\ndescription: Example skill for startup tests\n---\n')
      }

      const conn = new FakeAgentSideConnection()
      let emittedStartupInfo: string | undefined
      const session = {
        sessionId: 'project-skills',
        cwd: projectDir,
        proc: {
          async getAvailableThinkingLevels() {
            return ['off', 'low', 'medium', 'high']
          },
          async getAvailableModels() {
            return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
          },
          async getState() {
            return { thinkingLevel: 'medium', model: { provider: 'test', id: 'model' } }
          },
          async getCommands() {
            return { commands: [] }
          }
        },
        setStartupInfo(text: string) {
          emittedStartupInfo = text
        },
        sendStartupInfoIfPending() {}
      }
      const agent = new PiAcpAgent(asAgentConn(conn), {})
      Object.defineProperty(agent, 'sessions', { value: new FakeSessions(session) })

      const response = await agent.newSession({ cwd: projectDir, mcpServers: [] })
      const startupInfo = response._meta.piAcp.startupInfo
      assert.equal(typeof startupInfo, 'string')
      assert.equal(emittedStartupInfo, startupInfo)
      const skillsSection = startupInfo?.split('## Skills\n')[1]?.split('\n## ')[0]
      assert.ok(skillsSection, 'startup message must contain a Skills section')
      const listedSkills = skillsSection.split('\n').filter(line => line.startsWith('- '))
      assert.deepEqual(
        listedSkills,
        expectedSkills.map(path => `- ${path}`)
      )
    } finally {
      timeoutMock.mock.restore()
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
}
