import test from 'node:test'
import assert from 'node:assert/strict'
import type { ContentBlock } from '@agentclientprotocol/sdk/unstable'
import { promptToPiMessage, promptToSessionTitle } from '../../src/acp/translate/prompt.js'

test('promptToPiMessage drops blocks whose annotations.audience excludes assistant', () => {
  const blocks: ContentBlock[] = [
    { type: 'text', text: 'USER_ONLY_SECRET', annotations: { audience: ['user'] } },
    {
      type: 'resource_link',
      name: 'private.txt',
      uri: 'file:///tmp/private.txt',
      annotations: { audience: ['user'] }
    },
    { type: 'image', mimeType: 'image/png', data: 'AAAA', annotations: { audience: ['user'] } },
    {
      type: 'resource',
      resource: { uri: 'file:///tmp/hidden.txt', text: 'HIDDEN_EMBED' },
      annotations: { audience: ['user'] }
    },
    { type: 'audio', mimeType: 'audio/wav', data: 'BBBB', annotations: { audience: ['user'] } },
    { type: 'text', text: 'ASSISTANT_VISIBLE', annotations: { audience: ['assistant'] } },
    { type: 'text', text: ' SHARED', annotations: { audience: ['user', 'assistant'] } },
    { type: 'text', text: ' DEFAULT' }
  ]

  const result = promptToPiMessage(blocks)
  assert.equal(result.message, 'ASSISTANT_VISIBLE SHARED DEFAULT')
  assert.deepEqual(result.images, [])
})

test('promptToSessionTitle ignores user-only text blocks when deriving a title', () => {
  const blocks: ContentBlock[] = [
    { type: 'text', text: 'USER_ONLY_BANNER', annotations: { audience: ['user'] } },
    { type: 'text', text: 'Actual prompt title' }
  ]

  assert.equal(promptToSessionTitle(blocks), 'Actual prompt title')
})
