import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'
import { writeFakePiCommand } from '../helpers/fake-pi-command.js'

async function newSessionWithFakePi(t: TestContext, beforeCreate: (cwdLog: string) => Promise<void> = async () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-version-'))
  const previousEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_ACP_PI_COMMAND: process.env.PI_ACP_PI_COMMAND,
    PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const cwdLog = join(root, 'version-cwd')
  const command = writeFakePiCommand(
    root,
    `const fs = require('node:fs');
if (process.argv[2] !== '--version') process.exit(1);
fs.writeFileSync(${JSON.stringify(cwdLog)}, process.cwd());
console.log('1.2.3');
`
  )
  writeFileSync(join(root, 'settings.json'), '{"quietStartup":false}')
  process.env.PI_CODING_AGENT_DIR = root
  process.env.PI_ACP_PI_COMMAND = command
  process.env.PI_SKIP_VERSION_CHECK = '1'
  t.mock.method(globalThis, 'setTimeout', () => 0 as unknown as ReturnType<typeof setTimeout>)

  const proc = new FakePiRpcProcess()
  t.mock.method(proc, 'getState', async () => ({ thinkingLevel: 'medium' }))
  const session = {
    sessionId: 'startup-version',
    cwd: root,
    proc,
    setStartupInfo() {},
    sendStartupInfoIfPending() {}
  }
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  Object.defineProperty(agent, 'sessions', {
    value: {
      async create() {
        await beforeCreate(cwdLog)
        return session
      }
    }
  })

  const response = await agent.newSession({ cwd: root, mcpServers: [] })
  return { root, cwdLog, startupInfo: response._meta.piAcp.startupInfo ?? '' }
}

test('PiAcpAgent: probes the pi version in the project cwd', async t => {
  const { root, cwdLog, startupInfo } = await newSessionWithFakePi(t)

  assert.equal(realpathSync.native(readFileSync(cwdLog, 'utf-8')), realpathSync.native(root))
  assert.match(startupInfo, /pi v1\.2\.3/)
})

test('PiAcpAgent: probes the pi version while pi starts, without blocking the event loop', async t => {
  let probedBeforePiStarted = false
  const { startupInfo } = await newSessionWithFakePi(t, async cwdLog => {
    // setTimeout is mocked, so poll with setImmediate.
    const deadline = Date.now() + 10_000
    while (!existsSync(cwdLog) && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
    probedBeforePiStarted = existsSync(cwdLog)
  })

  assert.ok(probedBeforePiStarted)
  assert.match(startupInfo, /pi v1\.2\.3/)
})
