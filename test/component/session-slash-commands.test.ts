import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function newSession() {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })
  return { conn, proc, session }
}

test('PiAcpSession: sends slash commands to pi unexpanded, since pi expands them', async () => {
  const { proc, session } = newSession()
  const p = session.prompt('/review "src/a b.ts" now')
  for (const type of ['agent_start', 'turn_end', 'agent_end', 'agent_settled']) proc.emit({ type })
  assert.equal(await p, 'end_turn')
  assert.deepEqual(
    proc.prompts.map(x => x.message),
    ['/review "src/a b.ts" now']
  )
})
