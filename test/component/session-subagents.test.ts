import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { preserveSubagentsCapabilityStream } from '../../src/acp/subagents.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

type AnyUpdate = Record<string, any>
type Sent = { sessionId: string; update: AnyUpdate }

function sent(conn: FakeAgentSideConnection): Sent[] {
  return conn.updates as unknown as Sent[]
}

/** The `subagent_update`s for one child and that child's own updates, in the order they were sent. */
function childUpdates(updates: Sent[], childSessionId: string): AnyUpdate[] {
  return updates
    .filter(({ sessionId, update }) =>
      update.sessionUpdate === 'subagent_update' ? update.sessionId === childSessionId : sessionId === childSessionId
    )
    .map(({ update }) => update)
}

function subagentUpdates(updates: Sent[]): AnyUpdate[] {
  return updates.map(({ update }) => update).filter(update => update.sessionUpdate === 'subagent_update')
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function jsonl(...entries: unknown[]): string {
  return entries.map(entry => `${JSON.stringify(entry)}\n`).join('')
}

function createTestSession(sessionId: string, supportsSubagents: boolean) {
  const proc = new FakePiRpcProcess()
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId,
    cwd: '/tmp/project',
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    supportsSubagents,
    subagentPollIntervalMs: 10
  })
  return { proc, conn, session }
}

/** Stubs the pi process and session store so `session/load` replays `messages`. */
function stubPiHistory(messages: unknown[]): () => void {
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => ({
    onEvent: () => () => {},
    dispose: () => {},
    getMessages: async () => ({ messages }),
    getAvailableThinkingLevels: async () => ['medium'],
    getAvailableModels: async () => ({ models: [] }),
    getState: async () => ({ thinkingLevel: 'medium' }),
    getCommands: async () => ({ commands: [] })
  })
  return () => {
    PiRpcProcess.spawn = originalSpawn
  }
}

function useFakeStore(agent: PiAcpAgent, sessionId: string): void {
  ;(agent as unknown as { store: unknown }).store = {
    get: () => ({ sessionId, cwd: '/tmp/project', sessionFile: '/tmp/parent.jsonl', updatedAt: '' }),
    upsert: () => {}
  }
}

const singleResult = {
  content: [{ type: 'text', text: 'All good' }],
  details: {
    mode: 'single',
    results: [{ index: 0, agent: 'scout', task: 'Check', finalOutput: 'All good', exitCode: 0 }]
  }
}

test('PiAcpSession: sends no subagent updates unless the client supports them', async () => {
  const { proc, conn, session } = createTestSession('parent', false)
  try {
    const turn = session.prompt('run a subagent')
    proc.emit({ type: 'tool_execution_start', toolCallId: 'tc', toolName: 'subagent', args: { agent: 'scout' } })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc',
      toolName: 'subagent',
      isError: false,
      result: singleResult
    })
    proc.emit({ type: 'agent_settled' })
    await turn

    assert.deepEqual(subagentUpdates(sent(conn)), [])
    assert.ok(sent(conn).every(({ sessionId }) => sessionId === 'parent'))
  } finally {
    session.dispose()
  }
})

