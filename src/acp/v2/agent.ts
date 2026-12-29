import type * as v1 from '@agentclientprotocol/sdk/unstable'
import {
  agent as createAgentApp,
  assertSupportedMcpServers,
  methods,
  RequestError,
  type AgentApp,
  type AgentContext
} from '@agentclientprotocol/sdk/experimental/v2'
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { getSessionConfiguration, isBuiltinCommand, PiAcpAgent } from '../agent.js'
import { getAuthMethods } from '../auth.js'
import type { AcpClient } from '../connection.js'
import { toPromptError } from '../prompt-error.js'
import type { PiAcpSession, TurnObserver } from '../session.js'
import { PromptLog } from './prompt-log.js'
import { V2Session } from './session.js'
import { toV2Commands, toV2ConfigOptions } from './updates.js'

const AUTH_REQUIRED = -32000

/**
 * Serves ACP v2 (preview). pi and its sessions are run by the same `PiAcpAgent` and `PiAcpSession`
 * as for v1; this class and `V2Session` hold what the two versions do differently.
 */
export class PiAcpV2Agent {
  private readonly agent: PiAcpAgent
  /** The sessions the client created or resumed on this connection and has not closed. */
  private readonly sessions = new Map<string, V2Session>()

  constructor(private readonly client: AgentContext) {
    this.agent = new PiAcpAgent(this.toAcpClient())
  }

  dispose(): void {
    this.agent.dispose()
  }

  async initialize({ capabilities }: v2.InitializeRequest): Promise<v2.InitializeResponse> {
    const { agentInfo, agentCapabilities } = await this.agent.initialize({
      protocolVersion: 1,
      clientCapabilities: capabilities?.elicitation?.form ? { elicitation: { form: {} } } : {}
    })
    const { image, embeddedContext } = agentCapabilities?.promptCapabilities ?? {}
    return {
      protocolVersion: 2,
      info: agentInfo as v2.Implementation,
      capabilities: {
        session: {
          prompt: { ...(image ? { image: {} } : {}), ...(embeddedContext ? { embeddedContext: {} } : {}) },
          delete: {}
        }
      },
      authMethods: capabilities?.auth?.terminal ? toV2AuthMethods(getAuthMethods()) : []
    }
  }

  async newSession(params: v2.NewSessionRequest): Promise<v2.NewSessionResponse> {
    checkSetup(params)
    const opened = this.agent.openSession({ cwd: params.cwd, mcpServers: [] })
    const { session: pi, response, availableCommands } = await opened.catch(error => Promise.reject(toV2Error(error)))
    this.track(pi)

    // Clients ignore updates for a session they don't know yet, so these follow the response.
    setTimeout(() => {
      pi.announce()
      void pi.publishContextUsage()
    }, 0)
    return {
      sessionId: pi.sessionId,
      configOptions: toV2ConfigOptions(response.configOptions),
      availableCommands: toV2Commands(availableCommands)
    }
  }

  async resumeSession(params: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    checkSetup(params)
    const { sessionId, cwd, replayFrom } = params
    if (replayFrom && replayFrom.type !== 'start') {
      throw RequestError.invalidParams({ replayFrom }, 'Only replayFrom "start" is supported')
    }
    if (!this.agent.hasSession(sessionId)) throw RequestError.sessionNotFound(sessionId)
    if (this.sessions.get(sessionId)?.pi.cwd !== cwd) await this.closeSession({ sessionId })

    const wasOpen = this.sessions.has(sessionId)
    try {
      const session = this.track(await this.agent.restoreSession(sessionId, { cwd, announce: false }))
      const { session: pi, response } = await session.whileReplaying(() =>
        this.agent.attachSession(
          { sessionId, cwd, mcpServers: [] },
          {
            replayHistory: Boolean(replayFrom),
            replayImages: true,
            keepLive: true,
            onReplayed: async () => {
              if (replayFrom) await session.completeReplay()
            }
          }
        )
      )
      session.pi = pi
      const availableCommands = await this.agent.listCommands(pi)
      session.synchronize()
      await pi.flushEmits()

      setTimeout(() => void pi.publishContextUsage(), 0)
      return {
        configOptions: toV2ConfigOptions(response.configOptions ?? []),
        availableCommands: toV2Commands(availableCommands)
      }
    } catch (error) {
      // A session that was open before goes on, unless pi is gone.
      if (!wasOpen || this.sessions.get(sessionId)?.pi.isClosed) await this.closeSession({ sessionId })
      throw toV2Error(error)
    }
  }

  async listSessions({ cwd, cursor }: v2.ListSessionsRequest): Promise<v2.ListSessionsResponse> {
    if (cwd) checkAbsolute(cwd)
    if (cursor && !/^\d+$/.test(cursor)) throw RequestError.invalidParams({ cursor }, 'Unknown cursor')
    const { sessions, nextCursor } = await this.agent.listSessions({ cwd, cursor }, { defaultCwd: null })
    return { sessions: sessions as v2.SessionInfo[], nextCursor }
  }

