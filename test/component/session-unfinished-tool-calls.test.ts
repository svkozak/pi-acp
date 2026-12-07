import test from 'node:test'
import assert from 'node:assert/strict'

import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class ExitablePiRpcProcess extends FakePiRpcProcess {
  private exitHandlers: Array<(error: Error) => void> = []

  onExit(handler: (error: Error) => void): () => void {
    this.exitHandlers.push(handler)
    return () => {}
  }

  exit(error: Error) {
    for (const h of this.exitHandlers) h(error)
  }
}

function setup(proc = new FakePiRpcProcess()) {
  const conn = new FakeAgentSideConnection()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: []
  })
  const statuses = (toolCallId: string) =>
    conn.updates
      .map(u => u.update)
      .filter(
        u => (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.toolCallId === toolCallId
      )
      .map(u => ('status' in u ? u.status : undefined))
  return { session, statuses }
}

const tick = () => new Promise(r => setTimeout(r, 0))

test('a tool call whose stream was aborted is closed as failed when the run settles', async () => {
  const proc = new FakePiRpcProcess()
  const { session, statuses } = setup(proc)

  const result = session.prompt('write it')
  proc.emit({ type: 'agent_start' })
  // pi >= 0.84 slim events; on abort pi still sends toolcall_end, but never executes the call.
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 't1', toolName: 'write' }
  })
  await session.cancel()
  proc.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { type: 'toolCall', id: 't1', name: 'write', arguments: { path: 'sub' } }
    }
  })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  assert.equal(await result, 'cancelled')
  assert.deepEqual(statuses('t1'), ['pending', 'pending', 'failed'])
})

test('executed tool calls are not touched when the run settles', async () => {
  const proc = new FakePiRpcProcess()
  const { session, statuses } = setup(proc)

  const result = session.prompt('read it')
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.txt' } })
  proc.emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: { content: [] }, isError: false })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })

  assert.equal(await result, 'end_turn')
  assert.deepEqual(statuses('t1'), ['in_progress', 'completed'])
})

test('a running tool call is closed as failed when pi exits', async () => {
  const proc = new ExitablePiRpcProcess()
  const { session, statuses } = setup(proc)

  const result = session.prompt('run it')
  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.txt' } })
  await tick()
  proc.exit(new Error('pi process exited (code=1, signal=null)'))

  await assert.rejects(result)
  assert.deepEqual(statuses('t1'), ['in_progress', 'failed'])
})
