import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSafeExportPath } from '../../src/acp/agent.js'

test('resolveSafeExportPath returns canonical path inside workspace for new or regular files', () => {
  const ws = mkdtempSync(join(tmpdir(), 'pi-acp-export-ok-'))
  const realWs = realpathSync(ws)

  const fresh = resolveSafeExportPath(ws, 'sess-123')
  assert.equal(fresh, join(realWs, 'pi-session-sess-123.html'))

  writeFileSync(fresh, '<html>old</html>', 'utf-8')
  const existingRegular = resolveSafeExportPath(ws, 'sess-123')
  assert.equal(existingRegular, fresh)
})

test(
  'resolveSafeExportPath rejects a pre-existing symlink at the predictable export path',
  { skip: process.platform === 'win32' },
  () => {
    const ws = mkdtempSync(join(tmpdir(), 'pi-acp-export-ws-'))
    const outside = mkdtempSync(join(tmpdir(), 'pi-acp-export-outside-'))
    const outsideTarget = join(outside, 'victim.txt')
    writeFileSync(outsideTarget, 'untouched', 'utf-8')

    const exportLink = join(ws, 'pi-session-sess_42.html')
    symlinkSync(outsideTarget, exportLink)

    assert.throws(() => resolveSafeExportPath(ws, 'sess:42'), /Refusing to overwrite symbolic link/)
    assert.equal(readFileSync(outsideTarget, 'utf-8'), 'untouched')

    const danglingLink = join(ws, 'pi-session-dangling.html')
    symlinkSync(join(outside, 'does-not-exist.html'), danglingLink)
    assert.throws(() => resolveSafeExportPath(ws, 'dangling'), /Refusing to overwrite symbolic link/)
  }
)

test('resolveSafeExportPath rejects a directory at the export path', () => {
  const ws = mkdtempSync(join(tmpdir(), 'pi-acp-export-dir-'))
  mkdirSync(join(ws, 'pi-session-dir_case.html'))

  assert.throws(() => resolveSafeExportPath(ws, 'dir:case'), /Refusing to overwrite non-regular file/)
})
