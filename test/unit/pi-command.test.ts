import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPiCommand, resolvePiCommand, shouldUseShellForPiCommand } from '../../src/pi-rpc/command.js'

test('shouldUseShellForPiCommand: enables shell for Windows cmd launchers only', () => {
  const originalPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32' })

  try {
    assert.equal(shouldUseShellForPiCommand('pi.cmd'), true)
    assert.equal(shouldUseShellForPiCommand('C:\\Users\\me\\AppData\\Roaming\\npm\\pi.CMD'), true)
    assert.equal(shouldUseShellForPiCommand('pi.bat'), true)
    assert.equal(shouldUseShellForPiCommand('pi'), false)
    assert.equal(shouldUseShellForPiCommand('C:\\tools\\pi.exe'), false)
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  }
})

test('shouldUseShellForPiCommand: keeps shell disabled on non-Windows', () => {
  const originalPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'darwin' })

  try {
    assert.equal(shouldUseShellForPiCommand('pi.cmd'), false)
    assert.equal(shouldUseShellForPiCommand('pi'), false)
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  }
})

function asPlatform(t: TestContext, platform: NodeJS.Platform) {
  const originalPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: platform })
  t.after(() => Object.defineProperty(process, 'platform', { value: originalPlatform }))
}

function launcherDirs(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-resolve-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const bin = join(root, 'bin')
  for (const dir of [project, bin]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'pi.cmd'), '')
  }
  return { root, project, bin }
}

test('resolvePiCommand: finds bare Windows commands on PATH, never in the project', t => {
  const { project, bin } = launcherDirs(t)
  asPlatform(t, 'win32')
  t.mock.method(process, 'cwd', () => project)
  const env = { PATH: ['.', '', project + '-missing', `"${bin}"`].join(';'), PATHEXT: '.exe;.cmd' }

  assert.equal(resolvePiCommand('pi.cmd', env), join(bin, 'pi.cmd'))
  assert.equal(resolvePiCommand('pi', env), join(bin, 'pi.cmd'))
  assert.equal(resolvePiCommand('pi.cmd', { PATH: '.' }), null)
  assert.equal(resolvePiCommand('pi.cmd', {}), null)
})

test('the default command finds whichever launcher Windows installers create', t => {
  const { root, bin } = launcherDirs(t)
  const winget = join(root, 'winget')
  mkdirSync(winget)
  writeFileSync(join(winget, 'pi.exe'), '')
  // npm also installs an extensionless shell script, which Windows can't run.
  writeFileSync(join(bin, 'pi'), '')
  asPlatform(t, 'win32')

  const find = (...dirs: string[]) => resolvePiCommand(getPiCommand(), { PATH: dirs.join(';'), PATHEXT: '.exe;.cmd' })
  assert.equal(find(winget), join(winget, 'pi.exe'))
  assert.equal(find(bin), join(bin, 'pi.cmd'))
  assert.equal(find(bin, winget), join(bin, 'pi.cmd'))
})

test('resolvePiCommand: leaves commands with a path, and other platforms, unchanged', t => {
  const { project } = launcherDirs(t)
  const explicit = join(project, 'pi.cmd')
  asPlatform(t, 'win32')
  assert.equal(resolvePiCommand(explicit, { PATH: '' }), explicit)
  assert.equal(resolvePiCommand(String.raw`.\pi.cmd`, { PATH: '' }), String.raw`.\pi.cmd`)

  asPlatform(t, 'linux')
  assert.equal(resolvePiCommand('pi', { PATH: '' }), 'pi')
})
