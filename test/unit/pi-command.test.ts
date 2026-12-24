import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultPiCommand,
  resolvePiCommand,
  resolvePiInvocation,
  shouldUseShellForPiCommand
} from '../../src/pi-rpc/command.js'

test('defaultPiCommand: uses pi.cmd on Windows and pi elsewhere', () => {
  const originalPlatform = process.platform

  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    assert.equal(defaultPiCommand(), 'pi.cmd')

    Object.defineProperty(process, 'platform', { value: 'darwin' })
    assert.equal(defaultPiCommand(), 'pi')
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  }
})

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

test('resolvePiCommand: leaves commands with a path, and other platforms, unchanged', t => {
  const { project } = launcherDirs(t)
  const explicit = join(project, 'pi.cmd')
  asPlatform(t, 'win32')
  assert.equal(resolvePiCommand(explicit, { PATH: '' }), explicit)
  assert.equal(resolvePiCommand(String.raw`.\pi.cmd`, { PATH: '' }), String.raw`.\pi.cmd`)

  asPlatform(t, 'linux')
  assert.equal(resolvePiCommand('pi', { PATH: '' }), 'pi')
})

test('resolvePiInvocation: uses native argv for the managed Windows launcher selected on PATH', t => {
  const { root, bin } = launcherDirs(t)
  asPlatform(t, 'win32')
  const install = join(root, 'install')
  const pkg = join(install, 'releases', '1.2.3', 'node_modules', '@earendil-works', 'pi-coding-agent')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(bin, 'pi-launcher.js'), '')
  writeFileSync(join(install, 'current-version'), '1.2.3')
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { pi: 'cli.cjs' } }))
  writeFileSync(join(pkg, 'cli.cjs'), '')
  const env = { PATH: bin, PATHEXT: '.CMD' }
  const actual = resolvePiInvocation(undefined, env)
  assert.deepEqual(actual, {
    command: process.execPath,
    args: [join(pkg, 'cli.cjs')],
    env: { ...env, PI_MANAGED_INSTALL_ROOT: install },
    shell: false
  })
  // Explicit overrides are still honored.
  assert.equal(resolvePiInvocation(join(bin, 'pi.cmd'), env)?.shell, true)
  const other = join(root, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'pi.cmd'), '')
  assert.equal(resolvePiInvocation(undefined, { PATH: other + ';' + bin })?.command, join(other, 'pi.cmd'))
  writeFileSync(join(install, 'current-version'), '..')
  assert.equal(resolvePiInvocation(undefined, env)?.command, join(bin, 'pi.cmd'))
})
