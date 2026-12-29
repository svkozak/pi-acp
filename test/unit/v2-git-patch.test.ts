import test from 'node:test'
import assert from 'node:assert/strict'
import { gitPatch } from '../../src/acp/v2/git-patch.js'

const lines = (...values: string[]) => values.map(value => `${value}\n`).join('')

test('gitPatch: shows the changed lines with three lines of context', () => {
  const before = lines('1', '2', '3', '4', '5', '6', '7', '8', '9')
  assert.equal(
    gitPatch('/w/a.txt', before, before.replace('5\n', 'five\n5b\n')),
    lines(
      'diff --git /w/a.txt /w/a.txt',
      '--- /w/a.txt',
      '+++ /w/a.txt',
      '@@ -2,7 +2,8 @@',
      ' 2',
      ' 3',
      ' 4',
      '-5',
      '+five',
      '+5b',
      ' 6',
      ' 7',
      ' 8'
    )
  )
})

test('gitPatch: marks a new file and a missing line break at the end', () => {
  assert.equal(
    gitPatch('/w/my file.txt', null, 'a\nb'),
    lines(
      'diff --git /w/my file.txt /w/my file.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ /w/my file.txt\t',
      '@@ -0,0 +1,2 @@',
      '+a',
      '+b',
      '\\ No newline at end of file'
    )
  )
})

test('gitPatch: quotes a path as git does', () => {
  assert.match(gitPatch('/w/a"b\t.txt', 'x\n', ''), /^\+\+\+ "\/w\/a\\"b\\011\.txt"$/m)
})
