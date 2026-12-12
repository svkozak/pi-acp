import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

import { PiAcpAgent } from '../../src/acp/agent.js'
import { getPiAcpRootsDir } from '../../src/acp/paths.js'
import { getRootsPromptFilePath } from '../../src/acp/workspace-roots.js'
import { writeFakePiCommand } from '../helpers/fake-pi-command.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function createMockPi(workDir: string, spawnsLogPath: string, sessionFilePath: string, sessionId: string): string {
  const source = `
const fs = require('node:fs');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.9.0\\n');
  process.exit(0);
}

const spawnsLog = ${JSON.stringify(spawnsLogPath)};
const sessionFile = ${JSON.stringify(sessionFilePath)};
const sessionId = ${JSON.stringify(sessionId)};

const entry = {
  pid: process.pid,
  cwd: process.cwd(),
  args
};
fs.appendFileSync(spawnsLog, JSON.stringify(entry) + '\\n');

// Ensure session JSONL exists so listPiSessions and crash-recovery find it.
if (!fs.existsSync(sessionFile)) {
  fs.mkdirSync(require('node:path').dirname(sessionFile), { recursive: true });
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-12-11T00:00:00.000Z',
      cwd: process.cwd()
    }) + '\\n'
  );
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  const reply = (data) => {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: msg.type, success: true, data }) + '\\n');
  };

  if (msg.type === 'get_state') {
    reply({
      sessionId,
      sessionFile,
      model: { provider: 'mock', id: 'mock-model', name: 'Mock Model' },
      thinkingLevel: 'medium'
    });
  } else if (msg.type === 'get_available_models') {
    reply({ models: [{ provider: 'mock', id: 'mock-model', name: 'Mock Model' }] });
  } else if (msg.type === 'get_available_thinking_levels') {
    reply({ levels: ['medium'] });
  } else if (msg.type === 'get_commands') {
    reply({ commands: [] });
  } else if (msg.type === 'get_messages') {
    reply({ messages: [] });
  } else if (msg.type === 'get_session_stats') {
    reply({ contextUsage: { tokens: 100, contextWindow: 10000 } });
  } else if (msg.type === 'prompt') {
    reply({});
    if (String(msg.message).includes('__CRASH_NOW__')) {
      process.exit(1);
    }
    if (String(msg.message).includes('__HANG__')) {
      process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OK:' + msg.message } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  } else if (msg.type === 'abort') {
    reply({});
    process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  } else {
    reply({});
  }
});
`
  return writeFakePiCommand(workDir, source)
}

function readSpawns(logPath: string): Array<{ pid: number; cwd: string; args: string[] }> {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { pid: number; cwd: string; args: string[] })
}

