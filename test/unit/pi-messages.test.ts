import test from 'node:test'
import assert from 'node:assert/strict'
import {
  indexPiToolCalls,
  normalizePiAssistantText,
  normalizePiMessageText
} from '../../src/acp/translate/pi-messages.js'

test('normalizePiMessageText: supports string', () => {
  assert.equal(normalizePiMessageText('hello'), 'hello')
})

test('normalizePiMessageText: joins text blocks', () => {
  assert.equal(
    normalizePiMessageText([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b' },
      { type: 'not_text', x: 1 }
    ]),
    'ab'
  )
})

test('normalizePiAssistantText: joins only text blocks', () => {
  assert.equal(
    normalizePiAssistantText([
      { type: 'text', text: 'hi' },
      { type: 'thinking', text: '...' },
      { type: 'text', text: '!' }
    ]),
    'hi!'
  )
})

test('indexPiToolCalls: indexes toolCall blocks by id and ignores other content', () => {
  const index = new Map<string, unknown>()
  indexPiToolCalls(index, [
    { type: 'text', text: 'ignored' },
    { type: 'toolCall', id: 'a', name: 'bash', arguments: { command: 'ls' } },
    { type: 'toolCall', id: 'a', name: 'bash', arguments: { command: 'duplicate' } },
    { type: 'toolCall', name: 'no-id', arguments: { command: 'x' } },
    { type: 'toolCall', id: 'b', name: 'write' }
  ])
  assert.deepEqual(
    [...index],
    [
      ['a', { command: 'ls' }],
      ['b', undefined]
    ]
  )
  indexPiToolCalls(index, 'not-an-array')
  indexPiToolCalls(index, undefined)
  assert.equal(index.size, 2)
})
