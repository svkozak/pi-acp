import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizePiMessageText, piAssistantReplayChunks } from '../../src/acp/translate/pi-messages.js'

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

test('piAssistantReplayChunks: keeps the text and thinking blocks in order', () => {
  assert.deepEqual(
    piAssistantReplayChunks([
      { type: 'thinking', thinking: 'let me ' },
      { type: 'thinking', thinking: 'think' },
      { type: 'text', text: 'hi' },
      { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      { type: 'text', text: '!' },
      { type: 'thinking', thinking: 'more' }
    ]),
    [
      { sessionUpdate: 'agent_thought_chunk', text: 'let me ', contentIndex: 0 },
      { sessionUpdate: 'agent_thought_chunk', text: 'think', contentIndex: 1 },
      { sessionUpdate: 'agent_message_chunk', text: 'hi', contentIndex: 2 },
      { sessionUpdate: 'agent_message_chunk', text: '!', contentIndex: 4 },
      { sessionUpdate: 'agent_thought_chunk', text: 'more', contentIndex: 5 }
    ]
  )
})

test('piAssistantReplayChunks: skips redacted and empty thinking', () => {
  assert.deepEqual(
    piAssistantReplayChunks([
      { type: 'thinking', thinking: '', thinkingSignature: 'sig' },
      { type: 'thinking', thinking: 'secret', redacted: true },
      { type: 'text', text: 'done' }
    ]),
    [{ sessionUpdate: 'agent_message_chunk', text: 'done', contentIndex: 2 }]
  )
})
