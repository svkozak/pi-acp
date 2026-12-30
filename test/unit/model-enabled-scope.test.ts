import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'
import { matchesEnabledModels } from '../../src/acp/pi-settings.js'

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

function writeGlobalEnabledModels(patterns: string[] | null) {
  const dir = join(process.env.HOME!, '.pi', 'agent')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(patterns ? { enabledModels: patterns } : {}))
}

async function advertisedModelIds(models: Model[], current: Model) {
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
    return result.models!.availableModels.map(m => m.modelId).sort()
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
}

const CATALOG: Model[] = [
  { provider: 'openrouter', id: 'deepseek/deepseek-chat', name: 'DeepSeek V3' },
  { provider: 'openrouter', id: 'deepseek/deepseek-r1-0528', name: 'R1 0528' },
  { provider: 'openrouter', id: 'moonshotai/kimi-k3', name: 'Kimi K3' },
  { provider: 'openrouter', id: 'anthropic/claude-sonnet-5.6', name: 'Claude Sonnet 5.6' }
]
const CURRENT = CATALOG[0]

test('no enabledModels scope advertises every catalog model', async () => {
  writeGlobalEnabledModels(null)
  const ids = await advertisedModelIds(CATALOG, CURRENT)
  assert.deepEqual(ids, CATALOG.map(m => `${m.provider}/${m.id}`).sort())
})

test('enabledModels scope filters the advertised model list', async () => {
  writeGlobalEnabledModels(['openrouter/deepseek/*', 'openrouter/moonshotai/*'])
  const ids = await advertisedModelIds(CATALOG, CURRENT)
  assert.deepEqual(ids, [
    'openrouter/deepseek/deepseek-chat',
    'openrouter/deepseek/deepseek-r1-0528',
    'openrouter/moonshotai/kimi-k3'
  ])
})

test('glob without provider matches the bare model id', async () => {
  writeGlobalEnabledModels(['*kimi*'])
  const ids = await advertisedModelIds(CATALOG, CURRENT)
  // deepseek-chat is the session's current model and stays selectable.
  assert.deepEqual(ids, ['openrouter/deepseek/deepseek-chat', 'openrouter/moonshotai/kimi-k3'])
})

test('exact provider/id keeps only that model (plus the current one)', async () => {
  writeGlobalEnabledModels(['openrouter/deepseek/deepseek-r1-0528'])
  const ids = await advertisedModelIds(CATALOG, CURRENT)
  assert.deepEqual(ids, ['openrouter/deepseek/deepseek-chat', 'openrouter/deepseek/deepseek-r1-0528'])
})

test('current model is advertised even when outside the scope', async () => {
  // Session is on claude but the scope only enables deepseek; the picker must
  // still be able to display the active selection.
  writeGlobalEnabledModels(['openrouter/deepseek/*'])
  const ids = await advertisedModelIds(CATALOG, CATALOG[3])
  assert.deepEqual(ids, [
    'openrouter/anthropic/claude-sonnet-5.6',
    'openrouter/deepseek/deepseek-chat',
    'openrouter/deepseek/deepseek-r1-0528'
  ])
})

test('matchesEnabledModels mirrors pi matching rules', () => {
  const p = ['openrouter/deepseek/*', '*sonnet*', 'omlx/mlx-community--Qwen3.8-27B-4bit', 'anthropic/*:high']
  assert.equal(matchesEnabledModels(p, 'openrouter', 'deepseek/deepseek-chat'), true)
  assert.equal(matchesEnabledModels(p, 'openrouter', 'anthropic/claude-sonnet-5.6'), true)
  assert.equal(matchesEnabledModels(p, 'omlx', 'mlx-community--Qwen3.8-27B-4bit'), true)
  assert.equal(matchesEnabledModels(p, 'anthropic', 'claude-opus-5.6'), true) // thinking suffix stripped
  assert.equal(matchesEnabledModels(p, 'openrouter', 'google/gemini-3-pro'), false)
  assert.equal(matchesEnabledModels(p, 'OpenRouter', 'DeepSeek/DeepSeek-Chat'), true) // case-insensitive
})
