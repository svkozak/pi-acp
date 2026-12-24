import { randomBytes } from 'node:crypto'

// Client-owned routing: tokens identify senders, not model-supplied names.
export class Relay {
  constructor(names, maxMessages = 8) {
    if (new Set(names).size !== names.length || names.length < 2) throw Error('Unique members required')
    this.tokens = new Map(names.map(name => [randomBytes(24).toString('hex'), name]))
    this.inboxes = new Map(names.map(name => [name, []]))
    this.maxMessages = maxMessages
    this.count = 0
    this.stopped = false
  }

  token(name) {
    return [...this.tokens].find(([, member]) => member === name)?.[0]
  }

  accept(token, target, text) {
    const sender = this.tokens.get(token)
    if (!sender) throw Error('Unauthorized sender')
    if (this.stopped) throw Error('Team stopped')
    if (!this.inboxes.has(target) || target === sender) throw Error('Unknown or self recipient')
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw Error('Invalid message')
    if (this.count >= this.maxMessages) throw Error('Message budget exhausted')
    const message = { id: ++this.count, sender, target, text }
    this.inboxes.get(target).push(message)
    return { id: message.id, state: 'queued' }
  }

  peek(name) {
    return this.inboxes.get(name)?.[0]
  }

  acknowledge(name, id) {
    const inbox = this.inboxes.get(name)
    if (!inbox || inbox[0]?.id !== id) throw Error('Out-of-order acknowledgement')
    inbox.shift()
  }

  stop() {
    this.stopped = true
  }
}

/** Forward one queued message, preserving it if an active prompt has not yet settled. */
export async function deliverMessage(peer, message) {
  const text = '[Team message from ' + message.sender + ']\n' + message.text
  if (peer.busy) {
    const answer = await peer.request('_session/steering', {
      sessionId: peer.sessionId,
      prompt: [{ type: 'text', text }],
      _meta: { steering: { idleBehavior: 'promptRequired' } }
    })
    if (answer.outcome === 'injected') return 'injected'
    if (answer.outcome !== 'promptRequired') throw Error('Unexpected steering outcome')
    if (peer.busy) return 'deferred'
  }
  peer.start(text)
  return 'new turn requested'
}
