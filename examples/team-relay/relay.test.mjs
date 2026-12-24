import test from 'node:test'
import assert from 'node:assert/strict'
import { Relay, deliverMessage } from './relay.mjs'

test('routes bidirectional messages using verified member identity and acknowledges in order', () => {
  const relay = new Relay(['A', 'B'], 2)
  const a = relay.accept(relay.token('A'), 'B', 'HELLO_A')
  const b = relay.accept(relay.token('B'), 'A', 'HELLO_B')
  assert.deepEqual(relay.peek('B'), { id: a.id, sender: 'A', target: 'B', text: 'HELLO_A' })
  assert.deepEqual(relay.peek('A'), { id: b.id, sender: 'B', target: 'A', text: 'HELLO_B' })
  assert.throws(() => relay.acknowledge('B', b.id), /Out-of-order/)
  relay.acknowledge('B', a.id)
  relay.acknowledge('A', b.id)
  assert.equal(relay.peek('B'), undefined)
  assert.throws(() => relay.accept(relay.token('A'), 'B', 'extra'), /budget/)
})

test('rejects unauthorized sender, unknown recipient, oversized messages and stopped team', () => {
  const relay = new Relay(['A', 'B'])
  assert.throws(() => relay.accept('invalid', 'A', 'hello'), /Unauthorized/)
  assert.throws(() => relay.accept(relay.token('A'), 'C', 'hello'), /recipient/)
  assert.throws(() => relay.accept(relay.token('A'), 'B', 'x'.repeat(4001)), /Invalid/)
  relay.stop()
  assert.throws(() => relay.accept(relay.token('A'), 'B', 'hello'), /stopped/)
})

test('active peer uses native steering; idle peer starts a new turn; settling peer defers', async () => {
  const starts = []
  const calls = []
  let outcome = 'injected'
  const peer = {
    busy: true,
    sessionId: 'session-B',
    async request(method, params) {
      calls.push({ method, params })
      return { outcome }
    },
    start(text) {
      starts.push(text)
    }
  }
  const message = { sender: 'A', target: 'B', text: 'HELLO' }
  assert.equal(await deliverMessage(peer, message), 'injected')
  assert.equal(calls[0].method, '_session/steering')
  assert.equal(calls[0].params.sessionId, 'session-B')
  assert.equal(starts.length, 0)
  outcome = 'promptRequired'
  assert.equal(await deliverMessage(peer, message), 'deferred')
  peer.busy = false
  assert.equal(await deliverMessage(peer, message), 'new turn requested')
  assert.match(starts[0], /HELLO/)
  assert.equal(calls.length, 2)
})

test('end-to-end example relays two mock ACP agents over loopback without model calls', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { runDemo } = await import('./coordinator.mjs')
  const root = await mkdtemp(join(tmpdir(), 'pi-acp-team-example-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const fake = join(root, 'mock-agent.mjs')
  await writeFile(
    fake,
    [
      "import { createInterface } from 'node:readline'",
      "const out = (id, result) => console.log(JSON.stringify({jsonrpc:'2.0', id, result}))",
      'let running = false',
      "createInterface({input:process.stdin}).on('line', async line => {",
      '  const m=JSON.parse(line)',
      "  if(m.method==='initialize') return out(m.id,{protocolVersion:1})",
      "  if(m.method==='session/new') return out(m.id,{sessionId:'demo'})",
      "  if(m.method==='_session/steering') return out(m.id,{outcome:running?'injected':'promptRequired'})",
      "  if(m.method!=='session/prompt') return",
      '  running=true',
      '  const text=m.params.prompt[0].text',
      "  if(text.startsWith('You are ')){",
      "    const target=text.startsWith('You are A')?'B':'A'",
      "    const r=await fetch(process.env.PI_ACP_TEAM_URL,{method:'POST',headers:{Authorization:'Bearer '+process.env.PI_ACP_TEAM_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({target,text:'HELLO'})})",
      '    if(!r.ok) process.exit(1)',
      '  }',
      "  setTimeout(()=>{running=false;out(m.id,{stopReason:'end_turn'})},300)",
      '})'
    ].join('\n')
  )
  const result = await runDemo(root, { adapterPath: fake, log: () => {} })
  assert.equal(result.messages, 2)
  assert.deepEqual(result.directions.sort(), ['A->B', 'B->A'])
})
