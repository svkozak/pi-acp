import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { toV2Commands, toV2ConfigOptions, toV2Updates } from '../../src/acp/v2/updates.js'

const cwd = resolve('/w')

test('toV2Updates: turns an edit into structured changes with a patch', () => {
  const diff = (oldText: string | null) =>
    toV2Updates(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        content: [{ type: 'diff', path: 'a.txt', oldText, newText: 'new\n' }]
      },
      cwd
    )[0] as { content: Array<{ changes: unknown; patch: { format: string; text: string } }> }
  const path = resolve(cwd, 'a.txt')

  const [modified] = diff('old\n').content
  assert.deepEqual(modified.changes, [{ operation: 'modify', path, fileType: 'text' }])
  assert.equal(modified.patch.format, 'git_patch')
  assert.match(modified.patch.text, /^-old\n\+new$/m)
  assert.deepEqual(diff(null).content[0].changes, [{ operation: 'add', path, fileType: 'text' }])
})

test('toV2Updates: drops what ACP v2 has no place for', () => {
  assert.deepEqual(toV2Updates({ sessionUpdate: 'current_mode_update', currentModeId: 'high' }, cwd), [])
  const state = { piAcp: { queueDepth: 0, running: true } }
  assert.deepEqual(toV2Updates({ sessionUpdate: 'session_info_update', _meta: state }, cwd), [])
})

test('toV2Commands and toV2ConfigOptions: use the v2 names', () => {
  assert.deepEqual(
    toV2Commands([
      { name: 'compact', description: 'Compact', input: { hint: 'instructions' } },
      { name: 'export', description: 'Export' }
    ]),
    [
      { type: 'command', name: 'compact', description: 'Compact', input: { type: 'text', hint: 'instructions' } },
      { type: 'command', name: 'export', description: 'Export' }
    ]
  )
  const option = { type: 'select' as const, name: 'Model', currentValue: 'm', options: [{ value: 'm', name: 'M' }] }
  assert.deepEqual(toV2ConfigOptions([{ id: 'model', ...option }]), [{ configId: 'model', ...option }])
})