test(
  'PiAcpAgent multi-root: capability, B1 no --skill, B2 alias preservation & -32602, B3 load/crash, B4 roots file lifecycle, single-root invariance',
  { timeout: 10_000 },
  async t => {
    const work = mkdtempSync(join(tmpdir(), 'pi-acp-multiroot-comp-'))
    const agentDir = join(work, 'pi-agent-dir')
    const primary = join(work, 'real')
    const alias = join(work, 'alias')
    const extra = join(work, 'extra')
    const spawnsLog = join(work, 'spawns.jsonl')
    const sessionId = 'sess-multiroot-1'
    const sessionFile = join(agentDir, 'sessions', '--real--', '0001_sess.jsonl')

    mkdirSync(agentDir, { recursive: true })
    mkdirSync(primary, { recursive: true })
    mkdirSync(join(extra, '.pi', 'skills', 'x'), { recursive: true })
    mkdirSync(join(extra, '.agents', 'skills', 'y'), { recursive: true })
    symlinkSync(primary, alias, process.platform === 'win32' ? 'junction' : 'dir')

    writeFileSync(join(primary, 'AGENTS.md'), 'PRIMARY_DOC_ONCE\n')
    writeFileSync(join(extra, 'AGENTS.md'), 'EXTRA_ROOT_DOC\n')
    writeFileSync(join(extra, '.pi', 'skills', 'x', 'SKILL.md'), '# Skill X\n')
    writeFileSync(join(extra, '.agents', 'skills', 'y', 'SKILL.md'), '# Skill Y\n')

    const fakePi = createMockPi(work, spawnsLog, sessionFile, sessionId)

    const prevPiCmd = process.env.PI_ACP_PI_COMMAND
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR
    const prevSkipVer = process.env.PI_SKIP_VERSION_CHECK
    process.env.PI_ACP_PI_COMMAND = fakePi
    process.env.PI_CODING_AGENT_DIR = agentDir
    process.env.PI_SKIP_VERSION_CHECK = '1'

    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    let secondAgent: PiAcpAgent | null = null

    t.after(async () => {
      agent.dispose()
      secondAgent?.dispose()
      if (prevPiCmd === undefined) delete process.env.PI_ACP_PI_COMMAND
      else process.env.PI_ACP_PI_COMMAND = prevPiCmd
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir
      if (prevSkipVer === undefined) delete process.env.PI_SKIP_VERSION_CHECK
      else process.env.PI_SKIP_VERSION_CHECK = prevSkipVer
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })
    // 1. Initialize advertises sessionCapabilities.additionalDirectories: {}
    const init = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any)
    assert.deepEqual(init.agentCapabilities?.sessionCapabilities?.additionalDirectories, {})

    // 2. B2: Invalid additionalDirectories throws -32602 without spawning pi
    for (const bad of ['relative/dir', '', 'bad\0path']) {
      await assert.rejects(
        () => agent.newSession({ cwd: primary, additionalDirectories: [bad], mcpServers: [] } as any),
        (err: any) => err?.code === -32602
      )
    }
    assert.equal(readSpawns(spawnsLog).length, 0, 'invalid params must not spawn pi')

    // 3. Single-root session writes NO roots file and passes exact baseline args
    const singleSessionFile = join(agentDir, 'sessions', '--real--', '0000_single.jsonl')
    mkdirSync(join(work, 'single-bin'), { recursive: true })
    process.env.PI_ACP_PI_COMMAND = createMockPi(
      join(work, 'single-bin'),
      spawnsLog,
      singleSessionFile,
      'sess-single-1'
    )

    const single = await agent.newSession({ cwd: primary, mcpServers: [] } as any)
    const singleSpawn = readSpawns(spawnsLog)[0]
    assert.deepEqual(singleSpawn.args, ['--mode', 'rpc', '--no-themes'])
    assert.equal(existsSync(getPiAcpRootsDir()), false, 'single-root session must not write roots file')
    await agent.closeSession({ sessionId: single.sessionId } as any)

    // 4. Multi-root session/new with symlink alias + extra root containing skills (B1, B2, B4)
    process.env.PI_ACP_PI_COMMAND = fakePi
    const created = await agent.newSession({
      cwd: primary,
      additionalDirectories: [alias, extra],
      mcpServers: []
    } as any)
    assert.equal(created.sessionId, sessionId)

    const multiSpawn = readSpawns(spawnsLog)[1]
    assert.equal(multiSpawn.args.includes('--skill'), false, 'B1: must not forward --skill')
    assert.equal(multiSpawn.args.includes('-e'), false, 'B1: must not forward -e')
    assert.equal(multiSpawn.args.includes('--extension'), false, 'B1: must not forward --extension')
    assert.equal(multiSpawn.args.includes('--approve'), false, 'B1: must not forward --approve')

    const promptFlagIdx = multiSpawn.args.indexOf('--append-system-prompt')
    assert.ok(promptFlagIdx >= 0, 'expected --append-system-prompt')
    const initialPromptFile = multiSpawn.args[promptFlagIdx + 1]
    assert.ok(initialPromptFile.startsWith(getPiAcpRootsDir()), 'B4: prompt file must live under ~/.pi/pi-acp/roots/')
    assert.ok(existsSync(initialPromptFile))
    if (process.platform !== 'win32') {
      assert.equal(statSync(initialPromptFile).mode & 0o777, 0o600)
    }
    const promptText = readFileSync(initialPromptFile, 'utf8')
    assert.ok(promptText.includes(`- ${resolvePath(alias)}`))
    assert.ok(promptText.includes(`- ${resolvePath(extra)}`))
    assert.ok(promptText.includes('EXTRA_ROOT_DOC'))
    assert.equal(
      promptText.includes('PRIMARY_DOC_ONCE'),
      false,
      'B2: symlink alias instruction file must not double-load'
    )

    // 5. B2: session/list returns exact client alias path in order
    const listed = await agent.listSessions({ cwd: primary, cursor: null } as any)
    const info = listed.sessions.find(s => s.sessionId === sessionId)
    assert.ok(info)
    assert.deepEqual(info?.additionalDirectories, [resolvePath(alias), resolvePath(extra)])

    // 6. B3 + B4: Kill pi child mid-session and delete roots file -> next prompt restores child with same roots & rewrites file
    rmSync(initialPromptFile, { force: true })
    await assert.rejects(() => agent.prompt({ sessionId, prompt: [{ type: 'text', text: '__CRASH_NOW__' }] } as any))
    const recovered = await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello-after-crash' }] } as any)
    assert.equal(recovered.stopReason, 'end_turn')

    const crashRespawn = readSpawns(spawnsLog)[2]
    const respawnIdx = crashRespawn.args.indexOf('--append-system-prompt')
    assert.ok(respawnIdx >= 0, 'B3: crash recovery must retain additionalDirectories')
    const sessionRootsFile = getRootsPromptFilePath(sessionId)
    assert.equal(crashRespawn.args[respawnIdx + 1], sessionRootsFile)
    assert.ok(existsSync(sessionRootsFile), 'B4: restore must rewrite roots file')

    // 7. Cancel + follow-up prompt succeeds cleanly
    const hangPromise = agent.prompt({ sessionId, prompt: [{ type: 'text', text: '__HANG__' }] } as any)
    await new Promise(r => setTimeout(r, 30))
    await agent.cancel({ sessionId } as any)
    const hangRes = await hangPromise
    assert.equal(hangRes.stopReason, 'cancelled')

    const afterCancel = await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'after-cancel' }] } as any)
    assert.equal(afterCancel.stopReason, 'end_turn')

    // 8. B3: loadSession with updated roots replaces them; loadSession with omitted/[] clears roots
    await agent.loadSession({ sessionId, cwd: primary, additionalDirectories: [extra], mcpServers: [] } as any)
    const load1Spawn = readSpawns(spawnsLog)[3]
    assert.ok(load1Spawn.args.includes('--append-system-prompt'))
    assert.deepEqual(
      (await agent.listSessions({ cwd: primary, cursor: null } as any)).sessions.find(s => s.sessionId === sessionId)
        ?.additionalDirectories,
      [resolvePath(extra)]
    )

    await agent.loadSession({ sessionId, cwd: primary, mcpServers: [] } as any)
    const load2Spawn = readSpawns(spawnsLog)[4]
    assert.equal(
      load2Spawn.args.includes('--append-system-prompt'),
      false,
      'B3: omitted additionalDirectories must clear roots'
    )
    assert.deepEqual(load2Spawn.args, ['--mode', 'rpc', '--no-themes', '--session', sessionFile])
    assert.equal(existsSync(sessionRootsFile), false)
    assert.equal(
      (await agent.listSessions({ cwd: primary, cursor: null } as any)).sessions.find(s => s.sessionId === sessionId)
        ?.additionalDirectories,
      undefined
    )

    // 9. B4: load with roots again, then closeSession deletes roots file
    await agent.loadSession({ sessionId, cwd: primary, additionalDirectories: [extra], mcpServers: [] } as any)
    assert.ok(existsSync(sessionRootsFile))
    await agent.closeSession({ sessionId } as any)
    assert.equal(existsSync(sessionRootsFile), false, 'B4: closeSession must delete roots file')

    // 10. B4: load with roots again, then deleteSession deletes roots file
    await agent.loadSession({ sessionId, cwd: primary, additionalDirectories: [extra], mcpServers: [] } as any)
    assert.ok(existsSync(sessionRootsFile))
    await agent.deleteSession({ sessionId } as any)
    assert.equal(existsSync(sessionRootsFile), false, 'B4: deleteSession must delete roots file')

    // 11. Cross-restart orphan cleanup: pending UUID roots file from newSession is tracked in SessionStore and removed on deleteSession by a fresh agent
    const restartSessionFile = join(agentDir, 'sessions', '--real--', '0002_restart.jsonl')
    mkdirSync(join(work, 'restart-bin'), { recursive: true })
    process.env.PI_ACP_PI_COMMAND = createMockPi(
      join(work, 'restart-bin'),
      spawnsLog,
      restartSessionFile,
      'sess-restart-1'
    )
    const beforeCount = readSpawns(spawnsLog).length
    await agent.newSession({ cwd: primary, additionalDirectories: [extra], mcpServers: [] } as any)
    const restartSpawn = readSpawns(spawnsLog)[beforeCount]
    const restartPromptPath = restartSpawn.args[restartSpawn.args.indexOf('--append-system-prompt') + 1]
    assert.ok(existsSync(restartPromptPath))
    agent.dispose()

    secondAgent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    await secondAgent.deleteSession({ sessionId: 'sess-restart-1' } as any)
    assert.equal(existsSync(restartPromptPath), false, 'cross-restart deleteSession must remove pending roots file')
  }
)
