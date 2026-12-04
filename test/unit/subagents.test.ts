import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ChildSessionTailer,
  clientSupportsSubagents,
  extractSubagentRun,
  isSubagentLaunchArgs,
  readAsyncSubagentStatus,
  replaySubagentToolResult,
  translatePiMessageToUpdates
} from '../../src/acp/subagents.js'

test('clientSupportsSubagents requires clientCapabilities.subagents to be a plain object', () => {
  assert.equal(clientSupportsSubagents(undefined), false)
  assert.equal(clientSupportsSubagents(null), false)
  assert.equal(clientSupportsSubagents({}), false)
  assert.equal(clientSupportsSubagents({ subagents: false }), false)
  assert.equal(clientSupportsSubagents({ subagents: null }), false)
  assert.equal(clientSupportsSubagents({ subagents: [] }), false)
  assert.equal(clientSupportsSubagents({ subagents: {} }), true)
  assert.equal(clientSupportsSubagents({ subagents: { v: 1 } }), true)
})

test('isSubagentLaunchArgs allows launches and resume but skips management actions', () => {
  assert.equal(isSubagentLaunchArgs(undefined), true)
  assert.equal(isSubagentLaunchArgs({ agent: 'scout', task: 'find files' }), true)
  assert.equal(isSubagentLaunchArgs({ action: 'resume', runId: 'abc' }), true)
  assert.equal(isSubagentLaunchArgs({ action: 'RESUME' }), true)

  for (const action of ['status', 'list', 'steer', 'stop', 'inspect', 'guide', 'models', 'validate']) {
    assert.equal(isSubagentLaunchArgs({ action }), false, `expected ${action} to be treated as non-launch`)
  }
})

test('extractSubagentRun parses single, workflow, and async runs and deduplicates shared sessionFile', () => {
  const management = extractSubagentRun({
    details: { mode: 'management', results: [{ agent: 'scout' }] }
  })
  assert.equal(management, null)

  const singleWithWorkflowChild = extractSubagentRun({
    details: {
      mode: 'single',
      progress: [
        {
          index: 0,
          agent: 'scout',
          sessionName: 'Inspect auth',
          task: 'Inspect auth flow',
          sessionFile: '/tmp/child-1.jsonl',
          status: 'running'
        }
      ],
      workflowChildren: {
        children: [
          {
            childId: 'child-scout',
            agent: 'scout',
            sessionFile: '/tmp/child-1.jsonl',
            state: 'running'
          }
        ]
      }
    }
  })

  assert.ok(singleWithWorkflowChild)
  assert.equal(singleWithWorkflowChild.children.length, 1)
  assert.equal(singleWithWorkflowChild.children[0].sessionFile, '/tmp/child-1.jsonl')
  assert.equal(singleWithWorkflowChild.children[0].sessionName, 'Inspect auth')

  const asyncLaunch = extractSubagentRun({
    details: {
      mode: 'single',
      asyncDir: '/tmp/async-run-1',
      results: []
    }
  })

  assert.ok(asyncLaunch)
  assert.equal(asyncLaunch.asyncDir, '/tmp/async-run-1')
  assert.deepEqual(asyncLaunch.children, [])

  const sparseCollision = extractSubagentRun({
    details: {
      mode: 'parallel',
      results: [{ index: 1, agent: 'scout', sessionFile: '/tmp/a.jsonl', exitCode: 0 }],
      workflowChildren: {
        children: [{ childId: 'wf-b', index: 1, agent: 'worker', sessionFile: '/tmp/b.jsonl', state: 'running' }]
      }
    }
  })
  assert.ok(sparseCollision)
  assert.deepEqual(
    sparseCollision.children.map(c => [c.key, c.sessionFile]),
    [
      ['1', '/tmp/a.jsonl'],
      ['wf-b', '/tmp/b.jsonl']
    ]
  )

  // Adding a result at index 2 must not shift /tmp/b.jsonl off its stable key.
  const sparseWithIndex2 = extractSubagentRun({
    details: {
      mode: 'parallel',
      results: [
        { index: 1, agent: 'scout', sessionFile: '/tmp/a.jsonl', exitCode: 0 },
        { index: 2, agent: 'tester', sessionFile: '/tmp/c.jsonl', exitCode: 0 }
      ],
      workflowChildren: {
        children: [{ childId: 'wf-b', index: 1, agent: 'worker', sessionFile: '/tmp/b.jsonl', state: 'running' }]
      }
    }
  })
  assert.ok(sparseWithIndex2)
  assert.deepEqual(
    sparseWithIndex2.children.map(c => [c.key, c.sessionFile]),
    [
      ['1', '/tmp/a.jsonl'],
      ['2', '/tmp/c.jsonl'],
      ['wf-b', '/tmp/b.jsonl']
    ]
  )
})

