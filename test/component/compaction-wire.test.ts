import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentSideConnection, ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess } from '../helpers/fakes.js'

class CompactingProcess extends FakePiRpcProcess {
  constructor(
    readonly sessionId: string,
    readonly sessionFile: string
  ) {
    super()
  }
  dispose() {}
  async getState() {
    return { sessionId: this.sessionId, sessionFile: this.sessionFile, thinkingLevel: 'medium' }
  }
  async prompt(message: string, attachments: unknown[] = []) {
    await super.prompt(message, attachments)
    setImmediate(() => {
      this.emit({ type: 'compaction_start', reason: 'threshold' })
      this.emit({
        type: 'compaction_end',
        reason: 'threshold',
        result: { summary: 'Private summary' },
        aborted: false,
        willRetry: false
      })
      this.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } })
      this.emit({ type: 'agent_settled' })
    })
  }
}

class StillCompactingProcess extends CompactingProcess {
  async prompt(message: string, attachments: unknown[] = []) {
    await FakePiRpcProcess.prototype.prompt.call(this, message, attachments)
    setImmediate(() => this.emit({ type: 'compaction_start', reason: 'threshold' }))
  }
}

function setup(t: TestContext, Process: typeof CompactingProcess = CompactingProcess) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-compaction-wire-'))
  const oldDir = process.env.PI_CODING_AGENT_DIR
  const oldPath = process.env.PATH
  process.env.PI_CODING_AGENT_DIR = root
  process.env.PATH = root
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldDir
    process.env.PATH = oldPath
    rmSync(root, { recursive: true, force: true })
  })

  let spawned = 0
  t.mock.method(PiRpcProcess, 'spawn', async () => {
    const id = `compaction-${spawned++}`
    const file = join(root, `${id}.jsonl`)
    writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, cwd: root }) + '\n')
    return new Process(id, file)
  })

  const pipe = () =>
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        t.after(() => controller.terminate())
      }
    })
  const clientToAgent = pipe()
  const agentToClient = pipe()
  const observer = new FakeAgentSideConnection()
  const client = new ClientSideConnection(() => observer, ndJsonStream(clientToAgent.writable, agentToClient.readable))
  new AgentSideConnection(
    conn => {
      const agent = new PiAcpAgent(conn)
      t.after(() => agent.dispose())
      return agent
    },
    ndJsonStream(agentToClient.writable, clientToAgent.readable)
  )
  return { root, client, observer }
}

for (const advertised of [true, false]) {
  for (const operation of ['new', 'load'] as const) {
    test(
      `ACP session/${operation} ${advertised ? 'sends compaction updates to a client that advertises them' : 'keeps plain text for a client that does not advertise compaction'}`,
      { timeout: 5000 },
      async t => {
        const { root, client, observer } = setup(t)
        await client.initialize({
          protocolVersion: 1,
          clientCapabilities: advertised ? { session: { compaction: {} } } : {}
        })
        const { sessionId } = await client.newSession({ cwd: root, mcpServers: [] })
        if (operation === 'load') await client.loadSession({ sessionId, cwd: root, mcpServers: [] })
        const before = observer.updates.length

        const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'one' }] })
        assert.equal(response.stopReason, 'end_turn')

        const updates = observer.updates.slice(before).map(({ update }) => update)
        const compactions = updates.filter(update => update.sessionUpdate === 'compaction_update')
        const texts = updates.flatMap(update =>
          update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' && update.content.text.trim()
            ? [update.content.text]
            : []
        )
        if (advertised) {
          const id = compactions[0]?.compactionId
          assert.equal(typeof id, 'string')
          assert.deepEqual(compactions, [
            { sessionUpdate: 'compaction_update', compactionId: id, status: 'in_progress' },
            { sessionUpdate: 'compaction_update', compactionId: id, status: 'completed' }
          ])
          assert.deepEqual(texts, [])
        } else {
          assert.deepEqual(compactions, [])
          assert.deepEqual(texts, [
            'Context nearing limit, running automatic compaction...',
            'Automatic compaction finished; context was summarized to continue the session.'
          ])
        }
        assert.equal(JSON.stringify(updates).includes('Private summary'), false)
      }
    )
  }
}

for (const operation of ['close', 'load'] as const) {
  test(`ACP session/${operation} cancels a running compaction before it responds`, { timeout: 5000 }, async t => {
    const { root, client, observer } = setup(t, StillCompactingProcess)
    await client.initialize({ protocolVersion: 1, clientCapabilities: { session: { compaction: {} } } })
    const { sessionId } = await client.newSession({ cwd: root, mcpServers: [] })
    const prompt = client.prompt({ sessionId, prompt: [{ type: 'text', text: 'one' }] })
    const compactions = () =>
      observer.updates.flatMap(({ update }) => (update.sessionUpdate === 'compaction_update' ? [update] : []))
    for (let i = 0; i < 100 && !compactions().length; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(compactions().length, 1)

    if (operation === 'close') await client.closeSession({ sessionId })
    else await client.loadSession({ sessionId, cwd: root, mcpServers: [] })

    const id = compactions()[0]?.compactionId
    assert.deepEqual(compactions(), [
      { sessionUpdate: 'compaction_update', compactionId: id, status: 'in_progress' },
      { sessionUpdate: 'compaction_update', compactionId: id, status: 'cancelled' }
    ])
    assert.equal((await prompt).stopReason, 'cancelled')
  })
}
