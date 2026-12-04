import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import {
  preserveSubagentsCapabilityStream,
  type SubagentSessionMessageUpdate,
  type SubagentSessionUpdate
} from '../../src/acp/subagents.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

type TextChunkUpdate = { sessionUpdate?: string; content?: { text?: string } }

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('Timed out waiting for condition')
}

function createTestSession(opts: { sessionId: string; supportsSubagents?: boolean; subagentPollIntervalMs?: number }) {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: opts.sessionId,
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsSubagents: opts.supportsSubagents,
    subagentPollIntervalMs: opts.subagentPollIntervalMs
  })
  return { proc, conn, session }
}

function subagentUpdates(conn: FakeAgentSideConnection, parentSessionId?: string): SubagentSessionUpdate[] {
  return conn.updates
    .filter(
      u =>
        (!parentSessionId || u.sessionId === parentSessionId) &&
        (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update'
    )
    .map(u => u.update as unknown as SubagentSessionUpdate)
}

function hasChildChunk(
  conn: FakeAgentSideConnection,
  childSessionId: string,
  kind: 'agent_message_chunk',
  text?: string
): boolean {
  return conn.updates.some(u => {
    if (u.sessionId !== childSessionId) return false
    const update = u.update as unknown as TextChunkUpdate
    return update.sessionUpdate === kind && (text === undefined || update.content?.text === text)
  })
}

function hasChildSessionMessage(
  conn: FakeAgentSideConnection,
  childSessionId: string,
  opts: { text?: string; senderSessionId?: string } = {}
): boolean {
  return conn.updates.some(u => {
    if (u.sessionId !== childSessionId) return false
    const update = u.update as unknown as Partial<SubagentSessionMessageUpdate>
    if (update.sessionUpdate !== 'session_message' || !update.messageId) return false
    if (opts.senderSessionId !== undefined && update.senderSessionId !== opts.senderSessionId) return false
    if (update.recipientSessionId !== childSessionId) return false
    if (opts.text !== undefined) {
      return Boolean(update.content?.some(block => block.type === 'text' && block.text === opts.text))
    }
    return true
  })
}

function makeMockRpc(messages: unknown[]) {
  return async () => ({
    onEvent: () => () => {},
    dispose: () => {},
    getMessages: async () => ({ messages }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' }),
    getCommands: async () => ({ commands: [] })
  })
}

function makeFakeStore(sessionId: string) {
  return {
    get: () => ({
      sessionId,
      cwd: '/tmp/project',
      sessionFile: '/tmp/parent.jsonl',
      updatedAt: new Date().toISOString()
    }),
    upsert: () => {}
  }
}

test('PiAcpSession: does not emit subagent_update when supportsSubagents is disabled', async () => {
  const { proc, conn, session } = createTestSession({ sessionId: 'parent-1' })

  try {
    const turn = session.prompt('run a subagent')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-1',
      toolName: 'subagent',
      args: { agent: 'scout', task: 'check' }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Done' }],
        details: {
          mode: 'single',
          results: [{ index: 0, agent: 'scout', task: 'check', finalOutput: 'All good', exitCode: 0 }]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    assert.equal(subagentUpdates(conn).length, 0)
    assert.ok(conn.updates.every(u => u.sessionId === 'parent-1'))
  } finally {
    session.dispose()
  }
})

test('PiAcpSession: streams foreground subagent child transcript live and transitions to idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-fg-subagent-'))
  const childSessionFile = join(dir, 'child.jsonl')
  const { proc, conn, session } = createTestSession({
    sessionId: 'parent-fg',
    supportsSubagents: true,
    subagentPollIntervalMs: 20
  })

  try {
    writeFileSync(
      childSessionFile,
      [
        JSON.stringify({ type: 'session', cwd: '/tmp/project' }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'Audit login' } })
      ].join('\n') + '\n'
    )

    const turn = session.prompt('audit login')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-fg',
      toolName: 'subagent',
      args: { agent: 'scout', task: 'Audit login' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-fg',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'running...' }],
        details: {
          mode: 'single',
          progress: [
            { index: 0, agent: 'scout', task: 'Audit login', sessionFile: childSessionFile, status: 'running' }
          ]
        }
      }
    })

    const childSessionId = 'subagent:tc-fg:0'
    await waitFor(() =>
      hasChildSessionMessage(conn, childSessionId, { text: 'Audit login', senderSessionId: 'parent-fg' })
    )

    appendFileSync(
      childSessionFile,
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Checked auth.ts' }] }
      }) + '\n'
    )
    await waitFor(() => hasChildChunk(conn, childSessionId, 'agent_message_chunk', 'Checked auth.ts'))

    appendFileSync(
      childSessionFile,
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'No issues found.' }] }
      }) + '\n'
    )
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-fg',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'No issues found.' }],
        details: {
          mode: 'single',
          results: [
            {
              index: 0,
              agent: 'scout',
              task: 'Audit login',
              sessionFile: childSessionFile,
              exitCode: 0,
              finalOutput: 'No issues found.'
            }
          ]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    const parentUpdates = subagentUpdates(conn, 'parent-fg')
    assert.ok(parentUpdates.length >= 2)
    assert.equal(parentUpdates[0].sessionId, childSessionId)
    assert.equal(parentUpdates[0].title, 'Audit login')
    assert.equal(parentUpdates[0].description, 'scout')
    assert.deepEqual(parentUpdates[0].state, { state: 'running' })
    assert.deepEqual(parentUpdates.at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })

    // Verify final child transcript update arrived before the idle transition.
    let lastChildMsgIndex = -1
    let idleIndex = -1
    for (let i = 0; i < conn.updates.length; i += 1) {
      const u = conn.updates[i]
      if (u.sessionId === childSessionId && (u.update as TextChunkUpdate).sessionUpdate === 'agent_message_chunk') {
        lastChildMsgIndex = i
      }
      if (
        u.sessionId === 'parent-fg' &&
        (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update' &&
        (u.update as unknown as SubagentSessionUpdate).state?.state === 'idle'
      ) {
        idleIndex = i
      }
    }
    assert.ok(lastChildMsgIndex >= 0 && idleIndex > lastChildMsgIndex)
  } finally {
    session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAcpSession: supports multi-child workflows, fallback transcripts, management filtering, and cancellation', async () => {
  const { proc, conn, session } = createTestSession({ sessionId: 'parent-multi', supportsSubagents: true })

  try {
    // 1) Management action (status) must be ignored even when workflowChildren is present.
    const turn1 = session.prompt('check status')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-status',
      toolName: 'subagent',
      args: { action: 'status', runId: 'r1' }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-status',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'status' }],
        details: {
          mode: 'single',
          workflowChildren: { children: [{ childId: 'c1', agent: 'worker', state: 'completed' }] }
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn1
    assert.equal(subagentUpdates(conn).length, 0)

    // 2) Multi-child workflow without sessionFile falls back to task/finalOutput and announces running before idle.
    const turn2 = session.prompt('run workflow')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-wf',
      toolName: 'subagent',
      args: {
        tasks: [
          { agent: 'scout', task: 'Step A' },
          { agent: 'worker', task: 'Step B' }
        ]
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-wf',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'done' }],
        details: {
          mode: 'parallel',
          results: [
            { index: 0, workflowKey: 'step-a', agent: 'scout', task: 'Step A', finalOutput: 'Result A', exitCode: 0 },
            { index: 1, workflowKey: 'step-b', agent: 'worker', task: 'Step B', finalOutput: 'Result B', exitCode: 0 }
          ]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn2

    for (const [childId, expectedTask, expectedText] of [
      ['subagent:tc-wf:0', 'Step A', 'Result A'],
      ['subagent:tc-wf:1', 'Step B', 'Result B']
    ] as const) {
      assert.ok(hasChildSessionMessage(conn, childId, { text: expectedTask, senderSessionId: 'parent-multi' }))
      const announceIdx = conn.updates.findIndex(
        u =>
          u.sessionId === 'parent-multi' &&
          (u.update as unknown as SubagentSessionUpdate).sessionUpdate === 'subagent_update' &&
          (u.update as unknown as SubagentSessionUpdate).sessionId === childId &&
          (u.update as unknown as SubagentSessionUpdate).state?.state === 'running'
      )
      const outputIdx = conn.updates.findIndex(
        u =>
          u.sessionId === childId &&
          (u.update as TextChunkUpdate).sessionUpdate === 'agent_message_chunk' &&
          (u.update as TextChunkUpdate).content?.text === expectedText
      )
      const idleIdx = conn.updates.findIndex(
        u =>
          u.sessionId === 'parent-multi' &&
          (u.update as unknown as SubagentSessionUpdate).sessionUpdate === 'subagent_update' &&
          (u.update as unknown as SubagentSessionUpdate).sessionId === childId &&
          (u.update as unknown as SubagentSessionUpdate).state?.state === 'idle'
      )
      assert.ok(announceIdx >= 0 && outputIdx > announceIdx && idleIdx > outputIdx)
    }

    // 3) Parent cancel marks active foreground subagent idle with stopReason: 'cancelled'.
    const turn3 = session.prompt('cancel me')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-cancel',
      toolName: 'subagent',
      args: { agent: 'worker', task: 'Long task' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-cancel',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'working' }],
        details: { mode: 'single', progress: [{ index: 0, agent: 'worker', task: 'Long task', status: 'running' }] }
      }
    })
    await session.cancel()
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-cancel',
      toolName: 'subagent',
      isError: true,
      result: { content: [{ type: 'text', text: 'aborted' }] }
    })
    proc.emit({ type: 'agent_settled' })
    assert.equal(await turn3, 'cancelled')

    const cancelUpdate = subagentUpdates(conn, 'parent-multi')
      .filter(u => u.sessionId === 'subagent:tc-cancel:0')
      .at(-1)
    assert.deepEqual(cancelUpdate?.state, { state: 'idle', stopReason: 'cancelled' })
  } finally {
    session.dispose()
  }
})