test('readAsyncSubagentStatus reads steps, workflowChildren, and single-child fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-subagents-status-'))
  try {
    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({
        state: 'running',
        steps: [
          {
            childId: 'step-1',
            agent: 'worker',
            description: 'Implement fix',
            sessionFile: '/tmp/step-1.jsonl',
            worktreePath: '/tmp/worktree-1',
            status: 'running'
          }
        ],
        workflowChildren: {
          children: [
            {
              childId: 'wf-dup',
              agent: 'worker',
              sessionFile: '/tmp/step-1.jsonl',
              state: 'running'
            },
            {
              childId: 'wf-2',
              agent: 'reviewer',
              sessionFile: '/tmp/step-2.jsonl',
              state: 'completed'
            }
          ]
        }
      })
    )

    const snapshot = readAsyncSubagentStatus(dir)
    assert.ok(snapshot)
    assert.equal(snapshot.active, true)
    assert.equal(snapshot.children.length, 2)
    assert.equal(snapshot.children[0].key, '0')
    assert.equal(snapshot.children[0].cwd, '/tmp/worktree-1')
    assert.equal(snapshot.children[1].key, '1')
    assert.equal(snapshot.children[1].status, 'completed')

    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({
        state: 'failed',
        agent: 'scout',
        sessionFile: '/tmp/single.jsonl',
        error: 'boom'
      })
    )

    const fallback = readAsyncSubagentStatus(dir)
    assert.ok(fallback)
    assert.equal(fallback.active, false)
    assert.equal(fallback.stopReason, 'error')
    assert.equal(fallback.children.length, 1)
    assert.equal(fallback.children[0].sessionFile, '/tmp/single.jsonl')
    assert.equal(fallback.children[0].status, 'failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ChildSessionTailer streams incremental JSONL lines safely across partial writes, UTF-8, and truncation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-tailer-'))
  const filePath = join(dir, 'child.jsonl')

  try {
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'session', cwd: '/tmp/child-cwd' }),
        JSON.stringify({ type: 'session_info', name: 'Deep Audit' }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'Check UTF-8: café 🚀' } })
      ].join('\n') + '\n'
    )

    const tailer = new ChildSessionTailer(filePath)
    const first = tailer.readUpdates('/tmp/parent-cwd')
    assert.equal(first.cwd, '/tmp/child-cwd')
    assert.equal(first.title, 'Deep Audit')
    assert.deepEqual(first.updates, [
      {
        sessionUpdate: 'session_message',
        messageId: 'msg-1',
        content: [{ type: 'text', text: 'Check UTF-8: café 🚀' }]
      }
    ])

    // Append a partial JSON line without trailing newline — must wait until completed while live.
    const partialLine = JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Inspecting files' },
          { type: 'toolCall', id: 'tc-read', name: 'read', arguments: { path: 'src/index.ts' } },
          { type: 'text', text: 'Found it — 🚀' }
        ]
      }
    })
    const splitPoint = Math.floor(partialLine.length / 2)
    appendFileSync(filePath, partialLine.slice(0, splitPoint))

    const mid = tailer.readUpdates('/tmp/parent-cwd')
    assert.deepEqual(mid.updates, [])

    // Complete the line with trailing newline.
    appendFileSync(filePath, partialLine.slice(splitPoint) + '\n')
    const second = tailer.readUpdates('/tmp/parent-cwd')
    assert.equal(second.updates.length, 3)
    assert.deepEqual(second.updates[0], {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Inspecting files' }
    })
    assert.equal(second.updates[1].sessionUpdate, 'tool_call')
    assert.deepEqual((second.updates[1] as { locations?: unknown }).locations, [
      { path: '/tmp/child-cwd/src/index.ts' }
    ])
    assert.deepEqual(second.updates[2], {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Found it — 🚀' }
    })

    // Append a final line without newline and read with final: true.
    appendFileSync(
      filePath,
      JSON.stringify({
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-read',
          toolName: 'read',
          content: [{ type: 'text', text: 'export {}' }],
          isError: false
        }
      })
    )
    const finalRead = tailer.readUpdates('/tmp/parent-cwd', { final: true })
    assert.equal(finalRead.updates.length, 1)
    assert.equal(finalRead.updates[0].sessionUpdate, 'tool_call_update')

    // Truncation resets byte offset and reads the rewritten content.
    writeFileSync(
      filePath,
      JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'after reset' } }) + '\n'
    )
    const resetRead = tailer.readUpdates('/tmp/parent-cwd')
    assert.deepEqual(resetRead.updates, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after reset' } }
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('translatePiMessageToUpdates maps bash tool calls and results with terminal metadata', () => {
  const state = { emittedToolCalls: new Set<string>(), bashToolCalls: new Set<string>() }

  const callUpdates = translatePiMessageToUpdates(
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command: 'echo hi' } }]
    },
    '/tmp/work',
    state
  )

  assert.equal(callUpdates.length, 1)
  assert.equal(callUpdates[0].sessionUpdate, 'tool_call')
  assert.equal((callUpdates[0] as { kind?: string }).kind, 'execute')
  assert.deepEqual((callUpdates[0] as { _meta?: unknown })._meta, {
    terminal_info: { terminal_id: 'bash-1', cwd: '/tmp/work' }
  })

  const resultUpdates = translatePiMessageToUpdates(
    {
      role: 'toolResult',
      toolCallId: 'bash-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'hi\n' }],
      isError: false
    },
    '/tmp/work',
    state
  )

  assert.equal(resultUpdates.length, 1)
  assert.equal(resultUpdates[0].sessionUpdate, 'tool_call_update')
  assert.deepEqual((resultUpdates[0] as { _meta?: unknown })._meta, {
    terminal_output: { terminal_id: 'bash-1', data: 'hi\n' },
    terminal_exit: { terminal_id: 'bash-1', exit_code: 0, signal: null }
  })
})

