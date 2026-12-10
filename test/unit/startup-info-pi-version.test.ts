import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

test('PiAcpAgent: probes the pi version in the project cwd', { skip: process.platform === 'win32' }, async t => {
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
  const command = join(root, 'pi')
  const cwdLog = join(root, 'version-cwd')
  writeFileSync(
    command,
    `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] !== '--version') process.exit(1);
fs.writeFileSync(${JSON.stringify(cwdLog)}, process.cwd());
console.log('1.2.3');
`,
    { mode: 0o755 }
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
  Object.defineProperty(agent, 'sessions', { value: { create: async () => session } })

  const response = await agent.newSession({ cwd: root, mcpServers: [] })

  assert.equal(readFileSync(cwdLog, 'utf-8'), realpathSync(root))
  assert.match(response._meta.piAcp.startupInfo ?? '', /pi v1\.2\.3/)
})