  async closeSession({ sessionId }: v2.CloseSessionRequest): Promise<v2.CloseSessionResponse> {
    await this.sessions.get(sessionId)?.finish()
    await this.agent.closeSession({ sessionId })
    this.sessions.delete(sessionId)
    return {}
  }

  async deleteSession({ sessionId }: v2.DeleteSessionRequest): Promise<v2.DeleteSessionResponse> {
    await this.closeSession({ sessionId })
    await this.agent.deleteSession({ sessionId })
    return {}
  }

  async setConfigOption(params: v2.SetSessionConfigOptionRequest): Promise<v2.SetSessionConfigOptionResponse> {
    const { sessionId, configId, value } = params
    this.session(sessionId)
    const pi = await this.agent.restoreSession(sessionId)
    this.track(pi)
    const { configOptions } = await getSessionConfiguration(pi.proc)
    const option = configOptions.find(({ id }) => id === configId)
    if (!option) throw RequestError.invalidParams({ configId }, 'Unknown config option')
    if (params.type !== 'id' || !configValues(option).includes(value as string)) {
      throw RequestError.invalidParams({ configId, value }, 'Unknown value for this config option')
    }
    const changed = await this.agent.setSessionConfigOption({ sessionId, configId, value: value as string })
    return { configOptions: toV2ConfigOptions(changed.configOptions) }
  }

  async prompt(params: v2.PromptRequest): Promise<v2.PromptResponse> {
    const session = this.session(params.sessionId)
    this.checkPrompt(params)

    const key = params.idempotencyKey
    if (!key) return this.submit(session, params)
    const messageId = session.prompts.withIdempotencyKey(key)
    if (messageId) return { messageId }
    const sent = session.keyedPrompts.get(key)
    if (sent) return sent
    const response = this.submit(session, params)
    session.keyedPrompts.set(key, response)
    // A prompt that was not inserted leaves its key unused.
    response.catch(() => session.keyedPrompts.delete(key))
    return response
  }

  async cancel({ sessionId }: v2.CancelSessionNotification): Promise<void> {
    this.sessions.get(sessionId)?.cancel()
    await this.agent.cancel({ sessionId })
  }

  /** Resolves once pi runs the prompt, which waits for any prompt before it. */
  private async submit(session: V2Session, params: v2.PromptRequest): Promise<v2.PromptResponse> {
    const { sessionId, prompt: content, idempotencyKey } = params
    const { cancelCount } = session
    // Restarts pi if it has crashed.
    const pi = await this.agent.restoreSession(sessionId)
    await pi.whenAnnounced
    if (session.cancelCount !== cancelCount) throw RequestError.requestCancelled()
    session.pi = pi

    const messageId = randomUUID()
    return new Promise((resolve, reject) => {
      const observer = session.promptObserver({
        messageId,
        content,
        idempotencyKey: idempotencyKey ?? undefined,
        inserted: () => resolve({ messageId })
      })
      const request: v1.PromptRequest = { sessionId, prompt: content as v1.ContentBlock[] }
      // Once the prompt is inserted, its outcome is the session's idle state and no longer this response.
      this.run(pi, request, observer).then(
        () => reject(RequestError.requestCancelled()),
        error => reject(toV2Error(error))
      )
    })
  }

  private async run(pi: PiAcpSession, params: v1.PromptRequest, observer: TurnObserver): Promise<void> {
    if (!isBuiltinCommand(params.prompt)) {
      await this.agent.promptSession(pi, params, observer)
      return
    }
    // pi-acp answers these itself, also while pi is busy.
    observer.started()
    await pi.flushEmits()
    try {
      await this.agent.promptSession(pi, params)
      observer.ended({ stopReason: 'end_turn' })
    } catch (error) {
      observer.ended({ error })
    }
  }

  private checkPrompt({ prompt, idempotencyKey }: v2.PromptRequest): void {
    const supported = ['text', 'image', 'resource_link']
    if (process.env.PI_ACP_ENABLE_EMBEDDED_CONTEXT === 'true') supported.push('resource')
    if (prompt.length === 0) throw RequestError.invalidParams(undefined, 'The prompt is empty')
    const unsupported = prompt.find(({ type }) => !supported.includes(type))
    if (unsupported) {
      throw RequestError.invalidParams({ type: unsupported.type }, 'Unsupported content in the prompt')
    }
    if (typeof idempotencyKey === 'string' && (idempotencyKey.length < 1 || idempotencyKey.length > 255)) {
      throw RequestError.invalidParams(undefined, 'idempotencyKey must have 1 to 255 characters')
    }
  }

  private session(sessionId: string): V2Session {
    const session = this.sessions.get(sessionId)
    if (!session) throw RequestError.sessionNotFound(sessionId)
    return session
  }