test('PiAcpSession: announces a subagent, streams its transcript, and reports cancellation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-subagent-'))
  const childFile = join(dir, 'child.jsonl')
  const childId = 'subagent:parent:tc:0'
  const { proc, conn, session } = createTestSession('parent', true)

  try {
    writeFileSync(childFile, jsonl({ type: 'message', id: 'm1', message: { role: 'user', content: 'Audit login' } }))

    const turn = session.prompt('audit login')
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc',
      toolName: 'subagent',
      args: { agent: 'scout', task: 'Audit login' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'tc',
      toolName: 'subagent',
      partialResult: {
        content: [{ type: 'text', text: 'running...' }],
        details: {
          mode: 'single',
          progress: [{ index: 0, agent: 'scout', task: 'Audit login', sessionFile: childFile, status: 'running' }]
        }
      }
    })

    appendFileSync(
      childFile,
      jsonl({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Checking auth.ts' }] } })
    )
    await waitFor(() => childUpdates(sent(conn), childId).length === 3)

    await session.cancel()
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc',
      toolName: 'subagent',
      isError: true,
      result: { content: [{ type: 'text', text: 'aborted' }] }
    })
    proc.emit({ type: 'agent_settled' })
    assert.equal(await turn, 'cancelled')

    assert.deepEqual(childUpdates(sent(conn), childId), [
      {
        sessionUpdate: 'subagent_update',
        sessionId: childId,
        title: 'Audit login',
        description: 'scout',
        state: { state: 'running' }
      },
      {
        sessionUpdate: 'session_message',
        messageId: 'm1',
        senderSessionId: 'parent',
        recipientSessionId: childId,
        content: [{ type: 'text', text: 'Audit login' }]
      },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking auth.ts' } },
      { sessionUpdate: 'subagent_update', sessionId: childId, state: { state: 'idle', stopReason: 'cancelled' } }
    ])
    // The parent's own tool call is still reported as before.
    assert.ok(
      sent(conn).some(({ sessionId, update }) => sessionId === 'parent' && update.sessionUpdate === 'tool_call')
    )
  } finally {
    session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAcpAgent: session/load replays subagents in place and resumes background runs after responding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-load-subagent-'))
  const doneFile = join(dir, 'done.jsonl')
  const liveFile = join(dir, 'live.jsonl')
  const asyncDir = join(dir, 'async')
  const writeStatus = (state: string, status: string) =>
    writeFileSync(
      join(asyncDir, 'status.json'),
      JSON.stringify({ state, steps: [{ agent: 'tester', sessionName: 'Run tests', sessionFile: liveFile, status }] })
    )

  writeFileSync(
    doneFile,
    jsonl(
      { type: 'session_info', name: 'Completed Scout' },
      { type: 'message', id: 'm1', message: { role: 'user', content: 'Find bug' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Bug in x.ts' }] } }
    )
  )
  writeFileSync(liveFile, jsonl({ type: 'message', id: 'm1', message: { role: 'user', content: 'Run tests' } }))
  mkdirSync(asyncDir)
  writeStatus('running', 'running')

  const toolResult = (toolCallId: string, details: unknown) => ({
    role: 'toolResult',
    toolCallId,
    toolName: 'subagent',
    isError: false,
    content: [{ type: 'text', text: 'ok' }],
    details
  })
  const restore = stubPiHistory([
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc-done', name: 'subagent', arguments: { agent: 'scout', task: 'Find bug' } },
        { type: 'toolCall', id: 'tc-status', name: 'subagent', arguments: { action: 'status', id: 'r1' } },
        { type: 'toolCall', id: 'tc-live', name: 'subagent', arguments: { agent: 'tester', async: true } }
      ]
    },
    toolResult('tc-done', {
      mode: 'single',
      results: [{ index: 0, agent: 'scout', task: 'Find bug', sessionFile: doneFile, exitCode: 0 }]
    }),
    toolResult('tc-status', { mode: 'single', results: [{ index: 0, agent: 'scout', task: 'Find bug', exitCode: 0 }] }),
    toolResult('tc-live', { mode: 'single', asyncDir, results: [] }),
    { role: 'assistant', content: [{ type: 'text', text: 'Tests are running.' }] }
  ])

  const load = async (clientCapabilities: Record<string, unknown>) => {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    useFakeStore(agent, 's-load')
    await agent.initialize({ protocolVersion: 1, clientCapabilities } as never)
    await agent.loadSession({ sessionId: 's-load', cwd: '/tmp/project', mcpServers: [] } as never)
    return { agent, conn }
  }

  try {
    const unsupported = await load({})
    assert.deepEqual(subagentUpdates(sent(unsupported.conn)), [])
    unsupported.agent.dispose()

    const { agent, conn } = await load({ subagents: {} })
    try {
      const replayed = [...sent(conn)]
      const doneId = 'subagent:s-load:tc-done:0'
      const liveId = 'subagent:s-load:tc-live:0'

      assert.deepEqual(childUpdates(replayed, doneId), [
        { sessionUpdate: 'subagent_update', sessionId: doneId, title: 'Completed Scout', description: 'scout' },
        {
          sessionUpdate: 'session_message',
          messageId: 'm1',
          senderSessionId: 's-load',
          recipientSessionId: doneId,
          content: [{ type: 'text', text: 'Find bug' }]
        },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Bug in x.ts' } }
      ])
      assert.deepEqual(
        subagentUpdates(replayed).map(update => [update.sessionId, update.state]),
        [
          [doneId, undefined],
          [liveId, undefined]
        ]
      )

      // Each child's history sits between its tool call and the history that follows.
      const position = (match: (item: Sent) => boolean) => replayed.findIndex(match)
      const toolCallAt = (toolCallId: string) =>
        position(({ update }) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === toolCallId)
      const doneAt = position(({ sessionId }) => sessionId === doneId)
      const liveAt = position(({ sessionId }) => sessionId === liveId)
      const closingMessageAt = position(({ update }) => update.content?.text === 'Tests are running.')
      assert.ok(toolCallAt('tc-done') < doneAt && doneAt < toolCallAt('tc-status'))
      assert.ok(toolCallAt('tc-live') < liveAt && liveAt < closingMessageAt)

      // Current work state follows the response, and the background run is watched again.
      await waitFor(() => childUpdates(sent(conn), liveId).at(-1)?.state?.state === 'running')
      appendFileSync(
        liveFile,
        jsonl({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'All green' }] } })
      )
      writeStatus('complete', 'complete')
      await waitFor(() => childUpdates(sent(conn), liveId).at(-1)?.state?.state === 'idle')
      assert.deepEqual(childUpdates(sent(conn), liveId).at(-2), {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'All green' }
      })
    } finally {
      agent.dispose()
    }
  } finally {
    restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stdio: the subagents capability survives SDK validation of initialize', async () => {
  const restore = stubPiHistory([
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc', name: 'subagent', arguments: { agent: 'scout', task: 'Check' } }]
    },
    { role: 'toolResult', toolCallId: 'tc', toolName: 'subagent', isError: false, ...singleResult }
  ])

  /** Runs initialize and session/load over a real ndjson stream and returns what the agent wrote. */
  const handshake = async (clientCapabilities: Record<string, unknown>) => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let toAgent!: ReadableStreamDefaultController<Uint8Array>
    const incoming = new ReadableStream<Uint8Array>({
      start(controller) {
        toAgent = controller
      }
    })

    let buffered = ''
    const written: AnyUpdate[] = []
    const outgoing = new WritableStream<Uint8Array>({
      write(chunk) {
        const lines = (buffered + decoder.decode(chunk, { stream: true })).split('\n')
        buffered = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim()) written.push(JSON.parse(line))
        }
      }
    })

    let agent: PiAcpAgent | undefined
    new AgentSideConnection(
      conn => {
        agent = new PiAcpAgent(conn)
        useFakeStore(agent, 's-wire')
        return agent
      },
      preserveSubagentsCapabilityStream(ndJsonStream(outgoing, incoming))
    )

    const request = async (id: number, method: string, params: unknown) => {
      toAgent.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`))
      await waitFor(() => written.some(message => message.id === id))
    }

    try {
      await request(1, 'initialize', { protocolVersion: 1, clientCapabilities })
      await request(2, 'session/load', { sessionId: 's-wire', cwd: '/tmp/project', mcpServers: [] })
      // The agent keeps writing after it responds; closing the stream under it would reject those writes.
      await waitFor(() => written.some(m => m.params?.update?.sessionUpdate === 'available_commands_update'))
      return written
    } finally {
      toAgent.close()
      agent?.dispose()
    }
  }

  const announcesChild = (written: AnyUpdate[]) =>
    written.some(
      message =>
        message.method === 'session/update' &&
        message.params.update.sessionUpdate === 'subagent_update' &&
        message.params.update.sessionId === 'subagent:s-wire:tc:0'
    )

  try {
    const supported = await handshake({ subagents: {}, _meta: { 'terminal-auth': true } })
    assert.ok(announcesChild(supported))
    // The client's own `_meta` still reaches the agent.
    const initialized = supported.find(message => message.id === 1)
    assert.ok(initialized?.result.authMethods.some((method: AnyUpdate) => method._meta?.['terminal-auth']))

    assert.equal(announcesChild(await handshake({})), false)
    assert.equal(announcesChild(await handshake({ _meta: { piAcpSubagents: true } })), false)
  } finally {
    restore()
  }
})
