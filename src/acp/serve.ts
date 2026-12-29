import type { Stream } from '@agentclientprotocol/sdk/unstable'
import { agentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2'
import { piAcpAgentApp } from './connection.js'
import { piAcpV2AgentApp } from './v2/agent.js'

/** Serves ACP v1 or, for a client that asks for it, v2 over the stream. */
export function servePiAcp(
  stream: Stream,
  { v2 = true }: { v2?: boolean } = {}
): { closed: Promise<void>; dispose: () => void } {
  // A client can initialize again with the other version, so there may be an agent for each.
  const agents = new Set<{ dispose(): void }>()
  const onAgent = (agent: { dispose(): void }) => void agents.add(agent)

  const router = agentProtocolRouter().withV1(piAcpAgentApp(onAgent))
  if (v2) router.withV2(piAcpV2AgentApp(onAgent))
  const { closed } = router.connect(stream)
  return { closed, dispose: () => agents.forEach(agent => agent.dispose()) }
}
