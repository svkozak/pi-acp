import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'

function makeProcess() {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdin, stdout, stderr })
  const Constructor = PiRpcProcess as unknown as new (child: ChildProcessWithoutNullStreams) => PiRpcProcess
  return { proc: new Constructor(child as unknown as ChildProcessWithoutNullStreams), stdout, stdin, stderr }
}

test("PiRpcProcess forwards pi's stderr and non-JSON stdout lines to stderr, tagged with pi's pid", async t => {
  const written: string[] = []
  t.mock.method(process.stderr, 'write', (chunk: string) => {
    written.push(String(chunk))
    return true
  })
  const { proc, stdout, stdin, stderr } = makeProcess()

  stdout.write('Loaded extension foo\n')
  stdout.write(JSON.stringify({ type: 'agent_start' }) + '\n')
  stderr.write('Failed to load extension bar:\n  Error: boom')
  stderr.end(' (partial last line)')
  stdout.end()
  await Promise.all([once(stderr, 'close'), once(stdout, 'close')])
  stdin.destroy()

  // stdout and stderr are independent streams, so only the order within each is fixed.
  assert.deepEqual(
    written.filter(line => !line.includes('Loaded')),
    ['[pi 4242] Failed to load extension bar:\n', '[pi 4242]   Error: boom (partial last line)\n']
  )
  assert.deepEqual(
    written.filter(line => line.includes('Loaded')),
    ['[pi 4242] Loaded extension foo\n']
  )
  assert.deepEqual(proc.consumePreludeLines(), ['Loaded extension foo'])
})

test('PiRpcProcess keeps running when writing to stderr throws', async t => {
  t.mock.method(process.stderr, 'write', () => {
    throw new Error('EPIPE')
  })
  const { stdout, stdin, stderr } = makeProcess()

  stderr.end('diagnostic\n')
  stdout.end('not json\n')
  await Promise.all([once(stderr, 'close'), once(stdout, 'close')])
  stdin.destroy()
})

test("PiRpcProcess adds pi's last stderr lines to the exit error, even when they arrive after 'exit'", async t => {
  t.mock.method(process.stderr, 'write', () => true)
  const { proc, stdout, stdin, stderr } = makeProcess()
  const child = (proc as unknown as { child: EventEmitter }).child
  t.after(() => {
    stdout.destroy()
    stdin.destroy()
  })

  const pending = proc.getState()
  child.emit('exit', 1, null)
  for (let i = 1; i <= 12; i++) stderr.write(`line ${i}\n`)
  stderr.end('Error: broken extension exploded')

  const lines = Array.from({ length: 9 }, (_, i) => `line ${i + 4}`)
  const expected = `pi process exited (code=1, signal=null):\n${[...lines, 'Error: broken extension exploded'].join('\n')}`
  await assert.rejects(pending, (err: Error) => err.message === expected)
})

test('PiRpcProcess exit error stays plain when pi wrote nothing to stderr', async t => {
  const { proc, stdout, stdin, stderr } = makeProcess()
  const child = (proc as unknown as { child: EventEmitter }).child
  t.after(() => {
    stdout.destroy()
    stdin.destroy()
    stderr.destroy()
  })

  const pending = proc.getState()
  child.emit('exit', 0, null)

  await assert.rejects(pending, (err: Error) => err.message === 'pi process exited (code=0, signal=null)')
})

test("PiRpcProcess reports why pi exited to a request sent after pi's stdin closed", async t => {
  t.mock.method(process.stderr, 'write', () => true)
  const { proc, stdout, stdin, stderr } = makeProcess()
  const child = (proc as unknown as { child: EventEmitter }).child
  t.after(() => stdout.destroy())
  stdin.destroy()

  const pending = proc.getState()
  stderr.end('Access is denied.')
  setTimeout(() => child.emit('exit', 1, null), 20)

  await assert.rejects(pending, { message: 'pi process exited (code=1, signal=null):\nAccess is denied.' })
  await assert.rejects(proc.getState(), /pi process exited/)
})
