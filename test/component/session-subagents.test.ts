import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { preserveSubagentsCapabilityStream } from '../../src/acp/subagents.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('Timed out waiting for condition')
}

test('PiAcpSession: does not emit subagent_update when supportsSubagents is disabled', async () => {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'parent-1',
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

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

    const subagentUpdates = conn.updates.filter(
      u => (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update'
    )
    assert.equal(subagentUpdates.length, 0)
    assert.ok(conn.updates.every(u => u.sessionId === 'parent-1'))
  } finally {
    session.dispose()
  }
})

test('PiAcpSession: streams foreground subagent child transcript live and transitions to idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-fg-subagent-'))
  const childSessionFile = join(dir, 'child.jsonl')
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'parent-fg',
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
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
            {
              index: 0,
              agent: 'scout',
              task: 'Audit login',
              sessionFile: childSessionFile,
              status: 'running'
            }
          ]
        }
      }
    })

    const childSessionId = 'subagent:tc-fg:0'

    await waitFor(() =>
      conn.updates.some(
        u =>
          u.sessionId === childSessionId &&
          (u.update as { sessionUpdate?: string }).sessionUpdate === 'user_message_chunk'
      )
    )

    // Append live assistant output while the subagent is still running.
    appendFileSync(
      childSessionFile,
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Checked auth.ts' }] }
      }) + '\n'
    )

    await waitFor(() =>
      conn.updates.some(
        u =>
          u.sessionId === childSessionId &&
          (u.update as { sessionUpdate?: string; content?: { text?: string } }).sessionUpdate ===
            'agent_message_chunk' &&
          (u.update as { content?: { text?: string } }).content?.text === 'Checked auth.ts'
      )
    )

    // Final output written right before completion.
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

    const parentSubagentUpdates = conn.updates
      .filter(
        u => u.sessionId === 'parent-fg' && (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update'
      )
      .map(
        u =>
          u.update as unknown as {
            sessionId: string
            title?: string
            description?: string
            state?: { state: string; stopReason?: string }
          }
      )

    assert.ok(parentSubagentUpdates.length >= 2)
    assert.equal(parentSubagentUpdates[0].sessionId, childSessionId)
    assert.equal(parentSubagentUpdates[0].title, 'Audit login')
    assert.equal(parentSubagentUpdates[0].description, 'scout')
    assert.deepEqual(parentSubagentUpdates[0].state, { state: 'running' })

    const finalStateUpdate = parentSubagentUpdates.at(-1)
    assert.deepEqual(finalStateUpdate?.state, { state: 'idle', stopReason: 'end_turn' })

    // Verify final child transcript update arrived before the idle transition.
    let lastChildMsgIndex = -1
    let idleIndex = -1
    for (let i = 0; i < conn.updates.length; i += 1) {
      const u = conn.updates[i]
      if (
        u.sessionId === childSessionId &&
        (u.update as { sessionUpdate?: string }).sessionUpdate === 'agent_message_chunk'
      ) {
        lastChildMsgIndex = i
      }
      if (
        u.sessionId === 'parent-fg' &&
        (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update' &&
        (u.update as unknown as { state?: { state?: string } }).state?.state === 'idle'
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
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'parent-multi',
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsSubagents: true
  })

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

    assert.equal(
      conn.updates.filter(u => (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update').length,
      0
    )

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

    const childAId = 'subagent:tc-wf:step-a'
    const childBId = 'subagent:tc-wf:step-b'

    for (const [childId, expectedText] of [
      [childAId, 'Result A'],
      [childBId, 'Result B']
    ] as const) {
      const announceIdx = conn.updates.findIndex(
        u =>
          u.sessionId === 'parent-multi' &&
          (u.update as { sessionUpdate?: string; sessionId?: string; state?: { state?: string } }).sessionUpdate ===
            'subagent_update' &&
          (u.update as { sessionId?: string }).sessionId === childId &&
          (u.update as { state?: { state?: string } }).state?.state === 'running'
      )
      const outputIdx = conn.updates.findIndex(
        u =>
          u.sessionId === childId &&
          (u.update as { sessionUpdate?: string; content?: { text?: string } }).sessionUpdate ===
            'agent_message_chunk' &&
          (u.update as { content?: { text?: string } }).content?.text === expectedText
      )
      const idleIdx = conn.updates.findIndex(
        u =>
          u.sessionId === 'parent-multi' &&
          (u.update as { sessionUpdate?: string; sessionId?: string; state?: { state?: string } }).sessionUpdate ===
            'subagent_update' &&
          (u.update as { sessionId?: string }).sessionId === childId &&
          (u.update as { state?: { state?: string } }).state?.state === 'idle'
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
        details: {
          mode: 'single',
          progress: [{ index: 0, agent: 'worker', task: 'Long task', status: 'running' }]
        }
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

    const cancelIdle = conn.updates
      .filter(
        u =>
          u.sessionId === 'parent-multi' &&
          (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update' &&
          (u.update as unknown as { sessionId?: string }).sessionId === 'subagent:tc-cancel:0'
      )
      .at(-1)
    assert.deepEqual((cancelIdle?.update as unknown as { state?: unknown })?.state, {
      state: 'idle',
      stopReason: 'cancelled'
    })
  } finally {
    session.dispose()
  }
})

test('PiAcpSession: watches async subagent status.json after tool_execution_end until completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-async-subagent-'))
  const childSessionFile = join(dir, 'async-child.jsonl')
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'parent-async',
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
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
        details: {
          mode: 'single',
          asyncId: 'run-1',
          asyncDir: dir,
          results: []
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    const childSessionId = 'subagent:tc-async:bg-1'

    await waitFor(() =>
      conn.updates.some(
        u =>
          u.sessionId === childSessionId &&
          (u.update as { sessionUpdate?: string }).sessionUpdate === 'user_message_chunk'
      )
    )

    // Still running after parent turn finished.
    assert.equal(
      conn.updates.some(
        u =>
          u.sessionId === 'parent-async' &&
          (u.update as { sessionUpdate?: string; state?: { state?: string } }).sessionUpdate === 'subagent_update' &&
          (u.update as { state?: { state?: string } }).state?.state === 'idle'
      ),
      false
    )

    // Append final output and mark status.json complete.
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
      conn.updates.some(
        u =>
          u.sessionId === 'parent-async' &&
          (u.update as { sessionUpdate?: string; sessionId?: string; state?: { state?: string } }).sessionUpdate ===
            'subagent_update' &&
          (u.update as { sessionId?: string }).sessionId === childSessionId &&
          (u.update as { state?: { state?: string } }).state?.state === 'idle'
      )
    )

    assert.ok(
      conn.updates.some(
        u =>
          u.sessionId === childSessionId &&
          (u.update as { sessionUpdate?: string; content?: { text?: string } }).sessionUpdate ===
            'agent_message_chunk' &&
          (u.update as { content?: { text?: string } }).content?.text === 'Background finished'
      )
    )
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
    ;(agent as unknown as { store: unknown }).store = {
      get: () => ({
        sessionId: 's-load',
        cwd: '/tmp/project',
        sessionFile: '/tmp/parent.jsonl',
        updatedAt: new Date().toISOString()
      }),
      upsert: () => {}
    }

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

    const { mkdirSync } = await import('node:fs')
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => ({
      onEvent: () => () => {},
      dispose: () => {},
      getMessages: async () => ({
        messages: [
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
            details: {
              mode: 'single',
              asyncDir: activeAsyncDir,
              results: []
            }
          }
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' }),
      getCommands: async () => ({ commands: [] })
    })

    // Client without capability gets zero subagent_update notifications.
    const disabled = await runLoad(false)
    try {
      assert.equal(
        disabled.conn.updates.filter(u => (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update')
          .length,
        0
      )
    } finally {
      disabled.agent.dispose()
    }

    // Client with capability gets historical replay + live resume for active async run.
    const enabled = await runLoad(true)
    try {
      const doneAnnounce = enabled.conn.updates.find(
        u =>
          u.sessionId === 's-load' &&
          (u.update as { sessionUpdate?: string; sessionId?: string }).sessionUpdate === 'subagent_update' &&
          (u.update as { sessionId?: string }).sessionId === 'subagent:tc-done:0'
      )
      assert.ok(doneAnnounce)
      assert.equal((doneAnnounce.update as { title?: string }).title, 'Completed Scout')
      assert.equal((doneAnnounce.update as { state?: unknown }).state, undefined)

      // Child transcript replayed under child session ID.
      assert.ok(
        enabled.conn.updates.some(
          u =>
            u.sessionId === 'subagent:tc-done:0' &&
            (u.update as { sessionUpdate?: string; content?: { text?: string } }).sessionUpdate ===
              'agent_message_chunk' &&
            (u.update as { content?: { text?: string } }).content?.text === 'Bug in x.ts'
        )
      )

      // Management status call skipped.
      assert.equal(
        enabled.conn.updates.some(
          u =>
            (u.update as { sessionUpdate?: string; sessionId?: string }).sessionUpdate === 'subagent_update' &&
            (u.update as { sessionId?: string }).sessionId === 'subagent:tc-mgmt:should-skip'
        ),
        false
      )

      // Active async subagent resumes live state right after loadSession resolves.
      await waitFor(() =>
        enabled.conn.updates.some(
          u =>
            u.sessionId === 's-load' &&
            (u.update as { sessionUpdate?: string; sessionId?: string; state?: { state?: string } }).sessionUpdate ===
              'subagent_update' &&
            (u.update as { sessionId?: string }).sessionId === 'subagent:tc-live:bg-live' &&
            (u.update as { state?: { state?: string } }).state?.state === 'running'
        )
      )

      // Completing the async run streams new output and marks it idle.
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
        enabled.conn.updates.some(
          u =>
            u.sessionId === 's-load' &&
            (u.update as { sessionUpdate?: string; sessionId?: string; state?: { state?: string } }).sessionUpdate ===
              'subagent_update' &&
            (u.update as { sessionId?: string }).sessionId === 'subagent:tc-live:bg-live' &&
            (u.update as { state?: { state?: string } }).state?.state === 'idle'
        )
      )

      assert.ok(
        enabled.conn.updates.some(
          u =>
            u.sessionId === 'subagent:tc-live:bg-live' &&
            (u.update as { sessionUpdate?: string; content?: { text?: string } }).sessionUpdate ===
              'agent_message_chunk' &&
            (u.update as { content?: { text?: string } }).content?.text === 'All tests green'
        )
      )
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
          if (!line.trim()) continue
          outgoingMessages.push(JSON.parse(line) as Record<string, unknown>)
        }
      }
    })

    let createdAgent: PiAcpAgent | undefined
    const stream = preserveSubagentsCapabilityStream(ndJsonStream(outgoing, incoming))
    new AgentSideConnection(conn => {
      createdAgent = new PiAcpAgent(conn)
      ;(createdAgent as unknown as { store: unknown }).store = {
        get: () => ({
          sessionId: 's-wire',
          cwd: '/tmp/project',
          sessionFile: '/tmp/parent.jsonl',
          updatedAt: new Date().toISOString()
        }),
        upsert: () => {}
      }
      return createdAgent
    }, stream)

    const send = (payload: Record<string, unknown>) => {
      incomingController.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`))
    }

    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities
        }
      })

      await waitFor(() => outgoingMessages.some(m => m.id === 1))
      const initResp = outgoingMessages.find(m => m.id === 1)

      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/load',
        params: {
          sessionId: 's-wire',
          cwd: '/tmp/project',
          mcpServers: []
        }
      })

      await waitFor(() => outgoingMessages.some(m => m.id === 2))
      return { initResp, outgoingMessages }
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => ({
      onEvent: () => () => {},
      dispose: () => {},
      getMessages: async () => ({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'tc-wire', name: 'subagent', arguments: { agent: 'scout', task: 'Ping' } }
            ]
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
        ]
      }),
      getAvailableThinkingLevels: async () => ['medium'],
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' }),
      getCommands: async () => ({ commands: [] })
    })

    // 1) Real subagents capability survives SDK validation alongside existing _meta keys.
    const enabled = await runHandshake({ subagents: {}, _meta: { 'terminal-auth': true } })
    const authMethods = (enabled.initResp?.result as { authMethods?: Array<{ _meta?: Record<string, unknown> }> })
      ?.authMethods
    assert.ok(authMethods?.some(m => Boolean(m._meta?.['terminal-auth'])))
    assert.ok(
      enabled.outgoingMessages.some(
        m =>
          m.method === 'session/update' &&
          (m.params as { update?: { sessionUpdate?: string; sessionId?: string } })?.update?.sessionUpdate ===
            'subagent_update' &&
          (m.params as { update?: { sessionId?: string } })?.update?.sessionId === 'subagent:tc-wire:0'
      )
    )

    // 2) Spoofed internal _meta key without clientCapabilities.subagents must not enable subagents.
    const spoofed = await runHandshake({ _meta: { __piAcpSubagentsCapability: {} } })
    assert.equal(
      spoofed.outgoingMessages.some(
        m =>
          m.method === 'session/update' &&
          (m.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate === 'subagent_update'
      ),
      false
    )
  } finally {
    PiRpcProcess.spawn = originalSpawn
  }
})

test('PiAcpSession: failed async launch transitions running children to error idle and does not keep watching asyncDir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-async-err-'))
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'parent-async-err',
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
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
        details: {
          mode: 'single',
          asyncDir: dir,
          results: []
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    const subagentUpdates = conn.updates
      .filter(
        u =>
          u.sessionId === 'parent-async-err' &&
          (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update'
      )
      .map(u => u.update as unknown as { sessionId: string; state?: { state: string; stopReason?: string } })

    const finalUpdate = subagentUpdates.at(-1)
    assert.equal(finalUpdate?.sessionId, 'subagent:tc-async-err:0')
    assert.deepEqual(finalUpdate?.state, { state: 'idle', stopReason: 'error' })

    // Give enough time for at least two poll intervals and ensure no async watcher polled status.json.
    const countAfterEnd = conn.updates.length
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(conn.updates.length, countAfterEnd)
  } finally {
    session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAcpSession: correlates progress index with final workflowKey without creating duplicate child sessions', async () => {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 'parent-alias',
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsSubagents: true
  })

  try {
    const turn = session.prompt('run keyed step')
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
        details: {
          mode: 'parallel',
          progress: [{ index: 0, agent: 'scout', task: 'Step A', status: 'running' }]
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-alias',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Result A' }],
        details: {
          mode: 'parallel',
          results: [
            { index: 0, workflowKey: 'step-a', agent: 'scout', task: 'Step A', finalOutput: 'Result A', exitCode: 0 }
          ]
        }
      }
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    const subagentUpdates = conn.updates
      .filter(
        u =>
          u.sessionId === 'parent-alias' && (u.update as { sessionUpdate?: string }).sessionUpdate === 'subagent_update'
      )
      .map(u => u.update as unknown as { sessionId: string; state?: { state: string; stopReason?: string } })

    const announcedIds = new Set(subagentUpdates.map(u => u.sessionId))
    assert.deepEqual([...announcedIds], ['subagent:tc-alias:0'])
    assert.deepEqual(subagentUpdates.at(-1)?.state, { state: 'idle', stopReason: 'end_turn' })
    assert.ok(
      conn.updates.some(
        u =>
          u.sessionId === 'subagent:tc-alias:0' &&
          (u.update as { sessionUpdate?: string; content?: { text?: string } }).sessionUpdate ===
            'agent_message_chunk' &&
          (u.update as { content?: { text?: string } }).content?.text === 'Result A'
      )
    )
  } finally {
    session.dispose()
  }
})
