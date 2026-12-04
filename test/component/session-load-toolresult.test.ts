import test from 'node:test'
import assert from 'node:assert/strict'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'

class FakeStore {
  get(_sessionId: string) {
    return { sessionId: 's1', cwd: '/tmp/project', sessionFile: '/tmp/s.jsonl', updatedAt: new Date().toISOString() }
  }
  upsert() {}
}

// Mirrors the shape pi persists: arguments live on the assistant `toolCall` block,
// while `toolResult` messages only reference them by `toolCallId`.
const SESSION_MESSAGES = [
  { role: 'user', content: [{ type: 'text', text: 'inspect and write' }] },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Running the command.' },
      { type: 'toolCall', id: 'call_bash', name: 'bash', arguments: { command: 'echo hello', timeout: 30 } },
      { type: 'toolCall', id: 'call_write', name: 'write', arguments: { path: 'out.txt', content: 'hi' } },
      { type: 'toolCall', id: 'call_orphan', name: 'read', arguments: { path: 'missing.txt' } }
    ]
  },
  {
    role: 'toolResult',
    toolCallId: 'call_bash',
    toolName: 'bash',
    content: [{ type: 'text', text: 'hello from bash' }],
    isError: false
  },
  {
    role: 'toolResult',
    toolCallId: 'call_write',
    toolName: 'write',
    content: [{ type: 'text', text: 'Successfully wrote to out.txt' }],
    isError: false
  },
  {
    // No matching toolCall block (e.g. truncated history): must not crash or invent arguments.
    role: 'toolResult',
    toolCallId: 'call_unknown',
    toolName: 'bash',
    content: [{ type: 'text', text: 'orphan output' }],
    isError: true
  }
]

function withMessages(messages: unknown[]) {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    return {
      onEvent: () => () => {},
      getMessages: async () => ({ messages }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    } as any
  }
  return () => {
    PiRpcProcess.spawn = originalSpawn
  }
}

async function replay(messages: unknown[]) {
  const restore = withMessages(messages)
  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as any).store = new FakeStore()

    await agent.loadSession({ sessionId: 's1', cwd: '/tmp/project', mcpServers: [] } as any)
    return conn.updates.map(u => (u as any).update)
  } finally {
    restore()
  }
}

test('PiAcpAgent: loadSession replays tool calls with the arguments of their assistant toolCall block', async () => {
  const updates = await replay(SESSION_MESSAGES)

  const bash = updates.find(u => u?.sessionUpdate === 'tool_call' && u.toolCallId === 'call_bash')
  assert.ok(bash)
  assert.equal(bash.title, 'echo hello')
  assert.equal(bash.kind, 'execute')
  assert.deepEqual(bash.rawInput, { command: 'echo hello', timeout: 30 })
  assert.deepEqual(bash.content, [{ type: 'terminal', terminalId: 'call_bash' }])
  assert.deepEqual(bash._meta, { terminal_info: { terminal_id: 'call_bash', cwd: '/tmp/project' } })
  assert.equal(bash.rawOutput, undefined)

  const bashUpdate = updates.find(u => u?.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call_bash')
  assert.ok(bashUpdate)
  assert.equal(bashUpdate.status, 'completed')
  assert.deepEqual(bashUpdate._meta, {
    terminal_output: { terminal_id: 'call_bash', data: 'hello from bash' },
    terminal_exit: { terminal_id: 'call_bash', exit_code: 0, signal: null }
  })
  assert.equal(bashUpdate.rawOutput, undefined)

  const write = updates.find(u => u?.sessionUpdate === 'tool_call' && u.toolCallId === 'call_write')
  assert.ok(write)
  assert.equal(write.title, 'write')
  assert.equal(write.kind, 'edit')
  assert.deepEqual(write.rawInput, { path: 'out.txt', content: 'hi' })
  assert.deepEqual(write.rawOutput, SESSION_MESSAGES[3])

  // Text blocks are still replayed as assistant output.
  const text = updates.filter(u => u?.sessionUpdate === 'agent_message_chunk').map(u => u.content.text)
  assert.deepEqual(text, ['Running the command.'])
})

test('PiAcpAgent: loadSession keeps the fallbacks when arguments are unavailable', async () => {
  const updates = await replay([
    ...SESSION_MESSAGES,
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_noargs', name: 'bash' }]
    },
    {
      role: 'toolResult',
      toolCallId: 'call_noargs',
      toolName: 'bash',
      content: [{ type: 'text', text: 'no args output' }],
      isError: false
    },
    {
      // No matching toolCall block (e.g. truncated history): must not crash or invent arguments.
      role: 'toolResult',
      toolCallId: 'call_read',
      toolName: 'read',
      content: [{ type: 'text', text: 'body' }],
      isError: false
    }
  ])

  // toolCall block without arguments → bare tool name, no rawInput key.
  const noArgs = updates.find(u => u?.sessionUpdate === 'tool_call' && u.toolCallId === 'call_noargs')
  assert.ok(noArgs)
  assert.equal(noArgs.title, 'bash')
  assert.equal(noArgs.rawInput, undefined)

  // No toolResult without a toolCall block → previous behaviour preserved.
  const orphan = updates.find(u => u?.sessionUpdate === 'tool_call' && u.toolCallId === 'call_unknown')
  assert.ok(orphan)
  assert.equal(orphan.title, 'bash')
  assert.equal(orphan.rawInput, undefined)

  const read = updates.find(u => u?.sessionUpdate === 'tool_call' && u.toolCallId === 'call_read')
  assert.ok(read)
  assert.equal(read.title, 'read')
  assert.equal(read.rawInput, null)
  assert.equal(read.rawOutput.role, 'toolResult')
})
