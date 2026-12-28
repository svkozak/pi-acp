import {
  agent as createAgentApp,
  methods,
  type AgentConnection,
  type AgentContext,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type Stream
} from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from './agent.js'

/** The client-side ACP methods this adapter calls. */
export interface AcpClient {
  notify?(method: string, params: Record<string, unknown>): Promise<void>
  sessionUpdate(params: SessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  createElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse>
}

function toAcpClient(client: AgentContext): AcpClient {
  return {
    notify: (method, params) => client.notify(method, params),
    sessionUpdate: params => client.notify(methods.client.session.update, params),
    requestPermission: params => client.request(methods.client.session.requestPermission, params),
    createElicitation: params => client.request(methods.client.elicitation.create, params)
  }
}

function toRecord(params: unknown): Record<string, unknown> {
  return typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
}

/** Serves one `PiAcpAgent` over the stream. */
export function connectPiAcpAgent(
  stream: Stream,
  createAgent: (client: AcpClient) => PiAcpAgent = client => new PiAcpAgent(client)
): { agent: PiAcpAgent; connection: AgentConnection } {
  // Assigned by onConnect, which the SDK runs before it dispatches the first message.
  let agent!: PiAcpAgent

  const connection = createAgentApp({ name: 'pi-acp' })
    .onConnect(({ client }) => {
      agent = createAgent(toAcpClient(client))
    })
    .onRequest(methods.agent.initialize, ({ params }) => agent.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => agent.authenticate(params))
    .onRequest(methods.agent.session.new, ({ params }) => agent.newSession(params))
    .onRequest(methods.agent.session.load, ({ params }) => agent.loadSession(params))
    .onRequest(methods.agent.session.resume, ({ params }) => agent.resumeSession(params))
    .onRequest(methods.agent.session.fork, ({ params }) => agent.unstable_forkSession(params))
    .onRequest(methods.agent.session.list, ({ params }) => agent.listSessions(params))
    .onRequest(methods.agent.session.close, ({ params }) => agent.closeSession(params))
    .onRequest(methods.agent.session.delete, ({ params }) => agent.deleteSession(params))
    .onRequest(methods.agent.session.setMode, ({ params }) => agent.setSessionMode(params))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => agent.setSessionConfigOption(params))
    .onRequest(methods.agent.session.prompt, ({ params }) => agent.prompt(params))
    .onRequest('*', ({ method, params }) => agent.extMethod(method, toRecord(params)))
    .onNotification(methods.agent.session.cancel, ({ params }) => agent.cancel(params))
    .connect(stream)

  return { agent, connection }
}
