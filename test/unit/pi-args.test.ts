import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { splitArgs } from '../../src/pi-rpc/args.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { writeFakePiCommand } from '../helpers/fake-pi-command.js'

test('splitArgs: keeps quoted text together, also when empty', () => {
  assert.deepEqual(splitArgs(' --tools  "read, bash"\n--no-mcp '), ['--tools', 'read, bash', '--no-mcp'])
  assert.deepEqual(splitArgs(`--system-prompt "" --no-tools`), ['--system-prompt', '', '--no-tools'])
  assert.deepEqual(splitArgs(`--a="it's" --b='say "hi"'`), [`--a=it's`, '--b=say "hi"'])
  assert.deepEqual(splitArgs(String.raw`--skill "C:\My Skills\one"`), ['--skill', String.raw`C:\My Skills\one`])
  assert.deepEqual(splitArgs('  '), [])
  assert.throws(() => splitArgs("--append-system-prompt don't --exclude-tools bash"), /unclosed quote/)
})

test('PI_ACP_PI_ARGS is passed on to pi', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-pi-args-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  t.after(() => delete process.env.PI_ACP_PI_ARGS)
  const piCommand = writeFakePiCommand(
    root,
    `require('node:fs').writeFileSync(__dirname + '/argv', JSON.stringify(process.argv.slice(2)))`
  )

  process.env.PI_ACP_PI_ARGS = '--system-prompt "" --tools "read, bash"'
  const proc = await PiRpcProcess.spawn({ cwd: root, piCommand, sessionPath: 'one.jsonl' })
  proc.dispose()
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'argv'), 'utf8')), [
    ...['--mode', 'rpc', '--no-themes', '--session', 'one.jsonl'],
    ...['--system-prompt', '', '--tools', 'read, bash']
  ])

  process.env.PI_ACP_PI_ARGS = '--exclude-tools "bash'
  await assert.rejects(PiRpcProcess.spawn({ cwd: root, piCommand }), {
    name: 'PiRpcSpawnError',
    message: /PI_ACP_PI_ARGS has an unclosed quote/
  })
})