test('PiAcpSession: watches async subagent status.json after tool_execution_end until completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-async-subagent-'))
  const childSessionFile = join(dir, 'async-child.jsonl')
  const { proc, conn, session } = createTestSession({
    sessionId: 'parent-async',
    supportsSubagents: true,
    subagentPollIntervalMs: 20
  })

  try {
    writeFileSync(
      childSessionFile,
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'Background job' } }) + '\n'
    )
    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({
        state: 'running',
        steps: [
          {
            childId: 'bg-1',
            agent: 'worker',
            description: 'Background job',
            sessionFile: childSessionFile,
            status: 'running'
          }
        ]
      })
    )

    const turn = session.prompt('start async job')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-async',
      toolName: 'subagent',
      args: { agent: 'worker', task: 'Background job', async: true }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-async',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Started async run' }],
        details: { mode: 'single', asyncId: 'run-1', asyncDir: dir, results: [] }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    const childSessionId = 'subagent:tc-async:0'
    await waitFor(() =>
      hasChildSessionMessage(conn, childSessionId, { text: 'Background job', senderSessionId: 'parent-async' })
    )
    assert.equal(
      subagentUpdates(conn, 'parent-async').some(u => u.state?.state === 'idle'),
      false
    )

    appendFileSync(
      childSessionFile,
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Background finished' }] }
      }) + '\n'
    )
    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({
        state: 'complete',
        steps: [
          {
            childId: 'bg-1',
            agent: 'worker',
            description: 'Background job',
            sessionFile: childSessionFile,
            status: 'complete'
          }
        ]
      })
    )

    await waitFor(() =>
      subagentUpdates(conn, 'parent-async').some(u => u.sessionId === childSessionId && u.state?.state === 'idle')
    )
    assert.ok(hasChildChunk(conn, childSessionId, 'agent_message_chunk', 'Background finished'))
  } finally {
    session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAcpAgent: loadSession replays completed and active async subagents only when client supports subagents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-load-subagent-'))
  const completedChildFile = join(dir, 'completed.jsonl')
  const activeAsyncDir = join(dir, 'async-active')
  const activeChildFile = join(dir, 'active.jsonl')
  const originalSpawn = PiRpcProcess.spawn

  const runLoad = async (advertiseSubagents: boolean) => {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as unknown as { store: unknown }).store = makeFakeStore('s-load')

    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: advertiseSubagents ? { subagents: {} } : {}
    } as never)
    await agent.loadSession({ sessionId: 's-load', cwd: '/tmp/project', mcpServers: [] } as never)
    return { agent, conn }
  }

  try {
    writeFileSync(
      completedChildFile,
      [
        JSON.stringify({ type: 'session', cwd: '/tmp/project' }),
        JSON.stringify({ type: 'session_info', name: 'Completed Scout' }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'Find bug' } }),
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Bug in x.ts' }] }
        })
      ].join('\n') + '\n'
    )

    mkdirSync(activeAsyncDir, { recursive: true })
    writeFileSync(
      activeChildFile,
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'Run long tests' } }) + '\n'
    )
    writeFileSync(
      join(activeAsyncDir, 'status.json'),
      JSON.stringify({
        state: 'running',
        steps: [
          {
            childId: 'bg-live',
            agent: 'tester',
            description: 'Run long tests',
            sessionFile: activeChildFile,
            status: 'running'
          }
        ]
      })
    )
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = makeMockRpc([
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-done', name: 'subagent', arguments: { agent: 'scout', task: 'Find bug' } },
          { type: 'toolCall', id: 'tc-mgmt', name: 'subagent', arguments: { action: 'status', runId: 'r1' } },
          {
            type: 'toolCall',
            id: 'tc-live',
            name: 'subagent',
            arguments: { agent: 'tester', task: 'Run long tests', async: true }
          }
        ]
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-done',
        toolName: 'subagent',
        isError: false,
        content: [{ type: 'text', text: 'Bug in x.ts' }],
        details: {
          mode: 'single',
          results: [{ index: 0, agent: 'scout', task: 'Find bug', sessionFile: completedChildFile, exitCode: 0 }]
        }
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-mgmt',
        toolName: 'subagent',
        isError: false,
        content: [{ type: 'text', text: 'status ok' }],
        details: {
          mode: 'single',
          workflowChildren: { children: [{ childId: 'should-skip', agent: 'scout', state: 'completed' }] }
        }
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-live',
        toolName: 'subagent',
        isError: false,
        content: [{ type: 'text', text: 'Started async' }],
        details: { mode: 'single', asyncDir: activeAsyncDir, results: [] }
      }
    ])

    const disabled = await runLoad(false)
    try {
      assert.equal(subagentUpdates(disabled.conn).length, 0)
    } finally {
      disabled.agent.dispose()
    }

    const enabled = await runLoad(true)
    try {
      const doneAnnounce = subagentUpdates(enabled.conn, 's-load').find(u => u.sessionId === 'subagent:tc-done:0')
      assert.ok(doneAnnounce)
      assert.equal(doneAnnounce.title, 'Completed Scout')
      assert.equal(doneAnnounce.state, undefined)
      assert.ok(
        hasChildSessionMessage(enabled.conn, 'subagent:tc-done:0', { text: 'Find bug', senderSessionId: 's-load' })
      )
      assert.ok(hasChildChunk(enabled.conn, 'subagent:tc-done:0', 'agent_message_chunk', 'Bug in x.ts'))
      assert.equal(
        subagentUpdates(enabled.conn).some(u => u.sessionId.startsWith('subagent:tc-mgmt:')),
        false
      )

      const liveChildId = 'subagent:tc-live:0'
      await waitFor(() =>
        subagentUpdates(enabled.conn, 's-load').some(u => u.sessionId === liveChildId && u.state?.state === 'running')
      )

      appendFileSync(
        activeChildFile,
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'All tests green' }] }
        }) + '\n'
      )
      writeFileSync(
        join(activeAsyncDir, 'status.json'),
        JSON.stringify({
          state: 'complete',
          steps: [
            {
              childId: 'bg-live',
              agent: 'tester',
              description: 'Run long tests',
              sessionFile: activeChildFile,
              status: 'complete'
            }
          ]
        })
      )

      await waitFor(() =>
        subagentUpdates(enabled.conn, 's-load').some(u => u.sessionId === liveChildId && u.state?.state === 'idle')
      )
      assert.ok(hasChildChunk(enabled.conn, liveChildId, 'agent_message_chunk', 'All tests green'))
    } finally {
      enabled.agent.dispose()
    }
  } finally {
    PiRpcProcess.spawn = originalSpawn
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AgentSideConnection: preserveSubagentsCapabilityStream preserves clientCapabilities.subagents and rejects spoofed _meta', async () => {
  const originalSpawn = PiRpcProcess.spawn

  const runHandshake = async (clientCapabilities: Record<string, unknown>) => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let incomingController!: ReadableStreamDefaultController<Uint8Array>
    const incoming = new ReadableStream<Uint8Array>({
      start(controller) {
        incomingController = controller
      }
    })

    let outBuffer = ''
    const outgoingMessages: Array<Record<string, unknown>> = []
    const outgoing = new WritableStream<Uint8Array>({
      write(chunk) {
        outBuffer += decoder.decode(chunk, { stream: true })
        const lines = outBuffer.split('\n')
        outBuffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim()) outgoingMessages.push(JSON.parse(line) as Record<string, unknown>)
        }
      }
    })

    let createdAgent: PiAcpAgent | undefined
    const stream = preserveSubagentsCapabilityStream(ndJsonStream(outgoing, incoming))
    new AgentSideConnection(conn => {
      createdAgent = new PiAcpAgent(conn)
      ;(createdAgent as unknown as { store: unknown }).store = makeFakeStore('s-wire')
      return createdAgent
    }, stream)

    const send = (payload: Record<string, unknown>) => {
      incomingController.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`))
    }

    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities } })
      await waitFor(() => outgoingMessages.some(m => m.id === 1))

      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/load',
        params: { sessionId: 's-wire', cwd: '/tmp/project', mcpServers: [] }
      })
      await waitFor(() => outgoingMessages.some(m => m.id === 2))
      return { initResp: outgoingMessages.find(m => m.id === 1), outgoingMessages }
    } finally {
      try {
        incomingController.close()
      } catch {
        // ignore
      }
      createdAgent?.dispose()
    }
  }

  try {
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = makeMockRpc([
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc-wire', name: 'subagent', arguments: { agent: 'scout', task: 'Ping' } }]
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-wire',
        toolName: 'subagent',
        isError: false,
        content: [{ type: 'text', text: 'Pong' }],
        details: {
          mode: 'single',
          results: [{ index: 0, agent: 'scout', task: 'Ping', finalOutput: 'Pong', exitCode: 0 }]
        }
      }
    ])

    const hasSubagentWireUpdate = (messages: Array<Record<string, unknown>>, childSessionId?: string) =>
      messages.some(m => {
        if (m.method !== 'session/update') return false
        const update = (m.params as { update?: SubagentSessionUpdate } | undefined)?.update
        return update?.sessionUpdate === 'subagent_update' && (!childSessionId || update.sessionId === childSessionId)
      })

    const enabled = await runHandshake({ subagents: {}, _meta: { 'terminal-auth': true } })
    const authMethods = (enabled.initResp?.result as { authMethods?: Array<{ _meta?: Record<string, unknown> }> })
      ?.authMethods
    assert.ok(authMethods?.some(m => Boolean(m._meta?.['terminal-auth'])))
    assert.ok(hasSubagentWireUpdate(enabled.outgoingMessages, 'subagent:tc-wire:0'))
    assert.ok(
      enabled.outgoingMessages.some(m => {
        if (m.method !== 'session/update') return false
        const params = m.params as { sessionId?: string; update?: Partial<SubagentSessionMessageUpdate> } | undefined
        return (
          params?.sessionId === 'subagent:tc-wire:0' &&
          params.update?.sessionUpdate === 'session_message' &&
          params.update.senderSessionId === 's-wire'
        )
      })
    )

    const spoofed = await runHandshake({ _meta: { __piAcpSubagentsCapability: {} } })
    assert.equal(hasSubagentWireUpdate(spoofed.outgoingMessages), false)
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpSession: failed async launch transitions running children to error idle and does not keep watching asyncDir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-async-err-'))
  const { proc, conn, session } = createTestSession({
    sessionId: 'parent-async-err',
    supportsSubagents: true,
    subagentPollIntervalMs: 20
  })

  try {
    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({
        state: 'running',
        steps: [{ childId: 'bg-err', agent: 'worker', description: 'Background job', status: 'running' }]
      })
    )

    const turn = session.prompt('start failing async job')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-async-err',
      toolName: 'subagent',
      args: { agent: 'worker', task: 'Background job', async: true }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-async-err',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'launching...' }],
        details: {
          mode: 'single',
          progress: [{ index: 0, agent: 'worker', task: 'Background job', status: 'running' }]
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-async-err',
      toolName: 'subagent',
      isError: true,
      result: {
        content: [{ type: 'text', text: 'Failed to launch async worker' }],
        details: { mode: 'single', asyncDir: dir, results: [] }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    const finalUpdate = subagentUpdates(conn, 'parent-async-err').at(-1)
    assert.equal(finalUpdate?.sessionId, 'subagent:tc-async-err:0')
    assert.deepEqual(finalUpdate?.state, { state: 'idle', stopReason: 'error' })

    const countAfterEnd = conn.updates.length
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(conn.updates.length, countAfterEnd)
  } finally {
    session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAcpSession: keeps child IDs consistent across workflowChildren-only progress, final indexed results, and loadSession replay', async () => {
  const originalSpawn = PiRpcProcess.spawn
  const { proc, conn, session } = createTestSession({ sessionId: 'parent-alias', supportsSubagents: true })
  const finalResult = {
    content: [{ type: 'text', text: 'Result A' }],
    details: {
      mode: 'parallel',
      results: [
        { index: 0, workflowKey: 'step-a', agent: 'scout', task: 'Step A', finalOutput: 'Result A', exitCode: 0 }
      ]
    }
  }
  const wfOnlyResult = {
    content: [{ type: 'text', text: 'Audit ok' }],
    details: {
      mode: 'single',
      results: [
        {
          index: 0,
          workflowKey: 'audit',
          agent: 'scout',
          task: 'Audit',
          sessionFile: '/tmp/audit-child.jsonl',
          finalOutput: 'Audit ok',
          exitCode: 0
        }
      ]
    }
  }

  try {
    // 1) Progress index -> final workflowKey
    const turn1 = session.prompt('run keyed step')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-alias',
      toolName: 'subagent',
      args: { agent: 'scout', task: 'Step A' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-alias',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'working...' }],
        details: { mode: 'parallel', progress: [{ index: 0, agent: 'scout', task: 'Step A', status: 'running' }] }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-alias',
      toolName: 'subagent',
      isError: false,
      result: finalResult
    })
    proc.emit({ type: 'agent_settled' })
    await turn1

    // 2) workflowChildren-only initial progress with childId: 'audit' -> final indexed result
    const turn2 = session.prompt('run workflowChildren step')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-wf-only',
      toolName: 'subagent',
      args: { agent: 'scout', task: 'Audit' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-wf-only',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'auditing...' }],
        details: {
          mode: 'single',
          workflowChildren: {
            children: [{ childId: 'audit', agent: 'scout', sessionFile: '/tmp/audit-child.jsonl', state: 'running' }]
          }
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-wf-only',
      toolName: 'subagent',
      isError: false,
      result: wfOnlyResult
    })
    proc.emit({ type: 'agent_settled' })
    await turn2

    const liveIds = [...new Set(subagentUpdates(conn, 'parent-alias').map(u => u.sessionId))]
    assert.deepEqual(liveIds, ['subagent:tc-alias:0', 'subagent:tc-wf-only:0'])
    assert.ok(hasChildChunk(conn, 'subagent:tc-alias:0', 'agent_message_chunk', 'Result A'))
    assert.ok(hasChildChunk(conn, 'subagent:tc-wf-only:0', 'agent_message_chunk', 'Audit ok'))

    // Replaying both completed toolResults via loadSession must produce the exact same child session IDs.
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = makeMockRpc([
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-alias', name: 'subagent', arguments: { agent: 'scout', task: 'Step A' } },
          { type: 'toolCall', id: 'tc-wf-only', name: 'subagent', arguments: { agent: 'scout', task: 'Audit' } }
        ]
      },
      { role: 'toolResult', toolCallId: 'tc-alias', toolName: 'subagent', isError: false, ...finalResult },
      { role: 'toolResult', toolCallId: 'tc-wf-only', toolName: 'subagent', isError: false, ...wfOnlyResult }
    ])
    const replayConn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(replayConn))
    ;(agent as unknown as { store: unknown }).store = makeFakeStore('parent-alias')
    try {
      await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as never)
      await agent.loadSession({ sessionId: 'parent-alias', cwd: '/tmp/project', mcpServers: [] } as never)
      const replayIds = [...new Set(subagentUpdates(replayConn, 'parent-alias').map(u => u.sessionId))]
      assert.deepEqual(replayIds, liveIds)
    } finally {
      agent.dispose()
    }
  } finally {
    PiRpcProcess.spawn = originalSpawn
    session.dispose()
  }
})

test('PiAcpSession: preserves session_info title across progress updates, defers fallback until tool end, and maps stopped/failed cancel to cancelled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-edge-subagent-'))
  const titledFile = join(dir, 'titled.jsonl')
  const { proc, conn, session } = createTestSession({
    sessionId: 'parent-edge',
    supportsSubagents: true,
    subagentPollIntervalMs: 20
  })

  try {
    // 1) session_info title is preserved across subsequent progress updates.
    writeFileSync(
      titledFile,
      [
        JSON.stringify({ type: 'session_info', name: 'Deep Audit' }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'Audit login' } })
      ].join('\n') + '\n'
    )

    const turn1 = session.prompt('titled run')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-title',
      toolName: 'subagent',
      args: { agent: 'scout', task: 'Audit login' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-title',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'running' }],
        details: {
          mode: 'single',
          progress: [{ index: 0, agent: 'scout', task: 'Audit login', sessionFile: titledFile, status: 'running' }]
        }
      }
    })
    await waitFor(() =>
      subagentUpdates(conn, 'parent-edge').some(u => u.sessionId === 'subagent:tc-title:0' && u.title === 'Deep Audit')
    )
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-title',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'still running' }],
        details: {
          mode: 'single',
          progress: [{ index: 0, agent: 'scout', task: 'Audit login', sessionFile: titledFile, status: 'running' }]
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-title',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'done' }],
        details: {
          mode: 'single',
          results: [{ index: 0, agent: 'scout', task: 'Audit login', sessionFile: titledFile, exitCode: 0 }]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn1

    const emittedTitles = subagentUpdates(conn, 'parent-edge')
      .filter(u => u.sessionId === 'subagent:tc-title:0' && u.title)
      .map(u => u.title)
    assert.deepEqual(emittedTitles, ['Audit login', 'Deep Audit'])

    // 2) Completed progress row without sessionFile defers fallback until tool_execution_end so finalOutput is emitted.
    const turn2 = session.prompt('deferred fallback')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-defer',
      toolName: 'subagent',
      args: { tasks: [{ agent: 'scout', task: 'Fast step' }] }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc-defer',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'step 1 done' }],
        details: {
          mode: 'parallel',
          progress: [{ index: 0, agent: 'scout', task: 'Fast step', status: 'completed' }]
        }
      }
    })
    assert.equal(
      subagentUpdates(conn, 'parent-edge').some(
        u => u.sessionId === 'subagent:tc-defer:0' && u.state?.state === 'idle'
      ),
      false
    )
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-defer',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'all done' }],
        details: {
          mode: 'parallel',
          results: [{ index: 0, agent: 'scout', task: 'Fast step', finalOutput: 'Fast result', exitCode: 0 }]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn2

    assert.ok(
      hasChildSessionMessage(conn, 'subagent:tc-defer:0', { text: 'Fast step', senderSessionId: 'parent-edge' })
    )
    assert.ok(hasChildChunk(conn, 'subagent:tc-defer:0', 'agent_message_chunk', 'Fast result'))
    assert.deepEqual(
      subagentUpdates(conn, 'parent-edge')
        .filter(u => u.sessionId === 'subagent:tc-defer:0')
        .at(-1)?.state,
      { state: 'idle', stopReason: 'end_turn' }
    )

    // 3) Parent cancel overrides a failed child snapshot (and stopped: true + progress.status: 'failed') to cancelled.
    const turn3 = session.prompt('cancel failed child')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-stop',
      toolName: 'subagent',
      args: { agent: 'worker', task: 'Interruptible' }
    })
    await session.cancel()
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-stop',
      toolName: 'subagent',
      isError: true,
      result: {
        content: [{ type: 'text', text: 'stopped' }],
        details: {
          mode: 'single',
          results: [
            {
              index: 0,
              agent: 'worker',
              task: 'Interruptible',
              exitCode: 143,
              stopped: true,
              progress: { status: 'failed' }
            }
          ]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    assert.equal(await turn3, 'cancelled')
    assert.deepEqual(
      subagentUpdates(conn, 'parent-edge')
        .filter(u => u.sessionId === 'subagent:tc-stop:0')
        .at(-1)?.state,
      { state: 'idle', stopReason: 'cancelled' }
    )
  } finally {
    session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAcpAgent: loadSession does not duplicate fallback chunks for already-completed children when resuming an active async run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-resume-dedup-'))
  const asyncDir = join(dir, 'async')
  const originalSpawn = PiRpcProcess.spawn

  try {
    mkdirSync(asyncDir, { recursive: true })
    writeFileSync(
      join(asyncDir, 'status.json'),
      JSON.stringify({
        state: 'running',
        steps: [
          { childId: 'done-step', agent: 'scout', description: 'Already done', status: 'complete' },
          { childId: 'live-step', agent: 'worker', description: 'Still running', status: 'running' }
        ]
      })
    )
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = makeMockRpc([
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-mix', name: 'subagent', arguments: { agent: 'worker', task: 'Run', async: true } }
        ]
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-mix',
        toolName: 'subagent',
        isError: false,
        content: [{ type: 'text', text: 'Started async' }],
        details: { mode: 'parallel', asyncDir, results: [] }
      }
    ])

    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    ;(agent as unknown as { store: unknown }).store = makeFakeStore('s-mix')
    try {
      await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } } as never)
      await agent.loadSession({ sessionId: 's-mix', cwd: '/tmp/project', mcpServers: [] } as never)

      // Allow the resumed watcher's immediate poll to execute.
      await new Promise(resolve => setTimeout(resolve, 60))

      const doneMessages = conn.updates.filter(
        u =>
          u.sessionId === 'subagent:tc-mix:0' &&
          (u.update as { sessionUpdate?: string }).sessionUpdate === 'session_message'
      )
      assert.equal(doneMessages.length, 1)
    } finally {
      agent.dispose()
    }
  } finally {
    PiRpcProcess.spawn = originalSpawn
    rmSync(dir, { recursive: true, force: true })
  }
})
