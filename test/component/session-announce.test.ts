import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

test('PiAcpSession: holds output until the client knows the session, then sends startup info first', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  session.setStartupInfo('pi v1\n')
  // e.g. an extension's session_start message, sent before the session/new response.
  proc.emit({ type: 'message_end', message: { role: 'custom', customType: 'hi', content: 'welcome', display: true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(conn.updates.length, 0)

  session.announce()
  session.announce()
  await new Promise(resolve => setImmediate(resolve))
  const texts = conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text.trim()] : []
  )
  assert.deepEqual(texts, ['pi v1', 'welcome'])
})

test('PiAcpSession: held extension messages the replayed history showed are not sent again', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  const custom = (content: string, timestamp: number) => ({
    role: 'custom',
    customType: 'hi',
    content,
    display: true,
    timestamp
  })
  // pi stamps the saved copy a little after the live message.
  proc.emit({ type: 'message_end', message: custom('welcome', 100) })
  proc.emit({ type: 'extension_error', extensionPath: '/ext/a.ts', event: 'session_start', error: 'boom' })
  proc.emit({ type: 'message_end', message: custom('welcome', 200) })
  proc.emit({ type: 'message_end', message: custom('after the history read', 300) })
  session.announce([custom('welcome', 50), { role: 'user', content: 'hi' }, custom('welcome', 101)])
  await new Promise(resolve => setImmediate(resolve))
  const texts = conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text.trim()] : []
  )
  assert.deepEqual(texts, ['Extension "/ext/a.ts" error: boom', 'welcome', 'after the history read'])
})

test('PiAcpSession: RPC text widgets are scoped, ordered and not transcript content', async () => {
  const proc = new FakePiRpcProcess()
  const output: unknown[] = []
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: Object.assign(new FakeAgentSideConnection(), {
      notify: async (method: string, params: Record<string, unknown>) => {
        output.push({ method, params })
      },
      sessionUpdate: async () => {
        output.push('transcript')
      }
    }),
    announced: false
  })
  const widget = (widgetKey: string, widgetLines?: unknown, widgetPlacement?: string) =>
    proc.emit({ type: 'extension_ui_request', id: 'ui', method: 'setWidget', widgetKey, widgetLines, widgetPlacement })
  widget('a', ['first'])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(output, [])
  session.announce()
  widget('b', ['other'], 'belowEditor')
  widget('a', ['replacement'])
  widget('a', [false])
  widget('a')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    output,
    [
      { sessionId: 's1', key: 'a', lines: ['first'], placement: 'aboveEditor' },
      { sessionId: 's1', key: 'b', lines: ['other'], placement: 'belowEditor' },
      { sessionId: 's1', key: 'a', lines: ['replacement'], placement: 'aboveEditor' },
      { sessionId: 's1', key: 'a', lines: null, placement: 'aboveEditor' }
    ].map(params => ({ method: '_io.github.svkozak.pi-acp/widget', params }))
  )
  assert.deepEqual(proc.extensionUiResponses, [])
})

test('PiAcpSession: an extension dialog waits until the client knows the session', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  proc.emit({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Proceed?', message: 'ok?' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(conn.permissionRequests.length, 0)

  session.announce()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(conn.permissionRequests.length, 1)
})

test('PiAcpSession: an extension notification keeps its place among the output that follows it', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })
  proc.emit({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'Running checks', notifyType: 'info' })
  proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'after' } })
  // Streamed text is batched for up to 250 ms.
  await new Promise(resolve => setTimeout(resolve, 270))
  const texts = conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text] : []
  )
  assert.deepEqual(texts, ['Running checks', 'after'])
})

test('PiAcpSession: a notification sent while the session starts keeps its place in the held output', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  proc.emit({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'Indexing', notifyType: 'info' })
  proc.emit({
    type: 'message_end',
    message: { role: 'custom', customType: 'hi', content: 'Ready', display: true, timestamp: 1 }
  })
  await new Promise(resolve => setImmediate(resolve))
  session.announce()
  await new Promise(resolve => setImmediate(resolve))
  const texts = conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text.trim()] : []
  )
  assert.deepEqual(texts, ['Indexing', 'Ready'])
})

test('PiAcpSession: a prompt waiting for the session to be announced rejects when it closes', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  const waiting = session.prompt('hello')
  await new Promise(resolve => setImmediate(resolve))
  session.dispose()
  await assert.rejects(waiting, /Invalid params/)
  assert.equal(proc.prompts.length, 0)
})

test('PiAcpSession: a prompt cancelled while waiting for the session to be announced never reaches pi', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  const waiting = session.prompt('hello')
  await new Promise(resolve => setImmediate(resolve))
  await session.cancel()
  session.announce()
  assert.equal(await waiting, 'cancelled')
  assert.equal(proc.prompts.length, 0)
})

test('PiAcpSession: text still being batched when the session is announced follows the startup info', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: false
  })
  session.setStartupInfo('pi v1\n')
  for (const delta of ['one ', 'two ', 'three']) {
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
  }
  session.announce()
  await new Promise(resolve => setImmediate(resolve))
  const texts = conn.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text] : []
  )
  assert.deepEqual(texts, ['pi v1\n', 'one ', 'two three'])
})