test('ChildSessionTailer drains multi-batch transcripts through EOF without splitting JSONL or UTF-8 records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-tailer-batches-'))
  const filePath = join(dir, 'child.jsonl')

  try {
    const lines = [
      JSON.stringify({ type: 'session', cwd: '/tmp/child-cwd' }),
      JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: 'First café 🚀 payload' } }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Second naïve ✨ response' }] }
      }),
      JSON.stringify({ type: 'session_info', name: 'Final Title' }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Third trailing record without newline' }] }
      })
    ]
    writeFileSync(filePath, lines.join('\n'))

    const tailer = new ChildSessionTailer(filePath)
    const drained = tailer.readUpdates('/tmp/parent-cwd', { final: true, maxBytes: 40 })

    assert.equal(drained.cwd, '/tmp/child-cwd')
    assert.equal(drained.title, 'Final Title')
    assert.deepEqual(drained.updates, [
      { sessionUpdate: 'session_message', messageId: 'u1', content: [{ type: 'text', text: 'First café 🚀 payload' }] },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second naïve ✨ response' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Third trailing record without newline' } }
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ChildSessionTailer advances past single records larger than the live batch budget and skips lines exceeding maxLineBytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-tailer-large-line-'))
  const filePath = join(dir, 'child.jsonl')

  try {
    const largeText = 'x'.repeat(240)
    const largeLine = JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: largeText }] }
    })
    const followUpLine = JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: 'after large' }] }
    })
    writeFileSync(filePath, `${largeLine}\n${followUpLine}\n`)

    const tailer = new ChildSessionTailer(filePath)
    const poll1 = tailer.readBatch('/tmp/parent-cwd', { final: false, maxBytes: 120 })
    assert.deepEqual(poll1.updates, [])
    assert.equal(poll1.hasMore, true)

    const poll2 = tailer.readBatch('/tmp/parent-cwd', { final: false, maxBytes: 120 })
    assert.deepEqual(poll2.updates, [])
    assert.equal(poll2.hasMore, true)

    const poll3 = tailer.readBatch('/tmp/parent-cwd', { final: false, maxBytes: 120 })
    assert.deepEqual(poll3.updates, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: largeText } }
    ])

    const poll4 = tailer.readBatch('/tmp/parent-cwd', { final: false, maxBytes: 120 })
    assert.deepEqual(poll4.updates, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after large' } }
    ])
    assert.equal(poll4.hasMore, false)

    // Lines exceeding maxLineBytes are discarded without stalling subsequent records.
    const cappedFile = join(dir, 'capped.jsonl')
    const oversizedLine = JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(200) }] }
    })
    writeFileSync(cappedFile, `${oversizedLine}\n${followUpLine}\n`)

    const cappedTailer = new ChildSessionTailer(cappedFile, { maxLineBytes: 100 })
    const drained = cappedTailer.readUpdates('/tmp/parent-cwd', { final: true, maxBytes: 40 })
    assert.deepEqual(drained.updates, [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after large' } }
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extractSubagentRun classifies stopped or interrupted results as cancelled even when progress.status is failed', () => {
  const run = extractSubagentRun({
    details: {
      mode: 'single',
      results: [
        { index: 0, agent: 'worker', stopped: true, exitCode: 143, progress: { status: 'failed' } },
        { index: 1, agent: 'scout', interrupted: true, exitCode: 1, progress: { status: 'failed' } }
      ]
    }
  })

  assert.ok(run)
  assert.equal(run.children.length, 2)
  assert.equal(run.children[0].status, 'cancelled')
  assert.equal(run.children[1].status, 'cancelled')
})

