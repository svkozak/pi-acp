import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function writeSession(dir: string, id: string, minute: number, cwd = '/tmp/project'): string {
  const file = join(dir, `${id}.jsonl`)
  const ts = `2026-02-11T00:${String(minute).padStart(2, '0')}:00.000Z`
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: ts, cwd }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: ts, message: { role: 'user', content: `Prompt ${id}` } })
    ].join('\n') + '\n'
  )
  return file
}

test('listSessions re-reads only session files that changed since the previous call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions', '--tmp-project--')
  mkdirSync(dir, { recursive: true })
  const files = ['a', 'b', 'c'].map((id, i) => writeSession(dir, id, i))

  const opened: string[] = []
  const originalOpenSync = fs.openSync
  ;(fs as any).openSync = (path: fs.PathLike, ...rest: any[]) => {
    if (String(path).startsWith(root)) opened.push(String(path))
    return (originalOpenSync as any)(path, ...rest)
  }
  syncBuiltinESMExports()

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root

  try {
    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    const list = () => agent.listSessions({ cwd: '/tmp/project', cursor: null, _meta: null } as any)

    const first = await list()
    assert.deepEqual(
      first.sessions.map(s => s.title),
      ['Prompt c', 'Prompt b', 'Prompt a']
    )
    assert.deepEqual(opened.sort(), [...files].sort())

    opened.length = 0
    await list()
    assert.deepEqual(opened, [])

    appendFileSync(
      files[0],
      JSON.stringify({ type: 'session_info', id: 'si', timestamp: '2026-02-11T00:00:30.000Z', name: 'Renamed' }) + '\n'
    )
    const third = await list()
    assert.deepEqual(opened, [files[0]])
    assert.equal(third.sessions.find(s => s.sessionId === 'a')?.title, 'Renamed')
  } finally {
    ;(fs as any).openSync = originalOpenSync
    syncBuiltinESMExports()
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})

test('list cursors keep working after refreshes, deletions and a restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions')
  mkdirSync(dir)
  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  const walk = t.mock.method(fs, 'readdirSync')
  syncBuiltinESMExports()
  t.after(() => {
    walk.mock.restore()
    syncBuiltinESMExports()
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  })

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const cwd = '/tmp/project'
  for (let i = 0; i < 51; i++) writeSession(dir, String(i), i)
  const first = await agent.listSessions({ cwd })
  assert.ok(first.nextCursor)
  writeSession(dir, 'new', 51)
  const fresh = await agent.listSessions({ cwd })
  assert.equal(fresh.sessions[0]?.sessionId, 'new')
  assert.ok(fresh.nextCursor)

  walk.mock.resetCalls()
  const next = async (cursor: string, from = agent) =>
    (await from.listSessions({ cwd, cursor })).sessions.map(s => s.sessionId)
  assert.deepEqual(await next(fresh.nextCursor), ['1', '0'])
  assert.deepEqual(await next(first.nextCursor), ['0'])
  assert.equal(walk.mock.callCount(), 0, 'later pages reuse the list')

  await agent.listSessions({ cwd: '/other' })
  assert.deepEqual(await next(first.nextCursor), ['0'])
  const restarted = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  assert.deepEqual(await next(fresh.nextCursor, restarted), ['1', '0'])

  // '2' is the session the cursor points at.
  await agent.deleteSession({ sessionId: '2' })
  await agent.deleteSession({ sessionId: '0' })
  assert.deepEqual(await next(fresh.nextCursor), ['1'])

  const invalid = { code: -32602 }
  await assert.rejects(agent.listSessions({ cwd: '/other', cursor: first.nextCursor }), invalid)
  for (const cursor of ['', 'invalid', '50', ...['null', '{}'].map(s => Buffer.from(s).toString('base64url'))]) {
    await assert.rejects(next(cursor), invalid)
  }
})

test('a session that becomes active while paging is neither skipped nor repeated', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions')
  mkdirSync(dir)
  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  t.after(() => {
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 53; i++) writeSession(dir, String(i), i)

  const cwd = '/tmp/project'
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const first = await agent.listSessions({ cwd })
  assert.ok(first.nextCursor)

  writeSession(dir, '0', 59)
  await agent.deleteSession({ sessionId: '1' })
  await agent.listSessions({ cwd: '/other' })
  const refreshed = await agent.listSessions({ cwd })
  assert.equal(refreshed.sessions[0]?.sessionId, '0')

  const second = await agent.listSessions({ cwd, cursor: first.nextCursor })
  assert.deepEqual(
    second.sessions.map(s => s.sessionId),
    ['2', '0']
  )
  assert.equal(second.nextCursor, null)
})

test('sessions updated at the same moment are each listed once across pages', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions')
  mkdirSync(dir)
  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  t.after(() => {
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 120; i++) writeSession(dir, String(i), 0)

  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const ids: string[] = []
  let cursor: string | null | undefined
  do {
    const page = await agent.listSessions({ cwd: '/tmp/project', cursor })
    ids.push(...page.sessions.map(s => s.sessionId))
    cursor = page.nextCursor
  } while (cursor)
  assert.equal(ids.length, 120)
  assert.equal(new Set(ids).size, 120)
})

