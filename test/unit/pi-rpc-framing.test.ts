import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PiRpcProcess, type PiRpcEvent } from '../../src/pi-rpc/process.js'

function makeProcess(): { stdout: PassThrough; events: PiRpcEvent[]; proc: PiRpcProcess } {
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: () => true
  })
  // The constructor is private in TS only; tests drive it directly to avoid spawning `pi`.
  const Constructor = PiRpcProcess as unknown as new (child: ChildProcessWithoutNullStreams) => PiRpcProcess
  const proc = new Constructor(child as unknown as ChildProcessWithoutNullStreams)
  const events: PiRpcEvent[] = []
  proc.onEvent(event => events.push(event))
  return { stdout, events, proc }
}

const flush = () => new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)))

test('PiRpcProcess framing: U+2028 and U+2029 inside JSON strings do not split a message', async () => {
  const { stdout, events } = makeProcess()
  const text = 'before middle after'
  stdout.write(JSON.stringify({ type: 'probe', text }) + '\n')
  await flush()
  assert.deepEqual(events, [{ type: 'probe', text }])
})

test('PiRpcProcess framing: reassembles lines and multi-byte characters split across chunks', async () => {
  const { stdout, events } = makeProcess()
  const bytes = Buffer.from(
    [
      { type: 'probe', text: 'héllo 🌍 '.repeat(50) },
      { type: 'probe', text: 'second' }
    ]
      .map(event => JSON.stringify(event) + '\n')
      .join('')
  )
  for (let i = 0; i < bytes.length; i += 7) stdout.write(bytes.subarray(i, i + 7))
  await flush()
  assert.deepEqual(events, [
    { type: 'probe', text: 'héllo 🌍 '.repeat(50) },
    { type: 'probe', text: 'second' }
  ])
})

test('PiRpcProcess framing: strips CRLF and dispatches an unterminated final line at end of stream', async () => {
  const { stdout, events } = makeProcess()
  stdout.write('{"type":"first"}\r\n{"type":"last"}')
  stdout.end()
  await flush()
  assert.deepEqual(events, [{ type: 'first' }, { type: 'last' }])
})

test('PiRpcProcess: the first listener receives events pi sent before anyone listened, in order', async () => {
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: () => true
  })
  const Constructor = PiRpcProcess as unknown as new (child: ChildProcessWithoutNullStreams) => PiRpcProcess
  const proc = new Constructor(child as unknown as ChildProcessWithoutNullStreams)
  stdout.write(JSON.stringify({ type: 'message_end', n: 1 }) + '\n')
  stdout.write(JSON.stringify({ type: 'message_end', n: 2 }) + '\n')
  await flush()

  const events: PiRpcEvent[] = []
  proc.onEvent(event => events.push(event))
  stdout.write(JSON.stringify({ type: 'message_end', n: 3 }) + '\n')
  await flush()
  assert.deepEqual(
    events.map(e => e.n),
    [1, 2, 3]
  )
})
