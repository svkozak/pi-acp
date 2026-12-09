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

const messageText = (conn: FakeAgentSideConnection) =>
  conn.updates
    .map(u => u.update)
    .flatMap(u => (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text' ? [u.content.text] : []))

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

test('PiAcpSession: shows custom messages an extension asks pi to display', async () => {
  const { conn, proc } = newSession()
  const custom = (content: unknown, display: boolean) => ({
    type: 'message_end',
    message: { role: 'custom', customType: 'ping', content, display, timestamp: 0 }
  })
  proc.emit(custom('pong', true))
  proc.emit(
    custom(
      [
        { type: 'text', text: 'pong ' },
        { type: 'image', data: '', mimeType: 'image/png' },
        { type: 'text', text: 'again' }
      ],
      true
    )
  )
  proc.emit(custom('hidden', false))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(messageText(conn), ['\n\npong\n\n', '\n\npong again\n\n'])
})

test('PiAcpSession: shows extension errors, such as a failing extension command', async () => {
  const { conn, proc } = newSession()
  proc.emit({ type: 'extension_error', extensionPath: '/ext/deploy.ts', event: 'command', error: 'missing config' })
  await new Promise(resolve => setImmediate(resolve))
  const update = conn.updates.map(u => u.update).find(u => u.sessionUpdate === 'agent_message_chunk')
  assert.deepEqual(update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '\n\nExtension "/ext/deploy.ts" error: missing config\n\n' },
    _meta: { piAcp: { notify: { level: 'error' } } }
  })
})
