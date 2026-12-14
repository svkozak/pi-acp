import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expandHome, getAgentDir } from '../../src/acp/pi-settings.js'
import { listPiSessions } from '../../src/acp/pi-sessions.js'

function withEnv(env: Record<string, string | undefined>, run: () => void) {
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    run()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('expandHome expands a leading ~ like pi and leaves other paths alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-acp-home-'))
  try {
    withEnv({ HOME: home, USERPROFILE: home }, () => {
      assert.equal(expandHome('~'), home)
      assert.equal(expandHome('~/.pi-work'), join(home, '.pi-work'))
      assert.equal(expandHome('/abs/~/x'), '/abs/~/x')
      assert.equal(expandHome('~other/x'), '~other/x')
      assert.equal(expandHome('relative'), 'relative')
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('PI_CODING_AGENT_DIR and sessionDir starting with ~ resolve against the home directory', () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-acp-home-'))
  try {
    const agentDir = join(home, '.pi-work')
    const sessions = join(home, 'pi-sessions', '--tmp-project--')
    mkdirSync(sessions, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ sessionDir: '~/pi-sessions' }))
    writeFileSync(
      join(sessions, 's.jsonl'),
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 's1',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/project'
      }) + '\n'
    )

    withEnv({ HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '~/.pi-work' }, () => {
      assert.equal(getAgentDir(), agentDir)
      assert.deepEqual(
        listPiSessions().map(s => s.sessionId),
        ['s1']
      )
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
