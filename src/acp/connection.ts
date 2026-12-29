import {
  agent as createAgentApp,
  methods,
  type AgentApp,
  type AgentConnection,
  type AgentContext,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type Stream
} from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from './agent.js'
import type { PiAcpSession, TurnOutcome } from './session.js'

/** Where an update comes from. ACP v1 has no use for it; ACP v2 gives messages IDs. */
export type UpdateOrigin = {
  /** The pi message, or content block of one, that the update shows (see piMessageKey). */
  messageKey?: string
  /** An extension's message. pi saves it under another timestamp, so it has no key. */
  customMessage?: unknown
  /** The update repeats the session's history. */
  replayed?: boolean
  /** Images of a replayed user message, whose update holds only its text. */
  images?: ContentBlock[]
  /** A command's output so far replaces what was sent, because pi keeps only the end of a long one. */
  replacesOutput?: boolean
}

/** pi goes on without an answer after `timeout` milliseconds. */
export type DialogOptions = { timeout?: number }

/** The client-side ACP methods this adapter calls. */
export interface AcpClient {
  sessionUpdate(params: SessionNotification, origin?: UpdateOrigin): Promise<void>
  requestPermission(params: RequestPermissionRequest, options?: DialogOptions): Promise<RequestPermissionResponse>
  createElicitation(params: CreateElicitationRequest, options?: DialogOptions): Promise<CreateElicitationResponse>
  /** pi started a run that no prompt asked for or, with an outcome, ended it. ACP v1 can't report one. */
  untrackedRun?(session: PiAcpSession, outcome?: TurnOutcome): void
}

function toAcpClient(client: AgentContext): AcpClient {
  return {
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
  const connection = piAcpAgentApp(created => (agent = created), createAgent).connect(stream)
  return { agent, connection }
}

/** The ACP v1 app. Each connection gets its own `PiAcpAgent`. */
export function piAcpAgentApp(
  onAgent: (agent: PiAcpAgent) => void,
  createAgent: (client: AcpClient) => PiAcpAgent = client => new PiAcpAgent(client)
): AgentApp {
  let agent!: PiAcpAgent

  return createAgentApp({ name: 'pi-acp' })
    .onConnect(({ client }) => {
      agent = createAgent(toAcpClient(client))
      onAgent(agent)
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
}
