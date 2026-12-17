import type { CreateElicitationRequest, CreateElicitationResponse } from '@agentclientprotocol/sdk/unstable'
import type { AcpClient } from '../../src/acp/connection.js'
import type { PiRpcEvent, PiSessionStats } from '../../src/pi-rpc/process.js'

type SessionUpdateMsg = Parameters<AcpClient['sessionUpdate']>[0]

export class FakeAgentSideConnection {
  readonly updates: SessionUpdateMsg[] = []
  readonly permissionRequests: unknown[] = []
  sessionUpdateDelayMs = 0
  nextPermissionResponse: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } = {
    outcome: { outcome: 'selected', optionId: 'allow' }
  }

  readonly elicitationRequests: CreateElicitationRequest[] = []
  /** What `createElicitation` resolves with; an Error is thrown instead. */
  nextElicitationResponse: CreateElicitationResponse | Error = { action: 'cancel' }

  async createElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    this.elicitationRequests.push(params)
    if (this.nextElicitationResponse instanceof Error) throw this.nextElicitationResponse
    return this.nextElicitationResponse
  }

  async sessionUpdate(msg: SessionUpdateMsg): Promise<void> {
    if (this.sessionUpdateDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.sessionUpdateDelayMs))
    }
    this.updates.push(msg)
  }

  async requestPermission(
    params: unknown
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    this.permissionRequests.push(params)
    return this.nextPermissionResponse
  }
}

export class FakePiRpcProcess {
  private handlers: Array<(ev: PiRpcEvent) => void> = []

  // spies
  readonly prompts: Array<{ message: string; attachments: unknown[] }> = []
  readonly extensionUiResponses: unknown[] = []
  readonly steers: Array<{ message: string; images: unknown[] }> = []
  /** When set, `steer()` rejects with this error. */
  steerError: unknown = null
  abortCount = 0
  getSessionStatsCount = 0

  sessionStats: PiSessionStats = {}
  /** When set, `getSessionStats()` rejects with this error. */
  sessionStatsError: unknown = null

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler)
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler)
    }
  }

  emit(ev: PiRpcEvent) {
    for (const h of this.handlers) h(ev)
  }

  async prompt(message: string, attachments: unknown[] = []): Promise<void> {
    this.prompts.push({ message, attachments })
  }

  async steer(message: string, images: unknown[] = []): Promise<void> {
    if (this.steerError) throw this.steerError
    this.steers.push({ message, images })
  }

  async clearQueue(): Promise<void> {}

  async abort(): Promise<void> {
    this.abortCount += 1
  }

  async sendExtensionUiResponse(response: unknown): Promise<void> {
    this.extensionUiResponses.push(response)
  }

  async getState(): Promise<any> {
    return {}
  }

  async getAvailableModels(): Promise<any> {
    return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ['medium', 'high']
  }

  async getMessages(): Promise<any> {
    return { messages: [] }
  }

  async getSessionStats(): Promise<PiSessionStats> {
    this.getSessionStatsCount += 1
    if (this.sessionStatsError) throw this.sessionStatsError
    return this.sessionStats
  }
}

export function asAgentConn(conn: FakeAgentSideConnection): AcpClient {
  // We only implement the method(s) used by PiAcpSession in tests.
  return conn as unknown as AcpClient
}
