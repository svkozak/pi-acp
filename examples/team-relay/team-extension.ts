import { Type } from 'typebox'

export default function (pi: any) {
  const address = process.env.PI_ACP_TEAM_URL
  const token = process.env.PI_ACP_TEAM_TOKEN
  if (!address || !token) return
  const url = new URL(address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/message') return

  pi.registerTool({
    name: 'team_send',
    label: 'Send teammate message',
    description:
      'Send a short, task-scoped message to the other authorized agent (A or B). An accepted message is queued, not yet delivered. Do not send secrets or unrelated data.',
    parameters: Type.Object({ target: Type.String(), text: Type.String() }),
    async execute(_id: string, params: { target: string; text: string }, signal: AbortSignal) {
      const result = await fetch(address, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)
      })
      const reply = await result.json()
      return { content: [{ type: 'text', text: JSON.stringify(reply) }], details: {}, isError: !result.ok }
    }
  })
}
