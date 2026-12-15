import test from 'node:test'
import assert from 'node:assert/strict'
import { toolResultToText } from '../../src/acp/translate/pi-tools.js'
import { toToolCallTitle } from '../../src/acp/session.js'

test('toolResultToText: extracts text from content blocks', () => {
  const text = toolResultToText({
    content: [
      { type: 'text', text: 'hello' },
      { type: 'text', text: ' world' }
    ]
  })
  assert.equal(text, 'hello world')
})

test('toolResultToText: prefers details.diff when present', () => {
  const text = toolResultToText({
    content: [{ type: 'text', text: 'Successfully replaced 2 block(s) in a.txt.' }],
    details: { diff: '--- a\n+++ b\n' }
  })
  assert.equal(text, '--- a\n+++ b\n')
})

test('toolResultToText: falls back to JSON', () => {
  const text = toolResultToText({ a: 1 })
  assert.match(text, /"a": 1/)
})

test('toolResultToText: extracts bash stdout/stderr from details', () => {
  const text = toolResultToText({
    details: {
      stdout: 'ok\n',
      stderr: 'warn\n',
      exitCode: 0
    }
  })
  assert.match(text, /ok/)
  assert.match(text, /stderr:/)
  assert.match(text, /warn/)
  assert.match(text, /exit code: 0/)
})

test('toToolCallTitle: includes file path and read line ranges', () => {
  assert.equal(toToolCallTitle('read', undefined), 'read')
  assert.equal(toToolCallTitle('read', { path: '   ' }), 'read')
  assert.equal(toToolCallTitle('read', { path: 'src/index.ts' }), 'read src/index.ts')
  assert.equal(toToolCallTitle('edit', { file_path: 'src/index.ts' }), 'edit src/index.ts')
  assert.equal(toToolCallTitle('write', { path: '/tmp/a.txt' }), 'write /tmp/a.txt')
  assert.equal(toToolCallTitle('read', { path: 'a.ts', offset: 10, limit: 50 }), 'read a.ts (10 - 59)')
  assert.equal(toToolCallTitle('read', { path: 'a.ts', limit: 25 }), 'read a.ts (1 - 25)')
  assert.equal(toToolCallTitle('read', { path: 'a.ts', offset: 40 }), 'read a.ts (from line 40)')
  assert.equal(toToolCallTitle('read', { path: 'a.ts', offset: 0, limit: -5 }), 'read a.ts')
  assert.equal(toToolCallTitle('read', { path: 'a.ts', offset: Number.MAX_SAFE_INTEGER, limit: 2 }), 'read a.ts')
  assert.equal(toToolCallTitle('edit', { path: 'a.ts', offset: 10, limit: 5 }), 'edit a.ts')
  assert.equal(toToolCallTitle('ls', { path: 'src' }), 'ls src')
  assert.equal(toToolCallTitle('grep', { pattern: 'foo', path: 'src' }), 'grep')
})