test('listSessions retries a session file whose read failed instead of caching the failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions', '--tmp-project--')
  mkdirSync(dir, { recursive: true })
  const [failing] = ['a', 'b'].map((id, i) => writeSession(dir, id, i))

  let failuresLeft = 1
  const originalOpenSync = fs.openSync
  ;(fs as any).openSync = (path: fs.PathLike, ...rest: any[]) => {
    if (String(path) === failing && failuresLeft > 0) {
      failuresLeft--
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    return (originalOpenSync as any)(path, ...rest)
  }
  syncBuiltinESMExports()

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root

  try {
    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    const list = async () =>
      (await agent.listSessions({ cwd: '/tmp/project', cursor: null, _meta: null } as any)).sessions.map(
        s => s.sessionId
      )

    assert.deepEqual(await list(), ['b'])
    assert.deepEqual(await list(), ['b', 'a'])
  } finally {
    ;(fs as any).openSync = originalOpenSync
    syncBuiltinESMExports()
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})

test('listSessions keeps listing a session whose title could not be read, and retries it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions', '--tmp-project--')
  mkdirSync(dir, { recursive: true })
  const file = writeSession(dir, 'a', 0)

  // The initial lookup reads a header and a tail. A cached header only needs the tail.
  let readsUntilFailure = Infinity
  const originalReadSync = fs.readSync
  fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
    if (--readsUntilFailure === 0) {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    return originalReadSync(...args)
  }) as typeof fs.readSync
  syncBuiltinESMExports()

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root

  try {
    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    const list = async () =>
      (await agent.listSessions({ cwd: '/tmp/project', cursor: null, _meta: null } as any)).sessions.map(s => [
        s.sessionId,
        s.title
      ])

    readsUntilFailure = 2
    assert.deepEqual(await list(), [['a', null]])
    assert.deepEqual(await list(), [['a', 'Prompt a']])

    appendFileSync(
      file,
      JSON.stringify({ type: 'session_info', id: 'si', timestamp: '2026-02-11T00:00:30.000Z', name: 'Renamed' }) + '\n'
    )
    readsUntilFailure = 2
    assert.deepEqual(await list(), [['a', 'Prompt a']])
    assert.deepEqual(await list(), [['a', 'Renamed']])

    // An intervening list for a different project refreshes only the header.
    appendFileSync(file, JSON.stringify({ type: 'session_info', name: 'New name' }) + '\n')
    assert.deepEqual((await agent.listSessions({ cwd: '/other' })).sessions, [])
    readsUntilFailure = 1
    assert.deepEqual(await list(), [['a', 'Renamed']])
    assert.deepEqual(await list(), [['a', 'New name']])
  } finally {
    fs.readSync = originalReadSync
    syncBuiltinESMExports()
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})

test('scoped lists defer unrelated titles and reuse headers across scopes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'sessions', '--tmp-project--')
  mkdirSync(dir, { recursive: true })
  // Pi's path encoding maps both working directories to this directory.
  const a = writeSession(dir, 'a', 1)
  const b = writeSession(dir, 'b', 2, '/tmp-project')
  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  const open = t.mock.method(fs, 'openSync')
  syncBuiltinESMExports()
  try {
    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    const titles = async (cwd?: string) => (await agent.listSessions({ cwd })).sessions.map(s => s.title)
    const opens = (file: string) => open.mock.calls.filter(call => call.arguments[0] === file).length

    assert.deepEqual(await titles('/tmp/project'), ['Prompt a'])
    assert.equal(opens(b), 1)
    open.mock.resetCalls()
    assert.deepEqual(await titles('/tmp/project'), ['Prompt a'])
    assert.equal(opens(b), 0)
    assert.deepEqual(await titles('/tmp-project'), ['Prompt b'])
    assert.ok(opens(b) > 0)
    assert.equal(opens(a), 0)

    open.mock.resetCalls()
    assert.deepEqual(await titles(), ['Prompt b', 'Prompt a'])
    assert.deepEqual(await titles('/tmp/project'), ['Prompt a'])
    assert.equal(opens(a) + opens(b), 0)

    writeSession(dir, 'b', 3, '/tmp/project')
    appendFileSync(b, '\n')
    assert.deepEqual(await titles('/tmp/project'), ['Prompt b', 'Prompt a'])
    assert.deepEqual(await titles('/tmp-project'), [])
  } finally {
    open.mock.restore()
    syncBuiltinESMExports()
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})

test('project pagination includes long headers in a shared custom store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const dir = join(root, 'shared')
  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  try {
    mkdirSync(dir)
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ sessionDir: 'shared' }))
    for (let i = 0; i < 50; i++) writeSession(dir, String(i), i)
    writeSession(dir, 'other', 59, '/other')
    const header = { type: 'session', version: 3, id: 'long', extra: '文'.repeat(2000), cwd: '/tmp/project' }
    const message = {
      type: 'message',
      timestamp: '2026-02-11T00:50:00.000Z',
      message: { role: 'user', content: 'Long' }
    }
    writeFileSync(join(dir, 'long.jsonl'), JSON.stringify(header) + '\n' + JSON.stringify(message) + '\n')

    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    const first = await agent.listSessions({ cwd: '/tmp/project' })
    assert.equal(first.sessions.length, 50)
    assert.equal(first.sessions[0]?.title, 'Long')
    assert.ok(first.nextCursor)
    const second = await agent.listSessions({ cwd: '/tmp/project', cursor: first.nextCursor })
    assert.deepEqual(
      second.sessions.map(s => s.sessionId),
      ['0']
    )
    assert.equal(second.nextCursor, null)
    const global = await agent.listSessions({})
    assert.equal(global.sessions[0]?.sessionId, 'other')
    assert.ok(global.nextCursor)
    agent['lastSessionCwd'] = '/other'
    const continuation = await agent.listSessions({ cursor: global.nextCursor })
    assert.deepEqual(
      continuation.sessions.map(s => s.sessionId),
      ['1', '0']
    )
    assert.deepEqual(
      (await agent.listSessions({})).sessions.map(s => s.sessionId),
      ['other']
    )
  } finally {
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})
