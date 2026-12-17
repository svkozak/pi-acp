import test from 'node:test'
import assert from 'node:assert/strict'
import { formatUpdateNotice } from '../../src/acp/agent.js'

test('formatUpdateNotice: recommends pi update instead of npm install', () => {
  const notice = formatUpdateNotice('1.9.0', '1.8.0')

  assert.equal(notice, 'New version available: v1.9.0 (installed v1.8.0). Run: `pi update`')
  assert.doesNotMatch(notice, /npm/)
})
