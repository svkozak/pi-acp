import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'

class FakeStore {
  get(_sessionId: string) {
    return { sessionId: 's1', cwd: '/tmp/project', sessionFile: '/tmp/s.jsonl', updatedAt: new Date().toISOString() }
  }
  upsert() {}
}

test('PiAcpAgent: loadSession replays toolResult as tool_call + tool_call_update', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          {
            role: 'toolResult',
            toolCallId: 'call_1',
            toolName: 'bash',
            args: { command: 'echo hello' },
            content: [{ type: 'text', text: 'hello from bash' }],
            isError: false
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)

    const updates = conn.updates.map(u => (u as any).update)

    const toolCall = updates.find(u => u?.sessionUpdate === 'tool_call')
    assert.ok(toolCall)
    assert.equal(toolCall.toolCallId, 'call_1')
    assert.equal(toolCall.title, 'echo hello')
    assert.equal(toolCall.kind, 'execute')
    assert.equal(toolCall.status, 'in_progress')
    assert.deepEqual(toolCall.content, [{ type: 'terminal', terminalId: 'call_1' }])
    assert.deepEqual(toolCall._meta, { terminal_info: { terminal_id: 'call_1', cwd: '/tmp/project' } })
    assert.equal(toolCall.rawOutput, undefined)

    const toolCallUpdate = updates.find(u => u?.sessionUpdate === 'tool_call_update')
    assert.ok(toolCallUpdate)
    assert.equal(toolCallUpdate.toolCallId, 'call_1')
    assert.equal(toolCallUpdate.status, 'completed')
    assert.deepEqual(toolCallUpdate._meta, {
      terminal_output: { terminal_id: 'call_1', data: 'hello from bash' },
      terminal_exit: { terminal_id: 'call_1', exit_code: 0, signal: null }
    })
    assert.equal(toolCallUpdate.rawOutput, undefined)
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: loadSession takes replayed tool arguments from the assistant toolCall with the same id', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'call_bash', name: 'bash', arguments: { command: 'ls -la' } },
              { type: 'toolCall', id: 'call_read', name: 'read', arguments: { path: 'README.md' } },
              { type: 'toolCall', id: 'call_slice', name: 'read', arguments: { path: 'README.md', offset: 40 } }
            ]
          },
          {
            role: 'toolResult',
            toolCallId: 'call_bash',
            toolName: 'bash',
            content: [{ type: 'text', text: 'x' }],
            isError: true
          },
          {
            role: 'toolResult',
            toolCallId: 'call_read',
            toolName: 'read',
            content: [{ type: 'text', text: 'y' }],
            isError: false
          },
          {
            role: 'toolResult',
            toolCallId: 'call_slice',
            toolName: 'read',
            content: [{ type: 'text', text: 'z' }],
            isError: false
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)

    const updates = conn.updates.map(u => u.update)
    const calls = updates.filter(u => u.sessionUpdate === 'tool_call')
    const results = updates.filter(u => u.sessionUpdate === 'tool_call_update')
    const bash = calls.find(u => u.toolCallId === 'call_bash')
    assert.ok(bash)
    assert.equal(bash.title, 'ls -la')
    assert.deepEqual(bash.rawInput, { command: 'ls -la' })
    assert.equal(bash.status, 'in_progress')
    const bashResult = results.find(u => u.toolCallId === 'call_bash')
    assert.equal(bashResult?.status, 'failed')
    assert.deepEqual(bashResult?._meta?.terminal_output, { terminal_id: 'call_bash', data: 'x' })
    const read = calls.find(u => u.toolCallId === 'call_read')
    assert.ok(read)
    assert.deepEqual(read.rawInput, { path: 'README.md' })
    assert.deepEqual(read.locations, [{ path: resolve('/tmp/project', 'README.md') }])
    assert.equal(read.status, 'in_progress')
    const readResult = results.find(u => u.toolCallId === 'call_read')
    assert.equal(readResult?.status, 'completed')
    assert.deepEqual(readResult?.content, [{ type: 'content', content: { type: 'text', text: 'y' } }])
    const slice = calls.find(u => u.toolCallId === 'call_slice')
    assert.ok(slice)
    assert.deepEqual(slice.locations, [{ path: resolve('/tmp/project', 'README.md'), line: 40 }])
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: loadSession replays custom messages an extension displayed, in order', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    getMessages: async () => ({
      messages: [
        { role: 'user', content: '/ping abc' },
        { role: 'custom', customType: 'ping', content: 'pong abc', display: true },
        { role: 'custom', customType: 'state', content: 'hidden', display: false },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] }
      ]
    }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] })

  const chunks = conn.updates
    .map(u => u.update)
    .flatMap(u =>
      (u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk') &&
      u.content.type === 'text'
        ? [`${u.sessionUpdate}:${u.content.text}`]
        : []
    )
  assert.deepEqual(chunks, [
    'user_message_chunk:/ping abc',
    'agent_message_chunk:\n\npong abc\n\n',
    'agent_message_chunk:done'
  ])
})

test('PiAcpAgent: a failed history replay closes the session rather than leaving it silent', async t => {
  t.mock.method(PiRpcProcess, 'spawn', async () => ({
    onEvent: () => () => {},
    dispose() {},
    getMessages: async () => {
      throw new Error('get_messages failed')
    },
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' })
  }))
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  Object.defineProperty(agent, 'store', { value: new FakeStore() })

  await assert.rejects(
    agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] }),
    /get_messages failed/
  )
  const sessions = Reflect.get(agent, 'sessions') as { maybeGet(id: string): unknown }
  assert.equal(sessions.maybeGet('s1'), undefined)
})

test('PiAcpAgent: loadSession replays thinking from an aborted assistant message', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          {
            role: 'assistant',
            stopReason: 'aborted',
            content: [{ type: 'thinking', thinking: 'Considering the', thinkingSignature: '' }]
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)

    const updates = conn.updates.map(u => (u as any).update)
    assert.deepEqual(
      updates.filter(u => u?.sessionUpdate === 'user_message_chunk' || u?.sessionUpdate === 'agent_thought_chunk'),
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the' } }
      ]
    )
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})