  private track(pi: PiAcpSession): V2Session {
    const known = this.sessions.get(pi.sessionId)
    if (known) {
      known.pi = pi
      return known
    }
    const session = new V2Session(this.client, pi, new PromptLog(pi.sessionId))
    this.sessions.set(pi.sessionId, session)
    return session
  }

  /** The client as v1's `PiAcpAgent` sees it. */
  private toAcpClient(): AcpClient {
    const cancelled = { outcome: { outcome: 'cancelled' } } as const
    return {
      // A session that is closed by now has nothing to show.
      sessionUpdate: async ({ sessionId, update }, origin) => this.sessions.get(sessionId)?.update(update, origin),

      requestPermission: async ({ sessionId, toolCall, options }, dialogOptions) => {
        // The dialogs of pi extensions name no tool call, so the request has no subject.
        const message = (toolCall.rawInput as { message?: unknown } | undefined)?.message
        const { outcome } = await this.session(sessionId).ask(
          request =>
            this.client.request(
              methods.client.session.requestPermission,
              {
                sessionId,
                title: toolCall.title ?? 'Pi',
                ...(typeof message === 'string' && message ? { description: message } : {}),
                options: options as v2.PermissionOption[]
              },
              request
            ),
          dialogOptions
        )
        return outcome.outcome === 'selected'
          ? { outcome: { outcome: 'selected', optionId: outcome.optionId as string } }
          : cancelled
      },

      createElicitation: async (params, dialogOptions) => {
        const { sessionId } = params as { sessionId: string }
        const response = await this.session(sessionId).ask(
          request =>
            this.client.request(methods.client.elicitation.create, params as v2.CreateElicitationRequest, request),
          dialogOptions
        )
        return response as v1.CreateElicitationResponse
      },

      // An extension can start a run while pi is still loading, before the session is otherwise known here.
      untrackedRun: (pi, outcome) => this.track(pi).untrackedRunChanged(outcome)
    }
  }
}

/** The ACP v2 app. Each connection gets its own `PiAcpV2Agent`. */
export function piAcpV2AgentApp(onAgent: (agent: PiAcpV2Agent) => void): AgentApp {
  let agent!: PiAcpV2Agent

  return createAgentApp({ name: 'pi-acp' })
    .onConnect(({ client }) => {
      agent = new PiAcpV2Agent(client)
      onAgent(agent)
    })
    .onRequest(methods.agent.initialize, ({ params }) => agent.initialize(params))
    .onRequest(methods.agent.auth.login, () => {
      throw RequestError.invalidParams(undefined, 'Log in by running the terminal auth method')
    })
    .onRequest(methods.agent.auth.logout, () => {
      throw RequestError.internalError(undefined, 'Run `pi auth logout <provider>` to log out of a provider')
    })
    .onRequest(methods.agent.session.new, ({ params }) => agent.newSession(params))
    .onRequest(methods.agent.session.resume, ({ params }) => agent.resumeSession(params))
    .onRequest(methods.agent.session.list, ({ params }) => agent.listSessions(params))
    .onRequest(methods.agent.session.close, ({ params }) => agent.closeSession(params))
    .onRequest(methods.agent.session.delete, ({ params }) => agent.deleteSession(params))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => agent.setConfigOption(params))
    .onRequest(methods.agent.session.prompt, ({ params }) => agent.prompt(params))
    .onNotification(methods.agent.session.cancel, ({ params }) => agent.cancel(params))
}

function checkAbsolute(cwd: string): void {
  if (!isAbsolute(cwd)) throw RequestError.invalidParams({ cwd }, 'cwd must be an absolute path')
}

/** Rejects what pi-acp doesn't advertise, rather than starting a session without it. */
function checkSetup({ cwd, mcpServers, systemPrompt }: v2.NewSessionRequest): void {
  checkAbsolute(cwd)
  assertSupportedMcpServers(mcpServers, {})
  if (systemPrompt) throw RequestError.invalidParams(undefined, 'systemPrompt is not supported')
}

function toV2AuthMethods(methods: v1.AuthMethod[]): v2.AuthMethod[] {
  return methods.map(method => {
    const { id, name, description, args } = method as v1.AuthMethodTerminal & { id: string }
    return { type: 'terminal', methodId: id, name, description, args }
  })
}

function configValues(option: v1.SessionConfigOption): string[] {
  if (option.type !== 'select') return []
  return option.options.flatMap(entry => ('options' in entry ? entry.options.map(({ value }) => value) : [entry.value]))
}

/** Leaves out the auth methods in the error's data: they have their v1 form, and initialize lists them for v2. */
function toV2Error(error: unknown): RequestError {
  const { code, message, data } = toPromptError(error)
  return new RequestError(code, message, code === AUTH_REQUIRED ? undefined : data)
}
