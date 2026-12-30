import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpSession } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function createSession(cwd: string) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  new PiAcpSession({
    sessionId: 's1',
    cwd,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn)
  })

  return { conn, proc }
}

function completedToolUpdate(conn: FakeAgentSideConnection, toolCallId = 't1') {
  return conn.updates.find(
    u =>
      (u.update as any).toolCallId === toolCallId &&
      u.update.sessionUpdate === 'tool_call_update' &&
      (u.update as any).status === 'completed'
  )
}

test('PiAcpSession: emits ACP diff content for edit tool from actual before/after file contents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-'))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'a.txt')
  writeFileSync(filePath, 'before\n', 'utf8')

  const { conn, proc } = createSession(dir)

  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'edit', args: { path: 'a.txt' } })
  writeFileSync(filePath, 'after\n', 'utf8')
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'ok' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = completedToolUpdate(conn)
  assert.ok(end, 'expected completed tool_call_update')

  const content = (end.update as any).content as any[]
  assert.ok(Array.isArray(content), 'expected content array')
  const diff = content.find(c => c.type === 'diff')
  assert.ok(diff, 'expected diff content item')
  assert.equal(diff.path, 'a.txt')
  assert.equal(diff.oldText, 'before\n')
  assert.equal(diff.newText, 'after\n')
  assert.equal((end.update as any).rawOutput, undefined, 'expected raw output to be suppressed when diff is emitted')
})

test('PiAcpSession: does not turn requested edit args into finalized ACP diffs at tool start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-'))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'a.txt')
  writeFileSync(filePath, 'before\n', 'utf8')

  const { conn, proc } = createSession(dir)

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: { path: 'a.txt', edits: [{ oldText: 'before', newText: 'after' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const start = conn.updates.find(u => (u.update as any).toolCallId === 't1' && u.update.sessionUpdate === 'tool_call')
  assert.ok(start, 'expected tool_call for edit start')
  assert.equal((start.update as any).content, undefined, 'expected no start-time diff from requested edit args')

  writeFileSync(filePath, 'after\n', 'utf8')
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'ok' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = completedToolUpdate(conn)
  assert.ok(end, 'expected completed tool_call_update')
  const diff = (end.update as any).content?.find((c: any) => c.type === 'diff')
  assert.ok(diff, 'expected diff content item')
  assert.equal(diff.oldText, 'before\n')
  assert.equal(diff.newText, 'after\n')
})

test('PiAcpSession: edit diff uses realized fuzzy-match file contents instead of requested args', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-'))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'fuzzy.txt')
  writeFileSync(filePath, 'FULLWIDTH: ＡＢＣ１２３\n', 'utf8')

  const { conn, proc } = createSession(dir)

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'edit',
    args: {
      path: 'fuzzy.txt',
      edits: [{ oldText: 'FULLWIDTH: ABC123', newText: 'FULLWIDTH: ascii replacement' }]
    }
  })

  writeFileSync(filePath, 'FULLWIDTH: ascii replacement\n', 'utf8')
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in fuzzy.txt.' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = completedToolUpdate(conn)
  assert.ok(end, 'expected completed tool_call_update')
  const diff = (end.update as any).content?.find((c: any) => c.type === 'diff')
  assert.ok(diff, 'expected diff content item')
  assert.equal(diff.oldText, 'FULLWIDTH: ＡＢＣ１２３\n')
  assert.equal(diff.newText, 'FULLWIDTH: ascii replacement\n')
})

