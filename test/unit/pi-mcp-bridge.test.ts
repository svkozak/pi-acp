import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { McpServer } from '@agentclientprotocol/sdk/unstable'
import bridge from '../../src/acp/pi-mcp-bridge.js'

type Api = Parameters<typeof bridge>[0]

function setup(t: TestContext) {
  t.after(() => delete (globalThis as { piAcpMcpServers?: unknown }).piAcpMcpServers)
  const servers = new Map<string, unknown>()
  const notices: string[] = []
  let handler: Parameters<Api['registerCommand']>[1]['handler'] | undefined
  const pi: Api = {
    registerMcpServer: (name, config) => void servers.set(name, config),
    unregisterMcpServer: name => void servers.delete(name),
    registerCommand: (_name, command) => (handler = command.handler)
  }
  bridge(pi)
  const send = (list: McpServer[]) =>
    handler?.(JSON.stringify(list), { ui: { notify: message => void notices.push(message) } })
  return { pi, servers, notices, send }
}

const stdio = (name: string): McpServer => ({ name, command: '/bin/server', args: ['x'], env: [] })

test('the MCP bridge registers servers with literal values', async t => {
  const { servers, notices, send } = setup(t)
  await send([
    { ...stdio('my server'), env: [{ name: 'A', value: 'a$b$$c' }] } as McpServer,
    { type: 'http', name: 'web', url: 'https://example.com/mcp', headers: [{ name: 'H', value: '!cmd' }] }
  ])
  assert.deepEqual(Object.fromEntries(servers), {
    my_server: { command: '/bin/server', args: ['x'], env: { A: 'a$$b$$$$c' } },
    web: { type: 'http', url: 'https://example.com/mcp', headers: { H: '$!cmd' } }
  })
  assert.deepEqual(notices, [])
})

test('the MCP bridge reports servers it cannot register and keeps the rest', async t => {
  const { servers, notices, send } = setup(t)
  await send([{ type: 'sse', name: 'old', url: 'https://example.com', headers: [] }, stdio('a b'), stdio('a_b')])
  assert.deepEqual([...servers.keys()], ['a_b'])
  assert.match(notices[0] ?? '', /"old" skipped: .*sse/)
  assert.match(notices[1] ?? '', /"a_b" skipped: .*same name/)
})

test('the MCP bridge replaces its servers and registers them again after a reload', async t => {
  const { pi, servers, send } = setup(t)
  await send([stdio('first')])
  await send([stdio('second')])
  assert.deepEqual([...servers.keys()], ['second'])
  servers.clear()
  bridge(pi)
  assert.deepEqual([...servers.keys()], ['second'])
})
