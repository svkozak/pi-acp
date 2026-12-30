import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  maybeGet(sessionId: string) {
    return sessionId === this.session.sessionId ? this.session : undefined
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) throw new Error(`Unknown sessionId: ${sessionId}`)
    return this.session
  }
}

type Model = { provider: string; id: string; name?: string }

async function advertisedModels(models: Model[], current: Model) {
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = () => 0 as any
  try {
    const conn = new FakeAgentSideConnection()
    const session = {
      sessionId: 's1',
      cwd: process.cwd(),
      proc: {
        async getAvailableThinkingLevels() {
          return ['off', 'low', 'medium', 'high']
        },
        async getAvailableModels() {
          return { models }
        },
        async getState() {
          return { thinkingLevel: 'medium', model: current }
        }
      },
      setStartupInfo() {},
      sendStartupInfoIfPending() {}
    }
    const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
    ;(agent as any).sessions = new FakeSessions(session) as any
    const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)
    const option = result.configOptions?.find(o => o.id === 'model') as any
    return { models: result.models!, options: option.options as { value: string; name: string; description: string }[] }
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
}

test('single provider exposes full model ID on hover', async () => {
  const model = { provider: 'openrouter', id: 'moonshotai/kimi-k3', name: 'Kimi K3' }
  const { models, options } = await advertisedModels([model], model)

  const value = 'openrouter/moonshotai/kimi-k3'
  assert.deepEqual(options, [{ value, name: 'Kimi K3', description: value }])
  assert.deepEqual(models.availableModels, [{ modelId: value, name: 'Kimi K3', description: value }])
})

test('single provider shortens only unique names that differ from the full ID', async () => {
  const provider = 'local/router'
  const { options } = await advertisedModels(
    [
      { provider, id: 'a', name: 'Shared' },
      { provider, id: 'b', name: 'Shared' },
      { provider, id: 'c', name: 'local/router/c' },
      { provider, id: 'd', name: 'Unique' },
      { provider, id: 'e' }
    ],
    { provider, id: 'a' }
  )

  assert.deepEqual(
    options.map(o => o.name),
    ['local/router/Shared', 'local/router/Shared', 'c (local/router)', 'Unique', 'e (local/router)']
  )
  assert.notEqual(options[0].description, options[1].description)
})

test('the same model from different providers keeps the provider in its name', async () => {
  const name = 'Claude Sonnet 5.5'
  const anthropic = { provider: 'anthropic', id: 'claude-sonnet-5-5', name }
  const openrouter = { provider: 'openrouter', id: 'anthropic/claude-sonnet-5.5', name }
  const expected = ['anthropic/Claude Sonnet 5.5', 'openrouter/Claude Sonnet 5.5']

  const listed = await advertisedModels([anthropic, openrouter], anthropic)
  assert.deepEqual(
    listed.options.map(o => o.name),
    expected
  )

  // The current model counts even when pi doesn't list it.
  const unlisted = await advertisedModels([anthropic], openrouter)
  assert.deepEqual(
    unlisted.options.map(o => o.name),
    expected
  )
})

// Some ACP clients (JetBrains IDEs) reject the whole model selector when any item's
// display name is blank or identical to its value, or when the current model is not listed.
test('model display names never equal their ids', async () => {
  const { options } = await advertisedModels(
    [
      { provider: 'centralgui', id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
      { provider: 'centralgui', id: 'no-name' },
      { provider: 'centralgui', id: 'blank-name', name: '   ' },
      { provider: 'anthropic', id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }
    ],
    { provider: 'anthropic', id: 'claude-sonnet-5-5' }
  )

  assert.deepEqual(options, [
    {
      value: 'centralgui/deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash (centralgui)',
      description: 'centralgui/deepseek-v4.1-flash'
    },
    { value: 'centralgui/no-name', name: 'no-name (centralgui)', description: 'centralgui/no-name' },
    { value: 'centralgui/blank-name', name: 'blank-name (centralgui)', description: 'centralgui/blank-name' },
    {
      value: 'anthropic/claude-sonnet-5-5',
      name: 'anthropic/Claude Sonnet 5.5',
      description: 'anthropic/claude-sonnet-5-5'
    }
  ])
  for (const o of options) {
    assert.notEqual(o.name.trim(), '')
    assert.notEqual(o.name, o.value)
  }
})

test('current model is always among the advertised models', async () => {
  const { models, options } = await advertisedModels([{ provider: 'test', id: 'alpha', name: 'Alpha' }], {
    provider: 'router',
    id: 'auto'
  })

  assert.equal(models.currentModelId, 'router/auto')
  assert.deepEqual(
    options.map(o => o.value),
    ['test/alpha', 'router/auto']
  )
  assert.ok(options.every(o => o.name !== o.value))
})
