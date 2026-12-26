import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { listPiSessions, readPiSessionTitle } from '../../src/acp/pi-sessions.js'

// Ensures we still pick up session_info.name even if it is older than the tail window.

test('listPiSessions: finds session_info.name even when it is outside the tail window', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const sessionsDir = join(root, 'sessions', '--p--')
  mkdirSync(sessionsDir, { recursive: true })

  const sessionFile = join(sessionsDir, 's.jsonl')

  const header = JSON.stringify({
    type: 'session',
    version: 3,
    id: 'sess-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/tmp/project'
  })
  const info = JSON.stringify({
    type: 'session_info',
    id: 'i1',
    parentId: null,
    timestamp: '2026-01-01T00:00:01.000Z',
    name: 'Named Early'
  })

  // Create a large filler so the name is far outside the last 256KB tail.
  const fillerLine = JSON.stringify({
    type: 'message',
    id: 'm',
    parentId: null,
    timestamp: '2026-01-01T00:00:02.000Z',
    message: { role: 'user', content: 'x'.repeat(2000) }
  })
  const filler = Array.from({ length: 400 }, () => fillerLine).join('\n')

  writeFileSync(sessionFile, [header, info, filler].join('\n') + '\n', { encoding: 'utf8' })

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root

  try {
    const s = listPiSessions().find(x => x.sessionId === 'sess-1')
    assert.ok(s)
    assert.equal(s?.title, 'Named Early')
  } finally {
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})

const prompt = JSON.stringify({ type: 'message', message: { role: 'user', content: 'First question' } }) + '\r\n'
const largeMessage = JSON.stringify({
  type: 'message',
  message: { role: 'assistant', content: 'x'.repeat(300 * 1024) }
})

test('an unnamed session only needs the first prompt block decoded by the line scanner', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'unnamed.jsonl')
  writeFileSync(file, prompt + largeMessage)

  const decode = t.mock.method(StringDecoder.prototype, 'write')
  const title = readPiSessionTitle(file)
  const blocks = decode.mock.callCount()
  decode.mock.restore()
  assert.equal(title, 'First question')
  assert.equal(blocks, 1)
})

test('the only session_info marker can straddle a read boundary outside the tail', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'split.jsonl')
  const padding = ' '.repeat(64 * 1024 - Buffer.byteLength(prompt + '{"type":') - 4)
  const info = JSON.stringify({ type: 'session_info', name: '改名 🚀' })
  writeFileSync(file, prompt + padding + info + '\r\n' + largeMessage)
  assert.equal(readPiSessionTitle(file), '改名 🚀')
})

test('old renames use the latest valid session_info and ignore unrelated marker text', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'renamed.jsonl')
  const entries = [
    '{"type":"session_info","name":"Earlier"}',
    '{"type":"session_info","name":"Later"}',
    '{"type":"message","content":"session_info","name":"Ignored"}',
    '{"type":"session_info","name":',
    largeMessage
  ]
  writeFileSync(file, prompt + entries.join('\n'))
  assert.equal(readPiSessionTitle(file), 'Later')
})

test('a rename crossing the tail boundary is read as a complete record', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'partial.jsonl')
  const rename = JSON.stringify({ type: 'session_info', name: '跨界' }) + '\r\n'
  for (const start of [4, 12, 24]) {
    const padding = 'x'.repeat(256 * 1024 - Buffer.byteLength(rename) + start)
    writeFileSync(file, prompt + rename + padding)
    assert.equal(readPiSessionTitle(file), '跨界')
  }
})
