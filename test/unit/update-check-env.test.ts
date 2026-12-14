import test from 'node:test'
import assert from 'node:assert/strict'
import { isUpdateCheckEnabled } from '../../src/acp/agent.js'

test('isUpdateCheckEnabled: on by default', () => {
  assert.equal(isUpdateCheckEnabled({}), true)
})

test("isUpdateCheckEnabled: follows pi's PI_SKIP_VERSION_CHECK and PI_OFFLINE rules", () => {
  assert.equal(isUpdateCheckEnabled({ PI_SKIP_VERSION_CHECK: '1' }), false)
  assert.equal(isUpdateCheckEnabled({ PI_SKIP_VERSION_CHECK: 'anything' }), false)
  assert.equal(isUpdateCheckEnabled({ PI_SKIP_VERSION_CHECK: '' }), true)
  for (const value of ['1', 'true', 'TRUE', 'yes']) {
    assert.equal(isUpdateCheckEnabled({ PI_OFFLINE: value }), false, value)
  }
  for (const value of ['0', 'false', '']) {
    assert.equal(isUpdateCheckEnabled({ PI_OFFLINE: value }), true, value)
  }
})
