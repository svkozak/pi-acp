import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  client as createClientApp,
  methods,
  ndJsonStream,
  type CreateElicitationResponse
} from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { connectPiAcpAgent, type AcpClient } from '../../src/acp/connection.js'

const cwd = process.cwd()
const sessionId = 's1'

async function setup(t: TestContext, elicitation?: () => CreateElicitationResponse) {
  const pipe = () =>
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        t.after(() => controller.terminate())
      }
    })
  const toAgent = pipe()
  const toClient = pipe()

  const app = createClientApp()
  if (elicitation) app.onRequest(methods.client.elicitation.create, elicitation)
  const { agent: peer } = app.connect(ndJsonStream(toAgent.writable, toClient.readable))

  let client!: AcpClient
  const { agent } = connectPiAcpAgent(ndJsonStream(toClient.writable, toAgent.readable), c => {
    client = c
    return new PiAcpAgent(c)
  })
  t.after(() => agent.dispose())
  await peer.request(methods.agent.initialize, { protocolVersion: 1 })
  return { agent, client, peer }
}

const { session } = methods.agent
const prompt = [{ type: 'text' as const, text: 'hi' }]
const routes = [
  [session.new, 'newSession', { cwd, mcpServers: [] }, { sessionId }],
  [session.load, 'loadSession', { sessionId, cwd, mcpServers: [] }, {}],
  [session.resume, 'resumeSession', { sessionId, cwd, mcpServers: [] }, {}],
  [session.fork, 'unstable_forkSession', { sessionId, cwd, mcpServers: [] }, { sessionId: 's2' }],
  [session.list, 'listSessions', { cwd }, { sessions: [] }],
  [session.close, 'closeSession', { sessionId }, {}],
  [session.delete, 'deleteSession', { sessionId }, {}],
  [session.setTitle, 'setSessionTitle', { sessionId, title: 'Work' }, { title: 'Work' }],
  [session.setMode, 'setSessionMode', { sessionId, modeId: 'high' }, {}],
  [
    session.setConfigOption,
    'setSessionConfigOption',
    { sessionId, configId: 'model', value: 'm' },
    { configOptions: [] }
  ],
  [session.prompt, 'prompt', { sessionId, prompt }, { stopReason: 'end_turn' }]
] as const

for (const [method, handler, params, result] of routes) {
  test(`ACP routes ${method} to ${handler}`, { timeout: 3000 }, async t => {
    const { agent, peer } = await setup(t)
    const mock = t.mock.method(agent, handler, async () => result)
    assert.deepEqual(await peer.request<unknown>(method as string, params), result)
    assert.equal(mock.mock.callCount(), 1)
    const received = mock.mock.calls[0]?.arguments[0] as unknown as Record<string, unknown>
    for (const [key, value] of Object.entries(params)) assert.deepEqual(received[key], value)
  })
}

test('session/set_title rejects blank titles and identifies unknown sessions', async t => {
  const { peer } = await setup(t)
  await assert.rejects(peer.request(session.setTitle, { sessionId, title: ' \r\n ' }), {
    code: -32602,
    message: /title/i
  })
  await assert.rejects(peer.request(session.setTitle, { sessionId, title: 'Work' }), {
    code: -32002,
    data: { sessionId }
  })
})

test('ACP answers authenticate with an empty object', { timeout: 3000 }, async t => {
  const { peer } = await setup(t)
  assert.deepEqual(await peer.request(methods.agent.authenticate, { methodId: 'pi_terminal_login' }), {})
})

test('ACP delivers session/cancel while a prompt is running', { timeout: 3000 }, async t => {
  const { agent, peer } = await setup(t)
  let finish!: () => void
  const cancelled = new Promise<void>(resolve => (finish = resolve))
  t.mock.method(agent, 'prompt', async () => {
    await cancelled
    return { stopReason: 'cancelled' as const }
  })
  t.mock.method(agent, 'cancel', async () => finish())

  const turn = peer.request(session.prompt, { sessionId, prompt })
  await peer.notify(session.cancel, { sessionId })
  assert.deepEqual(await turn, { stopReason: 'cancelled' })
})

test('ACP passes extension methods through and rejects unknown ones', { timeout: 3000 }, async t => {
  const { peer } = await setup(t)
  await assert.rejects(peer.request('_session/steering', {}), { code: -32602 })
  await assert.rejects(peer.request('_session/steering'), { code: -32602 })
  await assert.rejects(peer.request('_unknown/method', {}), { code: -32601 })
})

const elicitation = {
  mode: 'form' as const,
  sessionId,
  message: 'Name?',
  requestedSchema: { type: 'object' as const, properties: { value: { type: 'string' as const } } }
}

test('ACP elicitation keeps null field values and reports unsupported clients', { timeout: 3000 }, async t => {
  // Some clients send null for a field left empty, which the SDK's types do not allow.
  const answer = { action: 'accept', content: { value: null } } as unknown as CreateElicitationResponse
  const supported = await setup(t, () => answer)
  assert.deepEqual(await supported.client.createElicitation(elicitation), answer)

  const unsupported = await setup(t)
  await assert.rejects(unsupported.client.createElicitation(elicitation), { name: 'RequestError', code: -32601 })
})
