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
    if (sessionId !== this.session.sessionId) return undefined
    return this.session
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) {
      throw new Error(`Unknown sessionId: ${sessionId}`)
    }
    return this.session
  }
}

test('PiAcpAgent: newSession returns configOptions for model and thinking selectors', async () => {
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = () => 0 as any

  try {
    const conn = new FakeAgentSideConnection()
    const session = {
      sessionId: 's1',
      cwd: process.cwd(),
      proc: {
        async getAvailableThinkingLevels() {
          return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
        },
        async getAvailableModels() {
          return {
            models: [
              { provider: 'test', id: 'alpha', name: 'Alpha' },
              { provider: 'test', id: 'beta', name: 'Beta' }
            ]
          }
        },
        async getState() {
          return {
            thinkingLevel: 'high',
            model: { provider: 'test', id: 'beta' }
          }
        }
      },
      setStartupInfo() {},
      sendStartupInfoIfPending() {}
    }

    const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
    ;(agent as any).sessions = new FakeSessions(session) as any

    const result = await agent.newSession({ cwd: process.cwd(), mcpServers: [] } as any)

    assert.equal(result.models?.currentModelId, 'test/beta')
    assert.equal(result.modes?.currentModeId, 'high')
    assert.deepEqual(result.configOptions, [
      {
        type: 'select',
        id: 'model',
        category: 'model',
        name: 'Model',
        description: 'Select the model for this session',
        currentValue: 'test/beta',
        options: [
          { value: 'test/alpha', name: 'Alpha', description: 'test/alpha' },
          { value: 'test/beta', name: 'Beta', description: 'test/beta' }
        ]
      },
      {
        type: 'select',
        id: 'thought_level',
        category: 'thought_level',
        name: 'Thinking',
        description: 'Set the reasoning effort for this session',
        currentValue: 'high',
        options: [
          { value: 'off', name: 'Thinking: off', description: null },
          { value: 'minimal', name: 'Thinking: minimal', description: null },
          { value: 'low', name: 'Thinking: low', description: null },
          { value: 'medium', name: 'Thinking: medium', description: null },
          { value: 'high', name: 'Thinking: high', description: null },
          { value: 'xhigh', name: 'Thinking: xhigh', description: null },
          { value: 'max', name: 'Thinking: max', description: null }
        ]
      }
    ])
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
})

test('PiAcpAgent: setSessionConfigOption maps model changes to pi and emits config_option_update', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'model',
    value: 'test/beta'
  } as any)

  assert.deepEqual(setModelCalls, [{ provider: 'test', modelId: 'beta' }])
  assert.equal(result.configOptions.find(option => option.id === 'model')?.currentValue, 'test/beta')
  assert.deepEqual(conn.updates, [
    { sessionId: 's1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'medium' } },
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption resolves model ids whose provider or id contains a slash', async () => {
  const conn = new FakeAgentSideConnection()
  // A provider id named after a base URL, and a model id carrying its org
  // prefix: both halves of "provider/model" contain slashes of their own.
  const models = [
    { provider: 'http://localhost:8000', id: 'qwen3-27b', name: 'Qwen3 27B' },
    { provider: 'lmstudio', id: 'google/gemma-3-12b', name: 'Gemma 3 12B' }
  ]
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'http://localhost:8000', id: 'qwen3-27b' }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return { models }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  // Exactly the values newSession advertised for these models.
  for (const model of models) {
    await agent.setSessionConfigOption({
      sessionId: 's1',
      configId: 'model',
      value: `${model.provider}/${model.id}`
    } as any)
  }

  assert.deepEqual(setModelCalls, [
    { provider: 'http://localhost:8000', modelId: 'qwen3-27b' },
    { provider: 'lmstudio', modelId: 'google/gemma-3-12b' }
  ])
})

test('PiAcpAgent: setSessionConfigOption accepts a bare model id and rejects an unknown one', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value: 'beta' } as any)
  assert.deepEqual(setModelCalls, [{ provider: 'test', modelId: 'beta' }])

  await assert.rejects(
    () => agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value: 'gamma' } as any),
    /invalid params/i
  )
  assert.equal(setModelCalls.length, 1)
})

