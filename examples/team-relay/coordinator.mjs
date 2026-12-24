import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { realpath } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Relay, deliverMessage } from './relay.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const promptBlock = text => [{ type: 'text', text }]
const adapter = fileURLToPath(new URL('../../dist/index.js', import.meta.url))

class Client {
  constructor(name, cwd, url, token, adapterPath) {
    this.name = name
    this.id = 0
    this.pending = new Map()
    this.busy = false
    this.child = spawn(process.execPath, [adapterPath], {
      cwd,
      env: { ...process.env, PI_ACP_TEAM_URL: url, PI_ACP_TEAM_TOKEN: token },
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true
    })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => {
      let m
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (m.method && m.id !== undefined) {
        // The demo cannot approve arbitrary tools or interactive requests.
        if (m.method === 'session/request_permission')
          this.send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } })
        else this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Unsupported in example' } })
        return
      }
      const pending = this.pending.get(m.id)
      if (!pending) return
      this.pending.delete(m.id)
      clearTimeout(pending.timer)
      if (m.error) pending.reject(Error(m.error.message))
      else pending.resolve(m.result)
    })
    const stop = error => {
      this.closed = true
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(error)
      }
      this.pending.clear()
    }
    this.child.on('error', stop)
    this.child.on('exit', () => stop(Error('ACP process exited')))
    this.child.stdin.on('error', stop)
  }

  send(m) {
    if (this.closed || !this.child.stdin.writable) throw Error('ACP input closed')
    this.child.stdin.write(JSON.stringify(m) + '\n')
  }

  request(method, params, timeout = 15000) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error(method + ' timed out'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async initialize(cwd) {
    await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'team-relay-example', version: '1' }
    })
    const session = await this.request('session/new', { cwd, mcpServers: [] }, 30000)
    this.sessionId = session.sessionId
  }

  start(text) {
    this.busy = true
    this.turn = this.request('session/prompt', { sessionId: this.sessionId, prompt: promptBlock(text) }, 90000)
      .catch(error => {
        this.failure = error
      })
      .finally(() => {
        this.busy = false
      })
  }

  stop() {
    if (!this.closed && this.sessionId) {
      try {
        this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })
      } catch {
        /* process already closed */
      }
    }
  }

  close() {
    this.child.kill()
  }
}

export async function runDemo(cwd, { adapterPath = adapter, log = console.log } = {}) {
  const relay = new Relay(['A', 'B'])
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/message' || req.headers.host !== '127.0.0.1:' + server.address().port)
        throw Error('Invalid endpoint')
      const token = req.headers.authorization?.replace(/^Bearer /, '')
      if (!relay.tokens.has(token)) throw Error('Unauthorized sender')
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (Buffer.byteLength(body) > 20000) throw Error('Request too large')
      }
      const { target, text } = JSON.parse(body)
      const accepted = relay.accept(token, target, text)
      res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify(accepted))
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/message'
  const peers = ['A', 'B'].map(name => new Client(name, cwd, url, relay.token(name), adapterPath))
  const directions = new Set()
  let interrupted = false
  const interrupt = () => {
    interrupted = true
    relay.stop()
    for (const peer of peers) peer.stop()
  }
  process.once('SIGINT', interrupt)
  try {
    await Promise.all(peers.map(peer => peer.initialize(cwd)))
    peers[0].start(
      'You are A. Use team_send to send B the message HELLO_A. Wait no longer than this turn, then finish. No files or other tools.'
    )
    peers[1].start(
      'You are B. Use team_send to send A the message HELLO_B. Wait no longer than this turn, then finish. No files or other tools.'
    )
    const deadline = Date.now() + 90000
    while (!interrupted && Date.now() < deadline) {
      for (const peer of peers) {
        if (peer.failure) throw peer.failure
        const message = relay.peek(peer.name)
        if (!message) continue
        const status = await deliverMessage(peer, message)
        if (status !== 'deferred') {
          relay.acknowledge(peer.name, message.id)
          directions.add(message.sender + '->' + message.target)
          log(message.sender + ' -> ' + message.target + ': ' + status)
        }
      }
      if (peers.every(peer => !peer.busy && !relay.peek(peer.name))) break
      await sleep(100)
    }
    if (!interrupted && directions.size !== 2)
      throw Error('Both directions did not deliver. Check extension loading and model tool use.')
    if (!interrupted && peers.some(peer => peer.busy || relay.peek(peer.name))) throw Error('Example deadline exceeded')
    return { messages: relay.count, directions: [...directions] }
  } finally {
    relay.stop()
    for (const peer of peers) peer.stop()
    await sleep(200)
    for (const peer of peers) peer.close()
    server.close()
    server.closeAllConnections()
    process.off('SIGINT', interrupt)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 4 || process.argv[2] !== '--run') {
    console.error('Usage: node examples/team-relay/coordinator.mjs --run <trusted-scratch-workspace>')
    process.exitCode = 2
  } else {
    await runDemo(await realpath(process.argv[3]))
  }
}
