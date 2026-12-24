import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function fakePi(t: TestContext, script: string) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-startup-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const fixture = join(root, 'fake-pi.cjs')
  writeFileSync(fixture, script)
  const isWindows = process.platform === 'win32'
  const command = join(root, isWindows ? 'pi.cmd' : 'pi')
  writeFileSync(
    command,
    isWindows
      ? `@"${process.execPath}" "${fixture}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`
  )
  chmodSync(command, 0o755)
  return { root, command }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('a pi that never finishes starting is stopped and reported', async t => {
  const { root, command } = fakePi(
    t,
    "require('node:fs').writeFileSync(__dirname + '/pid', String(process.pid)); setTimeout(() => {}, 5000)"
  )
  await assert.rejects(PiRpcProcess.spawn({ cwd: root, piCommand: command, startupTimeoutMs: 1500 }), {
    name: 'PiRpcSpawnError',
    message: /did not finish starting within 1.5 seconds/
  })

  // Stopping a Windows cmd launcher does not stop the process it started.
  if (process.platform === 'win32') return
  const pid = Number(readFileSync(join(root, 'pid'), 'utf8'))
  for (let i = 0; i < 50 && isRunning(pid); i++) await delay(20)
  assert.equal(isRunning(pid), false)
})

test('a pi that exits during startup for lack of credentials asks the client to sign in', async t => {
  const { root, command } = fakePi(t, "console.error('API key not configured'); process.exitCode = 1")
  const previous = process.env.PI_ACP_PI_COMMAND
  process.env.PI_ACP_PI_COMMAND = command
  t.after(() => {
    if (previous === undefined) delete process.env.PI_ACP_PI_COMMAND
    else process.env.PI_ACP_PI_COMMAND = previous
  })

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  t.after(() => agent.dispose())
  await assert.rejects(agent.newSession({ cwd: root, mcpServers: [] }), { code: -32000 })
})
