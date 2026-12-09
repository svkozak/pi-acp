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

test('PiAcpSession: shows extension errors, naming a failed command or skill', async () => {
  const { conn, proc } = newSession()
  const error = (event: string, extensionPath: string) =>
    proc.emit({ type: 'extension_error', extensionPath, event, error: 'boom' })
  error('command', 'command:deploy')
  error('skill_expansion', '/skills/foo/SKILL.md')
  error('tool_call', '/ext/guard.ts')
  await new Promise(resolve => setImmediate(resolve))
  const updates = conn.updates.map(u => u.update)
  assert.deepEqual(
    updates.map(u =>
      u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text' ? u.content.text.trim() : ''
    ),
    [
      '/deploy failed: boom',
      'Skill "/skills/foo/SKILL.md" could not be loaded: boom',
      'Extension "/ext/guard.ts" error: boom'
    ]
  )
  assert.ok(updates.every(u => u.sessionUpdate === 'agent_message_chunk' && u._meta?.piAcp))
})

test('PiAcpSession: a prompt waits for a run pi started on its own, such as an extension command', async () => {
  const { proc, session } = newSession()
  // e.g. an extension command's sendUserMessage, which starts after the command reported `handled`.
  proc.emit({ type: 'agent_start' })
  const next = session.prompt('hello')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(proc.prompts.length, 0)

  proc.emit({ type: 'agent_settled' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    proc.prompts.map(p => p.message),
    ['hello']
  )
  for (const type of ['agent_start', 'agent_settled']) proc.emit({ type })
  assert.equal(await next, 'end_turn')
})

test('PiAcpSession: a run pi starts while the previous turn settles also delays the next prompt', async () => {
  const { proc, session } = newSession()
  const first = session.prompt('one')
  const second = session.prompt('two')
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'agent_settled' })
  // e.g. an extension's agent_settled hook calling sendUserMessage, before 'one' finished settling.
  proc.emit({ type: 'agent_start' })
  assert.equal(await first, 'end_turn')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    proc.prompts.map(p => p.message),
    ['one']
  )

  proc.emit({ type: 'agent_settled' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    proc.prompts.map(p => p.message),
    ['one', 'two']
  )
  for (const type of ['agent_start', 'agent_settled']) proc.emit({ type })
  assert.equal(await second, 'end_turn')
})
