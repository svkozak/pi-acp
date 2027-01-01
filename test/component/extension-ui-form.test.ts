import test from 'node:test'
import assert from 'node:assert/strict'
import { RequestError, CreateElicitationRequest, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { FormElicitationSupport } from '../../src/acp/extension-ui-form.js'
import { PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function setup(formElicitation: FormElicitationSupport = { enabled: true }, opts: { announced?: boolean } = {}) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn),
    announced: opts.announced,
    formElicitation
  })
  return { conn, proc, session }
}

const tick = () => new Promise(r => setTimeout(r, 0))

function field(request: CreateElicitationRequest | undefined) {
  assert.ok(request && CreateElicitationRequest.isForm(request))
  return request.requestedSchema.properties?.value
}

function toolCallStatuses(conn: FakeAgentSideConnection, toolCallId: string) {
  return conn.updates.flatMap(({ update }: { update: SessionUpdate }) =>
    (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
    update.toolCallId === toolCallId
      ? [update.status]
      : []
  )
}

test('extension select becomes an enum form when the client supports forms', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: { value: 'Beta' } }

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'select', title: 'Pick one', options: ['Alpha', 'Beta'] })
  await tick()

  assert.equal(conn.permissionRequests.length, 0)
  assert.deepEqual(conn.elicitationRequests, [
    {
      mode: 'form',
      sessionId: 's1',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: {
          value: {
            type: 'string',
            title: 'Choice',
            oneOf: [
              { const: 'Alpha', title: 'Alpha' },
              { const: 'Beta', title: 'Beta' }
            ]
          }
        },
        required: ['value']
      }
    }
  ])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', value: 'Beta' }])
})

test('extension confirm becomes a boolean form', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: { value: false } }

  proc.emit({ type: 'extension_ui_request', id: 'u2', method: 'confirm', title: 'Clear?', message: 'All gone.' })
  await tick()

  assert.equal(conn.elicitationRequests[0]?.message, 'Clear?\n\nAll gone.')
  assert.deepEqual(field(conn.elicitationRequests[0]), { type: 'boolean', title: 'Confirm', default: false })
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u2', confirmed: false }])
})

test('an accepted confirm form without a value answers no rather than cancelling', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: {} }

  proc.emit({ type: 'extension_ui_request', id: 'u2b', method: 'confirm', title: 'Clear?' })
  await tick()

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u2b', confirmed: false }])
})

test('extension input and editor become a text form with placeholder and prefill', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: { value: 'typed' } }

  proc.emit({ type: 'extension_ui_request', id: 'u3', method: 'input', title: 'Name', placeholder: 'your name' })
  await tick()
  proc.emit({ type: 'extension_ui_request', id: 'u4', method: 'editor', title: 'Edit', prefill: 'a\nb' })
  await tick()

  const [input, editor] = conn.elicitationRequests
  assert.deepEqual(field(input), {
    type: 'string',
    title: 'Answer',
    description: 'your name'
  })
  assert.deepEqual(field(editor), { type: 'string', title: 'Answer', default: 'a\nb' })
  assert.deepEqual(proc.extensionUiResponses, [
    { id: 'u3', value: 'typed' },
    { id: 'u4', value: 'typed' }
  ])
})

test('an accepted input form with no text answers with an empty string', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: {} }

  proc.emit({ type: 'extension_ui_request', id: 'u5', method: 'input', title: 'Name' })
  await tick()

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u5', value: '' }])
})

test('declined and cancelled forms cancel the pi dialog without asking again', async () => {
  for (const action of ['decline', 'cancel'] as const) {
    const { conn, proc } = setup()
    conn.nextElicitationResponse = { action }

    proc.emit({ type: 'extension_ui_request', id: 'u6', method: 'select', title: 'Pick', options: ['A'] })
    await tick()

    assert.equal(conn.permissionRequests.length, 0)
    assert.deepEqual(proc.extensionUiResponses, [{ id: 'u6', cancelled: true }])
  }
})

test('an accepted answer that is not one of the options cancels', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: { value: 'Zeta' } }

  proc.emit({ type: 'extension_ui_request', id: 'u7', method: 'select', title: 'Pick', options: ['A', 'B'] })
  await tick()

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u7', cancelled: true }])
})

test('a client that abstains with -32601 falls back to permissions and is not asked again', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = RequestError.methodNotFound('elicitation/create')
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-0' } }

  proc.emit({ type: 'extension_ui_request', id: 'u8', method: 'select', title: 'Pick', options: ['A', 'B'] })
  await tick()
  proc.emit({ type: 'extension_ui_request', id: 'u9', method: 'select', title: 'Pick', options: ['A', 'B'] })
  await tick()

  assert.equal(conn.elicitationRequests.length, 1)
  assert.equal(conn.permissionRequests.length, 2)
  assert.deepEqual(proc.extensionUiResponses, [
    { id: 'u8', value: 'A' },
    { id: 'u9', value: 'A' }
  ])
})