test('PiAcpAgent: setSessionConfigOption never resolves a provider/model value to another provider', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'lmstudio', id: 'google/gemma-3-12b' } }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []
  let catalogFails = false

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        if (catalogFails) throw new Error('pi get_available_models failed')
        return { models: [{ provider: 'lmstudio', id: 'google/gemma-3-12b', name: 'Gemma 3 12B' }] }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
        state.model = { provider, id: modelId }
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any
  const select = (value: string) => agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value } as any)

  // "google" is not in the catalog (e.g. no longer logged in): pi decides, not the lmstudio entry.
  await select('google/gemma-3-12b')
  // A failing catalog lookup still passes a provider/model value through.
  catalogFails = true
  await select('anthropic/claude-x')

  assert.deepEqual(setModelCalls, [
    { provider: 'google', modelId: 'gemma-3-12b' },
    { provider: 'anthropic', modelId: 'claude-x' }
  ])
})

test('PiAcpAgent: setSessionConfigOption maps thought level changes to pi and emits sync updates', async () => {
  const conn = new FakeAgentSideConnection()
  const state = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'alpha' }
  }
  const thinkingLevels: string[] = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return {
          models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }]
        }
      },
      async getState() {
        return state
      },
      async setThinkingLevel(level: string) {
        thinkingLevels.push(level)
        state.thinkingLevel = level
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  const result = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'thought_level',
    value: 'xhigh'
  } as any)

  assert.deepEqual(thinkingLevels, ['xhigh'])
  assert.equal(result.configOptions.find(option => option.id === 'thought_level')?.currentValue, 'xhigh')
  assert.deepEqual(conn.updates, [
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'xhigh'
      }
    },
    {
      sessionId: 's1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: result.configOptions
      }
    }
  ])
})

test('PiAcpAgent: setSessionConfigOption rejects an empty model id and surfaces a failed catalog lookup', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'test', id: 'alpha' } }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []
  let catalogFails = false

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        if (catalogFails) throw new Error('pi get_available_models failed')
        return {
          models: [
            { provider: 'test', id: 'alpha', name: 'Alpha' },
            { provider: 'test', id: 'beta', name: 'Beta' }
          ]
        }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any
  const select = (value: string) => agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', value } as any)

  await assert.rejects(() => select('test/'), /invalid params/i)

  catalogFails = true
  await assert.rejects(() => select('beta'), /get_available_models failed/)
  assert.equal(setModelCalls.length, 0)
})

test('PiAcpAgent: setSessionConfigOption switches to the current model when the catalog lacks it', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'http://localhost:8000', id: 'qwen3-27b' } }
  const setModelCalls: Array<{ provider: string; modelId: string }> = []

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      },
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }] }
      },
      async getState() {
        return state
      },
      async setModel(provider: string, modelId: string) {
        setModelCalls.push({ provider, modelId })
      }
    },
    async publishContextUsage() {
      // Context usage publishing is covered in test/unit/context-usage.test.ts.
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'model',
    value: ' http://localhost:8000/qwen3-27b '
  } as any)
  assert.deepEqual(setModelCalls, [{ provider: 'http://localhost:8000', modelId: 'qwen3-27b' }])
})

test('PiAcpAgent: setSessionConfigOption accepts mode as the id of the thinking level', async () => {
  const conn = new FakeAgentSideConnection()
  const state = { thinkingLevel: 'medium', model: { provider: 'test', id: 'alpha' } }

  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['off', 'medium', 'max']
      },
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'alpha', name: 'Alpha' }] }
      },
      async getState() {
        return state
      },
      async setThinkingLevel(level: string) {
        state.thinkingLevel = level
      }
    }
  }

  const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
  ;(agent as any).sessions = new FakeSessions(session) as any

  // JetBrains Air looks for a "mode" option and sends that id when it finds none.
  const result = await agent.setSessionConfigOption({ sessionId: 's1', configId: 'mode', value: 'max' } as any)

  assert.equal(state.thinkingLevel, 'max')
  assert.equal(result.configOptions.find(option => option.id === 'thought_level')?.currentValue, 'max')
})
