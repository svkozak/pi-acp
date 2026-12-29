import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { getPiAcpDir } from '../../src/acp/paths.js'
import { deletePromptLog, PromptLog } from '../../src/acp/v2/prompt-log.js'

test('PromptLog: keeps the IDs of prompts for the next process', () => {
  const dir = join(getPiAcpDir(), 'prompts')
  const log = new PromptLog('../s1')
  log.add({ messageId: 'm1', piMessage: '1000' })
  log.add({ messageId: 'm2', piMessage: '2000', idempotencyKey: 'key' })
  const [file] = readdirSync(dir)
  appendFileSync(join(dir, file), '\n{"messageId":"m3","piMe')
  new PromptLog('../s1').add({ messageId: 'm4', piMessage: '4000' })

  const next = new PromptLog('../s1')
  assert.deepEqual(
    ['1000', '2000', '3000', '4000'].map(piMessage => next.messageIdOf(piMessage)),
    ['m1', 'm2', undefined, 'm4']
  )
  assert.equal(next.withIdempotencyKey('key'), 'm2')
  assert.equal(new PromptLog('s2').withIdempotencyKey('key'), undefined)
  deletePromptLog('../s1')
  assert.deepEqual(readdirSync(dir), [])
})
