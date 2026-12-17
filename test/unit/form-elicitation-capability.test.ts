import test from 'node:test'
import assert from 'node:assert/strict'
import type { InitializeRequest } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import type { FormElicitationSupport } from '../../src/acp/extension-ui-form.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

async function createdWith(clientCapabilities: InitializeRequest['clientCapabilities']): Promise<boolean | undefined> {
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  let seen: FormElicitationSupport | undefined
  Object.defineProperty(agent, 'sessions', {
    value: {
      async create(params: { formElicitation?: FormElicitationSupport }) {
        seen = params.formElicitation
        throw new Error('stop after create')
      },
      close() {},
      dispose() {}
    }
  })

  await agent.initialize({ protocolVersion: 1, clientCapabilities })
  await agent.newSession({ cwd: process.cwd(), mcpServers: [] }).catch(() => {})
  return seen?.enabled
}

test('PiAcpAgent: passes form elicitation to new sessions when the client advertises it', async () => {
  assert.equal(await createdWith({ elicitation: { form: {} } }), true)
})

test('PiAcpAgent: does not enable forms for url-only or absent elicitation', async () => {
  assert.equal(await createdWith({ elicitation: { url: {} } }), false)
  assert.equal(await createdWith({}), false)
  assert.equal(await createdWith(undefined), false)
})
