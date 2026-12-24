# Optional example: client-side team message relay

ACP sessions let clients coordinate independent agents without changing the adapter's protocol. This example demonstrates two peers using a Pi extension tool (`team_send`) and a client-owned, loopback-only message relay. The coordinator delivers messages using `_session/steering` while a peer is running, or starts another `session/prompt` when the peer is idle.

The example is intentionally opt-in, not part of the adapter's default runtime. It does not implement a task scheduler, recursive delegation, cost accounting, or workspace sandbox.

## Run

1. Build the adapter (`npm ci && npm run build`).
2. Use an empty, trusted scratch workspace with Pi and an authorized model provider already configured. Explicitly add `team-extension.ts` to that workspace's Pi project extensions (`.pi/extensions/team-relay.ts`) and trust the project through Pi's ordinary workflow. Do not install this extension into unrelated projects.
3. Run `node examples/team-relay/coordinator.mjs --run <trusted-scratch-workspace>`. The run invokes a configured model and can incur API charges.
4. The two peers are prompted to exchange a short synthetic message. The log reports sender, recipient, and delivery disposition; no message body or credential is printed. Ctrl+C cancels the demonstration.

The coordinator starts separate adapter processes, each with a unique authorization token. The relay only accepts messages between the two registered peers, caps message size/count, and listens on an ephemeral loopback port. Queued messages do not constitute a delivery guarantee; acknowledgement happens only after a successful native steering injection or submission of a new-turn request; this is illustrative and not durable delivery. The demonstration denies interactive ACP permission requests, but **is not an operating-system sandbox**: Pi retains its ordinary project/tool permissions. Use only a scratch workspace and non-sensitive tasks.

Test routing and the complete loopback relay using mock ACP subprocesses, without model calls:

```sh
node --test examples/team-relay/relay.test.mjs
```