test('PiAcpSession: emits write diff content from actual before/after file contents on completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-'))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'a.txt')
  writeFileSync(filePath, 'before\n', 'utf8')

  const { conn, proc } = createSession(dir)

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'write',
    args: { path: 'a.txt', content: 'after\n' }
  })

  await new Promise(r => setTimeout(r, 0))

  const start = conn.updates.find(u => (u.update as any).toolCallId === 't1' && u.update.sessionUpdate === 'tool_call')
  assert.ok(start, 'expected tool_call for write start')
  assert.equal((start.update as any).content, undefined, 'expected no start-time diff for write')

  writeFileSync(filePath, 'after\n', 'utf8')
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'Successfully wrote 6 bytes to a.txt' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = completedToolUpdate(conn)
  assert.ok(end, 'expected completed tool_call_update')
  const diff = (end.update as any).content?.find((c: any) => c.type === 'diff')
  assert.ok(diff, 'expected diff content item')
  assert.equal(diff.path, 'a.txt')
  assert.equal(diff.oldText, 'before\n')
  assert.equal(diff.newText, 'after\n')
  assert.equal((end.update as any).rawOutput, undefined, 'expected raw output to be suppressed when diff is emitted')
})

test('PiAcpSession: emits write diff content for new files on completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-'))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'new.txt')

  const { conn, proc } = createSession(dir)

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'write',
    args: { path: 'new.txt', content: 'created\n' }
  })

  writeFileSync(filePath, 'created\n', 'utf8')
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    isError: false,
    result: { content: [{ type: 'text', text: 'Successfully wrote 8 bytes to new.txt' }] }
  })

  await new Promise(r => setTimeout(r, 0))

  const end = completedToolUpdate(conn)
  assert.ok(end, 'expected completed tool_call_update')
  const diff = (end.update as any).content?.find((c: any) => c.type === 'diff')
  assert.ok(diff, 'expected diff content item')
  assert.equal(diff.path, 'new.txt')
  assert.equal(diff.oldText, null)
  assert.equal(diff.newText, 'created\n')
})

test(
  'PiAcpSession: skips diff snapshot on FIFO and symlink-to-FIFO without blocking the event loop',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-fifo-'))
    const fifoPath = join(dir, 'pipe.fifo')
    execFileSync('mkfifo', [fifoPath])
    const linkPath = join(dir, 'link.txt')
    symlinkSync(fifoPath, linkPath)

    const { conn, proc } = createSession(dir)

    for (const [idx, target] of ['pipe.fifo', 'link.txt'].entries()) {
      const toolCallId = `fifo-${idx}`
      proc.emit({
        type: 'tool_execution_start',
        toolCallId,
        toolName: 'write',
        args: { path: target, content: 'ignored' }
      })
      proc.emit({
        type: 'tool_execution_end',
        toolCallId,
        isError: false,
        result: { content: [{ type: 'text', text: 'fallback text' }] }
      })
    }

    await new Promise(r => setTimeout(r, 0))

    for (const idx of [0, 1]) {
      const end = completedToolUpdate(conn, `fifo-${idx}`)
      assert.ok(end, `expected completed update for fifo-${idx}`)
      const content = (end.update as any).content as any[] | undefined
      assert.equal(
        content?.some(c => c.type === 'diff'),
        false,
        'expected no structured diff for non-regular file'
      )
      assert.equal(content?.[0]?.type, 'content')
      assert.equal(content?.[0]?.content?.text, 'fallback text')
    }
  }
)

test('PiAcpSession: sends text instead of a diff that would exceed the client message limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-diff-large-'))
  const { conn, proc } = createSession(dir)

  // Same file size, but each quote takes two bytes once encoded.
  for (const [toolCallId, char] of [
    ['fits', 'a'],
    ['too-large', '"']
  ]) {
    const file = join(dir, toolCallId)
    const text = char.repeat(8 * 1024 * 1024)
    writeFileSync(file, text)
    proc.emit({ type: 'tool_execution_start', toolCallId, toolName: 'write', args: { path: toolCallId } })
    writeFileSync(file, text + '\n')
    proc.emit({
      type: 'tool_execution_end',
      toolCallId,
      isError: false,
      result: { content: [{ type: 'text', text: 'wrote file' }] }
    })
  }
  await new Promise(r => setTimeout(r, 0))

  const contentType = (id: string) => (completedToolUpdate(conn, id)?.update as any)?.content?.[0]?.type
  assert.equal(contentType('fits'), 'diff')
  assert.equal(contentType('too-large'), 'content')
})
