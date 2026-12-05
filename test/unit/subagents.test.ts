import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ChildSessionTailer, ChildTranscript, fallbackTranscript } from '../../src/acp/subagent-transcript.js'
import {
  SubagentTracker,
  clientSupportsSubagents,
  extractSubagentRun,
  isSubagentLaunchArgs,
  readAsyncSubagentStatus,
  type SubagentNotificationUpdate,
  type SubagentSessionUpdate
} from '../../src/acp/subagents.js'

const PARENT = 'parent'

function withTempDir(run: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-acp-subagents-'))
    try {
      await run(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function jsonl(...entries: unknown[]): string {
  return entries.map(entry => `${JSON.stringify(entry)}\n`).join('')
}

function userEntry(text: string, id?: string) {
  return { type: 'message', id, message: { role: 'user', content: text } }
}

function assistantEntry(text: string) {
  return { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } }
}

function agentText(text: string) {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

function taskMessage(childSessionId: string, text: string, messageId = 'msg-1') {
  return {
    sessionUpdate: 'session_message',
    messageId,
    senderSessionId: PARENT,
    recipientSessionId: childSessionId,
    content: [{ type: 'text', text }]
  }
}

function createTracker() {
  const published: Array<[sessionId: string, update: SubagentNotificationUpdate]> = []
  const tracker = new SubagentTracker({
    parentSessionId: PARENT,
    parentCwd: '/tmp/project',
    publish: (sessionId, update) => published.push([sessionId, update]),
    pollIntervalMs: 5
  })
  return {
    tracker,
    published,
    /** Everything sent about one child, in order: `subagent_update`s to the parent and its own transcript. */
    child: (childSessionId: string) =>
      published
        .filter(([sessionId, update]) =>
          sessionId === PARENT
            ? update.sessionUpdate === 'subagent_update' && update.sessionId === childSessionId
            : sessionId === childSessionId
        )
        .map(([, update]) => {
          if (update.sessionUpdate !== 'subagent_update') return update
          const { sessionUpdate: _kind, sessionId: _id, ...patch } = update
          return patch
        }),
    childIds: () => [
      ...new Set(
        published
          .map(([, update]) => update)
          .filter((update): update is SubagentSessionUpdate => update.sessionUpdate === 'subagent_update')
          .map(update => update.sessionId)
      )
    ]
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const RUNNING = { state: { state: 'running' } }
const idle = (stopReason: string) => ({ state: { state: 'idle', stopReason } })

test('clientSupportsSubagents requires clientCapabilities.subagents to be an object', () => {
  for (const capabilities of [undefined, null, {}, { subagents: false }, { subagents: null }, { subagents: [] }]) {
    assert.equal(clientSupportsSubagents(capabilities), false)
  }
  assert.equal(clientSupportsSubagents({ subagents: {} }), true)
})

test('isSubagentLaunchArgs allows launches and resume but skips management actions', () => {
  assert.equal(isSubagentLaunchArgs(undefined), true)
  assert.equal(isSubagentLaunchArgs({ agent: 'scout', task: 'find files' }), true)
  assert.equal(isSubagentLaunchArgs({ action: 'resume', runId: 'abc' }), true)

  for (const action of ['status', 'list', 'steer', 'stop', 'inspect', 'guide', 'models', 'validate']) {
    assert.equal(isSubagentLaunchArgs({ action }), false, action)
  }
})

test('extractSubagentRun keys children by launch index and merges progress with results', () => {
  assert.equal(extractSubagentRun({ details: { mode: 'management', results: [{ agent: 'scout' }] } }), null)
  assert.deepEqual(extractSubagentRun({ details: { mode: 'single', asyncDir: '/tmp/run-1', results: [] } }), {
    asyncDir: '/tmp/run-1',
    children: []
  })

  const run = extractSubagentRun({
    details: {
      mode: 'parallel',
      progress: [
        { index: 1, agent: 'worker', task: 'Fix it', sessionFile: '/tmp/b.jsonl', status: 'running' },
        { index: 0, agent: 'scout', task: 'Find it', sessionName: 'Find it (scout)', status: 'completed' }
      ],
      results: [{ index: 0, agent: 'scout', task: 'Find it', exitCode: 1, finalOutput: 'Not found' }]
    }
  })
  assert.deepEqual(run?.children, [
    { key: '1', status: 'running', agent: 'worker', task: 'Fix it', sessionFile: '/tmp/b.jsonl' },
    {
      key: '0',
      status: 'error',
      agent: 'scout',
      sessionName: 'Find it (scout)',
      task: 'Find it',
      finalOutput: 'Not found'
    }
  ])
})

test('extractSubagentRun keys workflow children by workflow key, whatever index their results carry', () => {
  // Every workflow child is its own run, so their results all have index 0.
  const run = extractSubagentRun({
    details: {
      mode: 'workflow',
      results: [
        { index: 0, workflowKey: 'audit', agent: 'scout', task: 'Audit', exitCode: 0 },
        { index: 0, workflowKey: 'fix', agent: 'worker', task: 'Fix', exitCode: 0 }
      ],
      workflowChildren: {
        children: [
          { childId: 'audit', agent: 'scout', sessionFile: '/tmp/audit.jsonl', state: 'completed' },
          { childId: 'fix', agent: 'worker', sessionFile: '/tmp/fix.jsonl', state: 'rejected' }
        ]
      }
    }
  })
  assert.deepEqual(
    run?.children.map(child => [child.key, child.task, child.sessionFile, child.status]),
    [
      ['audit', 'Audit', '/tmp/audit.jsonl', 'end_turn'],
      ['fix', 'Fix', '/tmp/fix.jsonl', 'error']
    ]
  )
})

test('extractSubagentRun reports children that outlive their run as unknown', () => {
  const workflowChildren = (inventoryComplete: boolean) => ({
    inventoryComplete,
    children: [
      { childId: 'sync', state: 'completed' },
      { childId: 'background', state: 'running' },
      { childId: 'detached', state: 'detached' }
    ]
  })
  const statuses = (inventoryComplete: boolean) =>
    extractSubagentRun({
      details: { mode: 'workflow', results: [], workflowChildren: workflowChildren(inventoryComplete) }
    })?.children.map(child => child.status)

  assert.deepEqual(statuses(false), ['end_turn', 'running', 'unknown'])
  assert.deepEqual(statuses(true), ['end_turn', 'unknown', 'unknown'])
})

test('extractSubagentRun reports stopped or interrupted results as cancelled, not failed', () => {
  const run = extractSubagentRun({
    details: {
      mode: 'parallel',
      results: [
        { index: 0, agent: 'worker', stopped: true, exitCode: 143, progress: { status: 'failed' } },
        { index: 1, agent: 'scout', interrupted: true, exitCode: 1 }
      ]
    }
  })
  assert.deepEqual(
    run?.children.map(child => child.status),
    ['cancelled', 'cancelled']
  )
})

test(
  'readAsyncSubagentStatus reads steps and workflow children, and nothing from an unreadable file',
  withTempDir(dir => {
    assert.equal(readAsyncSubagentStatus(dir), null)
    writeFileSync(join(dir, 'status.json'), '{"state":"runn')
    assert.equal(readAsyncSubagentStatus(dir), null)

    writeFileSync(
      join(dir, 'status.json'),
      JSON.stringify({
        mode: 'workflow',
        state: 'running',
        steps: [
          {
            workflowKey: 'task-1',
            agent: 'worker',
            label: 'Implement fix',
            worktreePath: '/tmp/wt',
            status: 'complete'
          },
          { workflowKey: 'task-2', agent: 'reviewer', sessionFile: '/tmp/task-2.jsonl', status: 'running' }
        ],
        workflowChildren: {
          children: [
            { childId: 'task-1', sessionFile: '/tmp/task-1.jsonl', state: 'completed' },
            { childId: 'task-2', sessionFile: '/tmp/task-2.jsonl', state: 'running' }
          ]
        }
      })
    )
    assert.deepEqual(readAsyncSubagentStatus(dir), {
      status: 'running',
      children: [
        {
          key: 'task-1',
          status: 'end_turn',
          agent: 'worker',
          task: 'Implement fix',
          sessionFile: '/tmp/task-1.jsonl',
          cwd: '/tmp/wt'
        },
        { key: 'task-2', status: 'running', agent: 'reviewer', sessionFile: '/tmp/task-2.jsonl' }
      ]
    })

    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'failed', steps: [{ agent: 'scout' }] }))
    assert.deepEqual(readAsyncSubagentStatus(dir), {
      status: 'error',
      children: [{ key: '0', status: 'error', agent: 'scout' }]
    })
  })
)

test('ChildTranscript maps bash tool calls and results to terminal metadata', () => {
  const transcript = new ChildTranscript()

  const [call] = transcript.translate(
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command: 'echo hi' } }]
    },
    '/tmp/work'
  ) as Array<Record<string, unknown>>
  assert.equal(call.sessionUpdate, 'tool_call')
  assert.equal(call.title, 'echo hi')
  assert.equal(call.kind, 'execute')
  assert.deepEqual(call._meta, { terminal_info: { terminal_id: 'bash-1', cwd: '/tmp/work' } })

  const result = transcript.translate(
    {
      role: 'toolResult',
      toolCallId: 'bash-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'hi\n' }],
      isError: false
    },
    '/tmp/work'
  )
  assert.deepEqual(result, [
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bash-1',
      status: 'completed',
      _meta: {
        terminal_output: { terminal_id: 'bash-1', data: 'hi\n' },
        terminal_exit: { terminal_id: 'bash-1', exit_code: 0, signal: null }
      }
    }
  ])
})