test('any other elicitation error cancels the dialog instead of asking twice', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = new Error('boom')

  proc.emit({ type: 'extension_ui_request', id: 'u10', method: 'confirm', title: 'Sure?' })
  await tick()

  assert.equal(conn.permissionRequests.length, 0)
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u10', cancelled: true }])
})

test('without form support the permission bridge and the input fallback are unchanged', async () => {
  const { conn, proc } = setup({ enabled: false })
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-1' } }

  proc.emit({ type: 'extension_ui_request', id: 'u11', method: 'select', title: 'Pick', options: ['A', 'B'] })
  await tick()
  proc.emit({ type: 'extension_ui_request', id: 'u12', method: 'input', title: 'Name' })
  await tick()

  assert.equal(conn.elicitationRequests.length, 0)
  assert.deepEqual(proc.extensionUiResponses, [
    { id: 'u11', value: 'B' },
    { id: 'u12', cancelled: true }
  ])
})

test('a select with duplicate options is not expressible as a form and uses permissions', async () => {
  const { conn, proc } = setup()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-0' } }

  proc.emit({ type: 'extension_ui_request', id: 'u13', method: 'select', title: 'Pick', options: ['A', 'A'] })
  await tick()

  assert.equal(conn.elicitationRequests.length, 0)
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u13', value: 'A' }])
})

test('a -32601 from the client turns forms off for every session', async () => {
  const shared: FormElicitationSupport = { enabled: true }
  const first = setup(shared)
  first.conn.nextElicitationResponse = RequestError.methodNotFound('elicitation/create')
  first.conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'yes' } }
  first.proc.emit({ type: 'extension_ui_request', id: 'u14', method: 'confirm', title: 'Sure?' })
  await tick()

  const second = setup(shared)
  second.conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'yes' } }
  second.proc.emit({ type: 'extension_ui_request', id: 'u15', method: 'confirm', title: 'Sure?' })
  await tick()

  assert.equal(shared.enabled, false)
  assert.equal(second.conn.elicitationRequests.length, 0)
  assert.deepEqual(second.proc.extensionUiResponses, [{ id: 'u15', confirmed: true }])
})

for (const [option, statuses] of [
  ['Allow', ['in_progress', 'pending', 'in_progress']],
  ['Deny', ['in_progress', 'pending']]
] as const) {
  test(`a tool held by a select form resumes only on an allow-like option (${option})`, async () => {
    const { conn, proc } = setup()
    conn.nextElicitationResponse = { action: 'accept', content: { value: option } }

    proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } })
    proc.emit({ type: 'extension_ui_request', id: 'u16', method: 'select', title: 'Run?', options: ['Allow', 'Deny'] })
    await tick()

    assert.deepEqual(toolCallStatuses(conn, 't1'), statuses)
  })
}

test('a tool is held while an input form is open', async () => {
  const { conn, proc } = setup()
  conn.nextElicitationResponse = { action: 'accept', content: { value: 'fix: typo' } }

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'git commit' } })
  proc.emit({ type: 'extension_ui_request', id: 'u17', method: 'input', title: 'Commit message' })
  await tick()

  assert.deepEqual(toolCallStatuses(conn, 't1'), ['in_progress', 'pending', 'in_progress'])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u17', value: 'fix: typo' }])
})

test('an input form waits until the client knows the session', async () => {
  const { conn, proc, session } = setup({ enabled: true }, { announced: false })
  conn.nextElicitationResponse = { action: 'accept', content: { value: 'x' } }

  proc.emit({ type: 'extension_ui_request', id: 'u18', method: 'input', title: 'Name' })
  await tick()
  assert.equal(conn.elicitationRequests.length, 0)

  session.announce()
  await tick()
  assert.equal(conn.elicitationRequests.length, 1)
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u18', value: 'x' }])
})

test('session/cancel revokes an in-flight extension confirm permission approval', async () => {
  const { conn, proc, session } = setup({ enabled: false })
  let resolvePermission!: (res: { outcome: { outcome: 'selected'; optionId: string } }) => void
  conn.requestPermission = async () =>
    new Promise(resolve => {
      resolvePermission = resolve
    })

  proc.emit({
    type: 'extension_ui_request',
    id: 'u-cancel-perm',
    method: 'confirm',
    title: 'Run?',
    message: 'Proceed?'
  })
  await tick()

  await session.cancel()
  resolvePermission({ outcome: { outcome: 'selected', optionId: 'yes' } })
  await tick()

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u-cancel-perm', cancelled: true }])
})

test('session/cancel revokes an in-flight extension form elicitation approval', async () => {
  const { conn, proc, session } = setup({ enabled: true })
  let resolveElicitation!: (res: { action: 'accept'; content: { value: boolean } }) => void
  conn.createElicitation = async () =>
    new Promise(resolve => {
      resolveElicitation = resolve
    })

  proc.emit({
    type: 'extension_ui_request',
    id: 'u-cancel-form',
    method: 'confirm',
    title: 'Run?',
    message: 'Proceed?'
  })
  await tick()

  await session.cancel()
  resolveElicitation({ action: 'accept', content: { value: true } })
  await tick()

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u-cancel-form', cancelled: true }])
})