test('replaySubagentToolResult drains multi-batch transcripts, keeps missing status.json resumable, and skips errored async launches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-replay-'))
  const childFile = join(dir, 'child.jsonl')
  const asyncDir = join(dir, 'async-err')
  const transientDir = join(dir, 'async-transient')

  try {
    writeFileSync(
      childFile,
      [
        JSON.stringify({ type: 'session', cwd: '/tmp/child-work' }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'Check step 1' } }),
        JSON.stringify({ type: 'session_info', name: 'Late Title' }),
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Completed step 1' }] }
        })
      ].join('\n') + '\n'
    )

    const published: Array<{ sessionId: string; update: Record<string, unknown> }> = []
    await replaySubagentToolResult({
      parentSessionId: 'parent-1',
      parentCwd: '/tmp/parent',
      toolCallId: 'tc-batch',
      args: { agent: 'scout', task: 'Check step 1' },
      result: {
        isError: false,
        details: {
          mode: 'single',
          results: [{ index: 0, agent: 'scout', task: 'Check step 1', sessionFile: childFile, exitCode: 0 }]
        }
      },
      batchBytes: 60,
      publish: async (sessionId, update) => {
        published.push({ sessionId, update: update as unknown as Record<string, unknown> })
      }
    })

    const childUpdates = published.filter(p => p.sessionId === 'subagent:tc-batch:0')
    assert.deepEqual(
      childUpdates.map(p => p.update),
      [
        {
          sessionUpdate: 'session_message',
          messageId: 'msg-1',
          senderSessionId: 'parent-1',
          recipientSessionId: 'subagent:tc-batch:0',
          content: [{ type: 'text', text: 'Check step 1' }]
        },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Completed step 1' } }
      ]
    )

    const parentUpdates = published.filter(p => p.sessionId === 'parent-1')
    assert.ok(parentUpdates.some(p => p.update.title === 'Late Title'))

    // Missing or temporarily malformed status.json keeps a successful async run resumable.
    const { mkdirSync } = await import('node:fs')
    mkdirSync(transientDir, { recursive: true })
    writeFileSync(join(transientDir, 'status.json'), '{not-json')
    const transientResumable = await replaySubagentToolResult({
      parentSessionId: 'parent-1',
      parentCwd: '/tmp/parent',
      toolCallId: 'tc-transient-async',
      args: { agent: 'worker', task: 'Start bg', async: true },
      result: {
        isError: false,
        details: { mode: 'single', asyncDir: transientDir, results: [] }
      },
      publish: async () => {}
    })
    assert.ok(transientResumable)
    assert.equal(transientResumable.asyncDir, transientDir)

    // Failed async launch must not return a resumable watcher even if status.json looks active.
    mkdirSync(asyncDir, { recursive: true })
    writeFileSync(join(asyncDir, 'status.json'), JSON.stringify({ state: 'running', steps: [] }))

    const resumable = await replaySubagentToolResult({
      parentSessionId: 'parent-1',
      parentCwd: '/tmp/parent',
      toolCallId: 'tc-err-async',
      args: { agent: 'worker', task: 'Start bg', async: true },
      result: {
        isError: true,
        details: { mode: 'single', asyncDir, results: [] }
      },
      publish: async () => {}
    })
    assert.equal(resumable, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