test('fallbackTranscript prefers recorded messages over the task and final output', () => {
  assert.deepEqual(fallbackTranscript({ task: 'Find bug', finalOutput: '    indented\n' }, '/tmp'), [
    { sessionUpdate: 'session_message', messageId: 'msg-1', content: [{ type: 'text', text: 'Find bug' }] },
    agentText('    indented\n')
  ])
  assert.deepEqual(fallbackTranscript({ task: 'Find bug', error: 'Timed out' }, '/tmp').at(-1), agentText('Timed out'))
  assert.deepEqual(
    fallbackTranscript(
      { task: 'Find bug', finalOutput: 'In x.ts', messages: [{ role: 'assistant', content: 'Looking' }] },
      '/tmp'
    ),
    [agentText('Looking')]
  )
})

test(
  'ChildSessionTailer follows a session file across partial writes and truncation',
  withTempDir(dir => {
    const file = join(dir, 'child.jsonl')
    const tailer = new ChildSessionTailer(file, { cwd: '/tmp/parent-cwd' })
    assert.deepEqual(tailer.read(), [])

    writeFileSync(
      file,
      jsonl(
        { type: 'session', cwd: '/tmp/child-cwd' },
        { type: 'session_info', name: 'Deep Audit' },
        userEntry('Check UTF-8: café 🚀', 'entry-1')
      )
    )
    assert.deepEqual(tailer.read(), [
      {
        sessionUpdate: 'session_message',
        messageId: 'entry-1',
        content: [{ type: 'text', text: 'Check UTF-8: café 🚀' }]
      }
    ])
    assert.equal(tailer.cwd, '/tmp/child-cwd')
    assert.equal(tailer.title, 'Deep Audit')
    assert.equal(tailer.hasMessages, true)

    // A line is only read once its newline arrives.
    const line = JSON.stringify({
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
    appendFileSync(file, line.slice(0, 40))
    assert.deepEqual(tailer.read(), [])
    appendFileSync(file, `${line.slice(40)}\n`)
    const updates = tailer.read() as Array<Record<string, unknown>>
    assert.deepEqual(
      updates.map(update => update.sessionUpdate),
      ['agent_thought_chunk', 'tool_call', 'agent_message_chunk']
    )
    assert.deepEqual(updates[1].locations, [{ path: '/tmp/child-cwd/src/index.ts' }])
    assert.deepEqual(updates[2], agentText('Found it — 🚀'))

    // Unless the child has finished, when its last line is complete without one.
    appendFileSync(
      file,
      JSON.stringify({
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-read',
          toolName: 'read',
          content: [{ type: 'text', text: 'ok' }]
        }
      })
    )
    assert.deepEqual(tailer.read(), [])
    assert.deepEqual(
      tailer.read(true).map(update => update.sessionUpdate),
      ['tool_call_update']
    )

    writeFileSync(file, jsonl(assistantEntry('after truncation')))
    assert.deepEqual(tailer.read(), [agentText('after truncation')])
  })
)

test(
  'ChildSessionTailer leaves out the parent history a forked child starts with',
  withTempDir(dir => {
    const file = join(dir, 'fork.jsonl')
    const at = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`
    writeFileSync(
      file,
      jsonl(
        { type: 'session', timestamp: at(30), cwd: '/tmp/project' },
        { type: 'session_info', timestamp: at(10), name: 'Parent session' },
        { ...userEntry('What the human asked the parent', 'p1'), timestamp: at(11) },
        { ...assistantEntry('What the parent answered'), timestamp: at(12) },
        { type: 'session_info', timestamp: at(31), name: 'Forked child' },
        { ...userEntry('Delegated task', 'c1'), timestamp: at(32) },
        { ...assistantEntry('Child answer'), timestamp: at(33) }
      )
    )

    const tailer = new ChildSessionTailer(file, { cwd: '/tmp' })
    assert.deepEqual(tailer.read(), [
      { sessionUpdate: 'session_message', messageId: 'c1', content: [{ type: 'text', text: 'Delegated task' }] },
      agentText('Child answer')
    ])
    assert.equal(tailer.title, 'Forked child')
  })
)

test(
  'ChildSessionTailer reads large transcripts whole and skips lines over the size limit',
  withTempDir(dir => {
    // Multi-byte text across many 64 KiB reads: no record or character may be split.
    const texts = Array.from({ length: 400 }, (_, i) => `${i}: ${'naïve café 🚀 '.repeat(40)}`)
    const large = join(dir, 'large.jsonl')
    writeFileSync(large, jsonl(...texts.map(assistantEntry)))
    assert.deepEqual(new ChildSessionTailer(large, { cwd: '/tmp' }).read(true), texts.map(agentText))

    const capped = join(dir, 'capped.jsonl')
    writeFileSync(capped, jsonl(assistantEntry('y'.repeat(200)), assistantEntry('after oversized')))
    assert.deepEqual(new ChildSessionTailer(capped, { cwd: '/tmp', maxLineBytes: 150 }).read(), [
      agentText('after oversized')
    ])
  })
)

test('SubagentTracker ignores management calls and non-subagent tools', () => {
  const { tracker, published } = createTracker()
  const result = {
    details: { mode: 'single', results: [{ index: 0, agent: 'scout', task: 'Check', finalOutput: 'ok', exitCode: 0 }] }
  }

  tracker.onToolStart('tc-status', 'subagent', { action: 'status', runId: 'r1' })
  tracker.onToolEnd('tc-status', result, false)
  tracker.onToolStart('tc-bash', 'bash', { command: 'ls' })
  tracker.onToolEnd('tc-bash', result, false)
  tracker.replay('tc-status', { action: 'status', runId: 'r1' }, result)

  assert.deepEqual(published, [])
  tracker.dispose()
})

test('SubagentTracker gives children without a session file a transcript from the final result', () => {
  const { tracker, child } = createTracker()

  tracker.onToolStart('tc', 'subagent', { tasks: [] })
  tracker.onToolUpdate('tc', {
    details: {
      mode: 'parallel',
      progress: [
        { index: 0, agent: 'scout', task: 'Step A', status: 'running' },
        { index: 1, agent: 'worker', task: 'Step B', status: 'running' }
      ]
    }
  })
  // Step A is done, but only the final result carries its output.
  tracker.onToolUpdate('tc', {
    details: {
      mode: 'parallel',
      progress: [
        { index: 0, agent: 'scout', task: 'Step A', status: 'completed' },
        { index: 1, agent: 'worker', task: 'Step B', status: 'running' }
      ]
    }
  })
  assert.deepEqual(child('subagent:parent:tc:0'), [{ title: 'Step A', description: 'scout', ...RUNNING }])

  tracker.onToolEnd(
    'tc',
    {
      details: {
        mode: 'parallel',
        results: [
          { index: 0, agent: 'scout', task: 'Step A', finalOutput: 'Result A', exitCode: 0 },
          { index: 1, agent: 'worker', task: 'Step B', error: 'Out of budget', exitCode: 1 }
        ]
      }
    },
    false
  )
  assert.deepEqual(child('subagent:parent:tc:0'), [
    { title: 'Step A', description: 'scout', ...RUNNING },
    taskMessage('subagent:parent:tc:0', 'Step A'),
    agentText('Result A'),
    idle('end_turn')
  ])
  assert.deepEqual(child('subagent:parent:tc:1'), [
    { title: 'Step B', description: 'worker', ...RUNNING },
    taskMessage('subagent:parent:tc:1', 'Step B'),
    agentText('Out of budget'),
    idle('error')
  ])
  tracker.dispose()
})

test(
  'SubagentTracker streams a foreground child from its session file',
  withTempDir(async dir => {
    const file = join(dir, 'child.jsonl')
    const { tracker, child } = createTracker()
    const childId = 'subagent:parent:tc:0'
    const progress = { index: 0, agent: 'scout', task: 'Audit login', sessionFile: file, status: 'running' }

    tracker.onToolStart('tc', 'subagent', { agent: 'scout', task: 'Audit login' })
    tracker.onToolUpdate('tc', { details: { mode: 'single', progress: [progress] } })
    assert.deepEqual(child(childId), [{ title: 'Audit login', description: 'scout', ...RUNNING }])

    writeFileSync(
      file,
      jsonl(
        { type: 'session', cwd: join(dir, 'worktree') },
        { type: 'session_info', name: 'Deep Audit' },
        userEntry('Audit login', 'entry-1')
      )
    )
    await waitFor(() => child(childId).length === 3)
    tracker.onToolUpdate('tc', { details: { mode: 'single', progress: [progress] } })
    appendFileSync(file, jsonl(assistantEntry('No issues found.')))
    tracker.onToolEnd(
      'tc',
      {
        details: { mode: 'single', results: [{ ...progress, status: undefined, exitCode: 0, finalOutput: 'unused' }] }
      },
      false
    )

    assert.deepEqual(child(childId), [
      { title: 'Audit login', description: 'scout', ...RUNNING },
      { title: 'Deep Audit', cwd: join(dir, 'worktree') },
      taskMessage(childId, 'Audit login', 'entry-1'),
      agentText('No issues found.'),
      idle('end_turn')
    ])
    tracker.dispose()
  })
)

test('SubagentTracker does not report a child as finished when its workflow returns without it', () => {
  const { tracker, child } = createTracker()
  const workflowChildren = (inventoryComplete: boolean, syncState: string) => ({
    inventoryComplete,
    children: [
      { childId: 'sync', agent: 'scout', state: syncState },
      { childId: 'background', agent: 'worker', state: 'running' }
    ]
  })

  tracker.onToolStart('tc', 'subagent', { workflow: 'dispatch' })
  tracker.onToolUpdate('tc', {
    details: { mode: 'workflow', results: [], workflowChildren: workflowChildren(false, 'running') }
  })
  tracker.onToolEnd(
    'tc',
    {
      details: {
        mode: 'workflow',
        results: [{ index: 0, workflowKey: 'sync', agent: 'scout', finalOutput: 'Done', exitCode: 0 }],
        workflowChildren: workflowChildren(true, 'completed')
      }
    },
    false
  )

  assert.deepEqual(child('subagent:parent:tc:sync').at(-1), idle('end_turn'))
  assert.deepEqual(child('subagent:parent:tc:background'), [
    { title: 'worker', ...RUNNING },
    { state: { state: 'unknown' } }
  ])
  tracker.dispose()
})

test('SubagentTracker reports running children as unknown once it stops following them', () => {
  const { tracker, child } = createTracker()
  tracker.onToolStart('tc', 'subagent', { agent: 'worker', task: 'Job' })
  tracker.onToolUpdate('tc', {
    details: { mode: 'single', progress: [{ index: 0, agent: 'worker', task: 'Job', status: 'running' }] }
  })
  tracker.dispose()

  assert.deepEqual(child('subagent:parent:tc:0'), [
    { title: 'Job', description: 'worker', ...RUNNING },
    { state: { state: 'unknown' } }
  ])
})

test('SubagentTracker reports children of a cancelled or failed tool call accordingly', () => {
  const { tracker, child } = createTracker()
  const running = (index: number) => ({ index, agent: 'worker', task: `Task ${index}`, status: 'running' })

  tracker.onToolStart('tc-cancel', 'subagent', {})
  tracker.onToolUpdate('tc-cancel', { details: { mode: 'parallel', progress: [running(0), running(1)] } })
  tracker.onParentCancelled()
  tracker.onToolEnd(
    'tc-cancel',
    { details: { mode: 'parallel', results: [{ index: 0, agent: 'worker', exitCode: 143, error: 'aborted' }] } },
    true
  )
  assert.deepEqual(child('subagent:parent:tc-cancel:0').slice(1), [
    taskMessage('subagent:parent:tc-cancel:0', 'Task 0'),
    agentText('aborted'),
    idle('cancelled')
  ])
  // A child the final result leaves out still gets the task it was known to have.
  assert.deepEqual(child('subagent:parent:tc-cancel:1').slice(1), [
    taskMessage('subagent:parent:tc-cancel:1', 'Task 1'),
    idle('cancelled')
  ])

  tracker.onToolStart('tc-fail', 'subagent', {})
  tracker.onToolUpdate('tc-fail', { details: { mode: 'single', progress: [running(0)] } })
  tracker.onToolEnd('tc-fail', { content: [{ type: 'text', text: 'crashed' }] }, true)
  assert.deepEqual(child('subagent:parent:tc-fail:0').at(-1), idle('error'))
  tracker.dispose()
})

test(
  'SubagentTracker follows a background run through status.json after its tool call returns',
  withTempDir(async dir => {
    const file = join(dir, 'child.jsonl')
    const { tracker, child } = createTracker()
    const childId = 'subagent:parent:tc:0'
    const step = { agent: 'worker', sessionName: 'Background job', sessionFile: file }
    const writeStatus = (state: string, status: string) =>
      writeFileSync(join(dir, 'status.json'), JSON.stringify({ state, steps: [{ ...step, status }] }))

    writeFileSync(file, jsonl(userEntry('Run the job', 'entry-1')))
    writeStatus('running', 'running')
    tracker.onToolStart('tc', 'subagent', { agent: 'worker', task: 'Run the job', async: true })
    tracker.onToolEnd('tc', { details: { mode: 'single', asyncDir: dir, results: [] } }, false)
    tracker.onParentCancelled()
    assert.deepEqual(child(childId), [
      { title: 'Background job', description: 'worker', ...RUNNING },
      taskMessage(childId, 'Run the job', 'entry-1')
    ])

    appendFileSync(file, jsonl(assistantEntry('Job finished')))
    writeStatus('complete', 'complete')
    await waitFor(() => child(childId).length === 4)
    assert.deepEqual(child(childId).slice(2), [agentText('Job finished'), idle('end_turn')])
    tracker.dispose()
  })
)

test(
  'SubagentTracker does not watch a background run whose launch failed',
  withTempDir(async dir => {
    const { tracker, published, child } = createTracker()
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'running', steps: [{ status: 'running' }] }))

    tracker.onToolStart('tc', 'subagent', { agent: 'worker', task: 'Job', async: true })
    tracker.onToolUpdate('tc', {
      details: { mode: 'single', progress: [{ index: 0, agent: 'worker', task: 'Job', status: 'running' }] }
    })
    tracker.onToolEnd('tc', { details: { mode: 'single', asyncDir: dir, results: [] } }, true)
    assert.deepEqual(child('subagent:parent:tc:0').at(-1), idle('error'))

    const count = published.length
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(published.length, count)
    tracker.dispose()
  })
)

test(
  'SubagentTracker reports unknown state when a background run can no longer be observed',
  withTempDir(async dir => {
    const { tracker, child } = createTracker()
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'running', steps: [{ status: 'running' }] }))

    tracker.onToolStart('tc', 'subagent', { agent: 'worker', task: 'Job', async: true })
    tracker.onToolEnd('tc', { details: { mode: 'single', asyncDir: dir, results: [] } }, false)
    rmSync(join(dir, 'status.json'))

    await waitFor(() => child('subagent:parent:tc:0').length === 2)
    assert.deepEqual(child('subagent:parent:tc:0'), [RUNNING, { state: { state: 'unknown' } }])
    tracker.dispose()
  })
)

test(
  'SubagentTracker gives workflow children the same session IDs live and on replay',
  withTempDir(dir => {
    const auditFile = join(dir, 'audit.jsonl')
    const fixFile = join(dir, 'fix.jsonl')
    writeFileSync(auditFile, jsonl(userEntry('Audit', 'entry-1'), assistantEntry('Audit ok')))
    writeFileSync(fixFile, jsonl(userEntry('Fix', 'entry-1'), assistantEntry('Fixed')))

    // Live updates list workflow children by childId only; the final result adds one result per
    // child, each with index 0 and the child's key.
    const workflowChildren = (state: string) => ({
      children: [
        { childId: 'audit', agent: 'scout', sessionFile: auditFile, state },
        { childId: 'fix', agent: 'worker', sessionFile: fixFile, state }
      ]
    })
    const final = {
      details: {
        mode: 'workflow',
        results: [
          { index: 0, workflowKey: 'audit', agent: 'scout', task: 'Audit', sessionFile: auditFile, exitCode: 0 },
          { index: 0, workflowKey: 'fix', agent: 'worker', task: 'Fix', sessionFile: fixFile, exitCode: 0 }
        ],
        workflowChildren: workflowChildren('completed')
      }
    }

    const live = createTracker()
    live.tracker.onToolStart('tc', 'subagent', { workflow: 'parallel' })
    live.tracker.onToolUpdate('tc', {
      details: { mode: 'workflow', results: [], workflowChildren: workflowChildren('running') }
    })
    live.tracker.onToolEnd('tc', final, false)
    assert.deepEqual(live.childIds(), ['subagent:parent:tc:audit', 'subagent:parent:tc:fix'])
    assert.deepEqual(live.child('subagent:parent:tc:fix').slice(1), [
      taskMessage('subagent:parent:tc:fix', 'Fix', 'entry-1'),
      agentText('Fixed'),
      { title: 'Fix', description: 'worker' },
      idle('end_turn')
    ])

    const replayed = createTracker()
    replayed.tracker.replay('tc', { workflow: 'parallel' }, final)
    assert.deepEqual(replayed.childIds(), live.childIds())
    assert.deepEqual(replayed.child('subagent:parent:tc:fix'), [
      { title: 'Fix', description: 'worker' },
      taskMessage('subagent:parent:tc:fix', 'Fix', 'entry-1'),
      agentText('Fixed')
    ])
    live.tracker.dispose()
    replayed.tracker.dispose()
  })
)

test(
  'SubagentTracker replays a background run without work state, then reports it on resume',
  withTempDir(async dir => {
    const file = join(dir, 'live.jsonl')
    const { tracker, child } = createTracker()
    const steps = (liveStatus: string) => [
      { agent: 'scout', description: 'Already done', status: 'complete' },
      { agent: 'worker', description: 'Still running', sessionFile: file, status: liveStatus }
    ]
    writeFileSync(file, jsonl(userEntry('Still running', 'entry-1')))
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'running', steps: steps('running') }))

    tracker.replay('tc', { tasks: [], async: true }, { details: { mode: 'parallel', asyncDir: dir, results: [] } })
    const replayedDone = [
      { title: 'Already done', description: 'scout' },
      taskMessage('subagent:parent:tc:0', 'Already done')
    ]
    const replayedLive = [
      { title: 'Still running', description: 'worker' },
      taskMessage('subagent:parent:tc:1', 'Still running', 'entry-1')
    ]
    assert.deepEqual(child('subagent:parent:tc:0'), replayedDone)
    assert.deepEqual(child('subagent:parent:tc:1'), replayedLive)

    // Nothing is watched until the load response has been sent.
    appendFileSync(file, jsonl(assistantEntry('Done now')))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(child('subagent:parent:tc:1'), replayedLive)

    tracker.resume()
    assert.deepEqual(child('subagent:parent:tc:0'), [...replayedDone, idle('end_turn')])
    assert.deepEqual(child('subagent:parent:tc:1'), [...replayedLive, RUNNING, agentText('Done now')])

    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'complete', steps: steps('complete') }))
    await waitFor(() => child('subagent:parent:tc:1').length === 5)
    assert.deepEqual(child('subagent:parent:tc:1').at(-1), idle('end_turn'))
    assert.equal(child('subagent:parent:tc:0').length, 3)
    tracker.dispose()
  })
)
