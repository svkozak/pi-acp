import type { McpServer } from '@agentclientprotocol/sdk/unstable'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PiRpcProcess, type SpawnParams } from '../pi-rpc/process.js'
import { parsePiCommands } from './pi-commands.js'
import { MCP_SERVERS_COMMAND } from './pi-mcp-bridge.js'

const BRIDGE = 'pi-mcp-bridge'
const BRIDGE_PATH = fileURLToPath(new URL(BRIDGE + extname(fileURLToPath(import.meta.url)), import.meta.url))

/** Starts pi with the client's MCP servers. */
export async function spawnPi(params: SpawnParams, servers: McpServer[]): Promise<PiRpcProcess> {
  if (servers.length === 0) return PiRpcProcess.spawn(params)

  const proc = await PiRpcProcess.spawn({ ...params, extensionPath: BRIDGE_PATH })
  try {
    await setMcpServers(proc, servers)
  } catch (error) {
    // Any other failure to start reaches the caller through its next request.
    if (!String(error).includes(BRIDGE)) return proc
    // A `PI_ACP_PI_COMMAND` that runs pi in a container can't see the bridge.
    proc.dispose()
    process.stderr.write("pi-acp: started pi without the client's MCP servers, because pi could not load the bridge\n")
    // pi copies a forked session before it loads extensions, so open that copy by its id.
    const { fork, ...rest } = params
    return PiRpcProcess.spawn(fork ? { ...rest, sessionPath: fork.sessionId } : rest)
  }
  return proc
}

/** Replaces the client's MCP servers of a running pi. Returns false if it was started without the bridge. */
export async function setMcpServers(proc: PiRpcProcess, servers: McpServer[]): Promise<boolean> {
  // Without the bridge, pi would send the command, credentials included, to the model.
  const commands = parsePiCommands(await proc.getCommands())
  if (!commands.some(command => command.name === MCP_SERVERS_COMMAND)) return false
  await proc.prompt(`/${MCP_SERVERS_COMMAND} ${JSON.stringify(servers)}`)
  return true
}
