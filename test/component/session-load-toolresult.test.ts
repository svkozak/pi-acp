import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'
import { PiRpcProcess, type PiRpcEvent } from '../../src/pi-rpc/process.js'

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
    assert.equal(read.title, 'read README.md')
    assert.deepEqual(read.rawInput, { path: 'README.md' })
    assert.deepEqual(read.locations, [{ path: resolve('/tmp/project', 'README.md') }])
    assert.equal(read.status, 'in_progress')
    const readResult = results.find(u => u.toolCallId === 'call_read')
    assert.equal(readResult?.status, 'completed')
    assert.deepEqual(readResult?.content, [{ type: 'content', content: { type: 'text', text: 'y' } }])
    const slice = calls.find(u => u.toolCallId === 'call_slice')
    assert.ok(slice)
    assert.equal(slice.title, 'read README.md (from line 40)')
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
    const replayed = updates.filter(
      u => u?.sessionUpdate === 'user_message_chunk' || u?.sessionUpdate === 'agent_thought_chunk'
    )
    assert.ok(replayed.every(u => typeof u.messageId === 'string' && u.messageId.length > 0))
    assert.notEqual(replayed[0].messageId, replayed[1].messageId, 'replayed messages keep distinct identities')
    assert.deepEqual(
      replayed.map(({ sessionUpdate, content }) => ({ sessionUpdate, content })),
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the' } }
      ]
    )
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: loadSession replay gives every saved message its own messageId', async () => {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'first question' }] },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Reasoning one', thinkingSignature: '' },
              { type: 'text', text: 'Answer one' }
            ]
          },
          { role: 'user', content: [{ type: 'text', text: 'second question' }] },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Reasoning two', thinkingSignature: '' },
              { type: 'text', text: 'Answer two' }
            ]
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

    const replayed = conn.updates
      .map(u => (u as any).update)
      .filter(
        u =>
          u?.sessionUpdate === 'user_message_chunk' ||
          u?.sessionUpdate === 'agent_message_chunk' ||
          u?.sessionUpdate === 'agent_thought_chunk'
      )
    assert.deepEqual(
      replayed.map(({ sessionUpdate, content }) => ({
        sessionUpdate,
        text: content.type === 'text' ? content.text : ''
      })),
      [
        { sessionUpdate: 'user_message_chunk', text: 'first question' },
        { sessionUpdate: 'agent_thought_chunk', text: 'Reasoning one' },
        { sessionUpdate: 'agent_message_chunk', text: 'Answer one' },
        { sessionUpdate: 'user_message_chunk', text: 'second question' },
        { sessionUpdate: 'agent_thought_chunk', text: 'Reasoning two' },
        { sessionUpdate: 'agent_message_chunk', text: 'Answer two' }
      ]
    )
    const ids = replayed.map(u => u.messageId)
    assert.ok(ids.every(id => typeof id === 'string' && id.length > 0))
    assert.notEqual(ids[0], ids[3], 'each saved user message gets its own id')
    assert.notEqual(ids[1], ids[4], 'each saved assistant message gets its own id')
    assert.equal(ids[1], ids[2], 'thinking and text of one assistant message share an id')
    assert.equal(ids[4], ids[5], 'thinking and text of one assistant message share an id')
    assert.notEqual(ids[0], ids[1], 'user and assistant messages never share an id')
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpAgent: replayed message ids are stable, match streaming, and are unique per session', async () => {
  const originalSpawn = PiRpcProcess.spawn
  const saved = { role: 'assistant', timestamp: 2000, content: [{ type: 'text', text: 'Answer' }] }
  const listeners: Array<(ev: PiRpcEvent) => void> = []
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: (listener: (ev: PiRpcEvent) => void) => {
        listeners.push(listener)
        return () => {}
      },
      dispose: () => {},
      getMessages: async () => ({
        messages: [
          { role: 'user', timestamp: 1000, content: 'queued one' },
          { role: 'user', timestamp: 1000, content: 'queued two' },
          saved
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
    const takeIds = () =>
      conn.updates
        .splice(0)
        .flatMap(({ update }) => ('messageId' in update && update.messageId ? [update.messageId] : []))
    const load = async (sessionId: string) => {
      await agent.loadSession({ sessionId, cwd: '/tmp/project', mcpServers: [] })
      return takeIds()
    }

    const first = await load('s1')
    assert.equal(first.length, 3)
    assert.equal(new Set(first).size, 3, 'messages with the same timestamp keep distinct ids')

    listeners.at(-1)!({ type: 'message_start', message: { ...saved, content: [] } })
    listeners.at(-1)!({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Answer' }
    })
    await new Promise(r => setTimeout(r, 0))
    assert.deepEqual(takeIds(), [first[2]], 'the id sent while streaming is the replayed one')

    assert.deepEqual(await load('s1'), first)

    const other = await load('s2')
    assert.ok(
      other.every(id => !first.includes(id)),
      'copies of a message in another session have other ids'
    )
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})
