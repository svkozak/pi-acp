import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { writeFakePiCommand } from '../helpers/fake-pi-command.js'

function writeFakePi(root: string, argvFile: string): string {
  return writeFakePiCommand(
    root,
    [
      "const { writeFileSync } = require('node:fs')",
      "const readline = require('node:readline')",
      `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)))`,
      "readline.createInterface({ input: process.stdin }).on('line', line => {",
      '  const command = JSON.parse(line)',
      "  process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data: {} }) + '\\n')",
      '})'
    ].join('\n')
  )
}

test('PiRpcProcess passes PI_ACP_PI_ARGS through to pi, quote-aware', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-pi-args '))
  const argvFile = join(root, 'argv.json')
  const launcher = writeFakePi(root, argvFile)

  const previous = process.env.PI_ACP_PI_ARGS
  process.env.PI_ACP_PI_ARGS = '--no-tools --tools "read, bash" --model sonnet'

  try {
    const proc = await PiRpcProcess.spawn({ cwd: root, piCommand: launcher })
    proc.dispose()

    const argv = JSON.parse(readFileSync(argvFile, 'utf8'))
    assert.deepEqual(argv, ['--mode', 'rpc', '--no-themes', '--no-tools', '--tools', 'read, bash', '--model', 'sonnet'])
  } finally {
    if (previous === undefined) delete process.env.PI_ACP_PI_ARGS
    else process.env.PI_ACP_PI_ARGS = previous
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('PiRpcProcess leaves args untouched when PI_ACP_PI_ARGS is unset or empty', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-pi-args '))
  const argvFile = join(root, 'argv.json')
  const launcher = writeFakePi(root, argvFile)

  const previous = process.env.PI_ACP_PI_ARGS
  const expected = ['--mode', 'rpc', '--no-themes']

  try {
    delete process.env.PI_ACP_PI_ARGS
    let proc = await PiRpcProcess.spawn({ cwd: root, piCommand: launcher })
    proc.dispose()
    assert.deepEqual(JSON.parse(readFileSync(argvFile, 'utf8')), expected)

    process.env.PI_ACP_PI_ARGS = '   '
    proc = await PiRpcProcess.spawn({ cwd: root, piCommand: launcher })
    proc.dispose()
    assert.deepEqual(JSON.parse(readFileSync(argvFile, 'utf8')), expected)
  } finally {
    if (previous === undefined) delete process.env.PI_ACP_PI_ARGS
    else process.env.PI_ACP_PI_ARGS = previous
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
