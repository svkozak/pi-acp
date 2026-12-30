import type { McpServer } from '@agentclientprotocol/sdk/unstable'

/**
 * pi extension that registers the ACP client's MCP servers. Only the pi processes pi-acp starts load
 * it, and pi doesn't save the registrations. pi loads this file on its own: no runtime imports.
 */
export const MCP_SERVERS_COMMAND = 'pi-acp-mcp-servers'

interface PiExtensionApi {
  /** Missing in pi versions without MCP support. */
  registerMcpServer?(name: string, config: unknown): void
  unregisterMcpServer(name: string): void
  registerCommand(
    name: string,
    command: {
      description: string
      handler(args: string, ctx: { ui: { notify(message: string, type: 'warning'): void } }): Promise<void>
    }
  ): void
}

// Outlives the module, which pi evaluates again on reload.
const store = globalThis as { piAcpMcpServers?: McpServer[] }

// pi expands `$VAR` and runs `!command` in these values; ACP values are literal.
function toRecord(entries: Array<{ name: string; value: string }>): Record<string, string> {
  return Object.fromEntries(
    entries.map(({ name, value }) => [name, value.replaceAll('$', () => '$$').replace(/^!/, () => '$!')])
  )
}

function toPiConfig(server: McpServer) {
  if ('command' in server) return { command: server.command, args: server.args, env: toRecord(server.env) }
  if (server.type === 'http') return { type: 'http', url: server.url, headers: toRecord(server.headers) }
  throw new Error(`pi does not support the ${server.type} transport`)
}

export default function (pi: PiExtensionApi): void {
  const registered = new Set<string>()

  function register(servers: McpServer[]): string[] {
    for (const name of registered) pi.unregisterMcpServer(name)
    registered.clear()

    const problems: string[] = []
    for (const server of servers) {
      try {
        if (!pi.registerMcpServer) throw new Error('this version of pi has no MCP support')
        // The only characters pi allows.
        const name = server.name.replace(/[^A-Za-z0-9_-]/g, '_')
        if (registered.has(name)) throw new Error('another server has the same name')
        pi.registerMcpServer(name, toPiConfig(server))
        registered.add(name)
      } catch (error) {
        problems.push(`MCP server "${server.name}" skipped: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return problems
  }

  register(store.piAcpMcpServers ?? [])
  pi.registerCommand(MCP_SERVERS_COMMAND, {
    description: 'Used by pi-acp to set the MCP servers of the ACP client',
    handler: async (args, ctx) => {
      store.piAcpMcpServers = JSON.parse(args) as McpServer[]
      for (const problem of register(store.piAcpMcpServers)) ctx.ui.notify(problem, 'warning')
    }
  })
}
