import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

import {
  MAX_CONTEXT_FILE_BYTES,
  collectAdditionalRootContext,
  deleteRootsPromptFile,
  normalizeAdditionalDirectories,
  writeRootsPromptFile
} from '../../src/acp/workspace-roots.js'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

test('normalizeAdditionalDirectories rejects relative, empty, and NUL paths with -32602', () => {
  const cwd = resolvePath(tmpdir(), 'primary-root')

  for (const bad of ['relative/path', '../parent', '', 'a\0b']) {
    assert.throws(
      () => normalizeAdditionalDirectories(cwd, [bad]),
      (err: any) => err?.code === -32602,
      `expected -32602 for additionalDirectories entry ${JSON.stringify(bad)}`
    )
  }

  assert.throws(
    () => normalizeAdditionalDirectories('relative/cwd', []),
    (err: any) => err?.code === -32602
  )
  assert.throws(
    () => normalizeAdditionalDirectories('a\0b', []),
    (err: any) => err?.code === -32602
  )
})

test('normalizeAdditionalDirectories deduplicates only exact lexical duplicates and preserves symlink aliases', () => {
  const work = mkdtempSync(join(tmpdir(), 'pi-acp-roots-unit-'))
  const realRoot = join(work, 'real')
  const aliasRoot = join(work, 'alias')
  const otherRoot = join(work, 'other')
  mkdirSync(realRoot, { recursive: true })
  mkdirSync(otherRoot, { recursive: true })
  symlinkSync(realRoot, aliasRoot, DIR_LINK_TYPE)

  const normalized = normalizeAdditionalDirectories(realRoot, [
    realRoot,
    aliasRoot,
    join(otherRoot, '.'),
    otherRoot,
    aliasRoot
  ])

  assert.deepEqual(normalized, [resolvePath(aliasRoot), resolvePath(otherRoot)])
})

test('collectAdditionalRootContext deduplicates symlinked global/ancestor instructions, caps at 64 KiB, handles missing roots', () => {
  const work = mkdtempSync(join(tmpdir(), 'pi-acp-ctx-unit-'))
  const agentDir = join(work, 'agent-dir')
  const primary = join(work, 'parent', 'primary')
  const duplicateBaseA = join(work, 'a', 'app')
  const duplicateBaseB = join(work, 'b', 'app')
  const unicodeRoot = join(work, 'café 日本語')
  const nestedRoot = join(primary, 'nested-pkg')
  const aliasOfPrimary = join(work, 'alias-primary')
  const symlinkedSharedRoot = join(work, 'shared-config')
  const missingRoot = join(work, 'does-not-exist')

  for (const d of [agentDir, primary, duplicateBaseA, duplicateBaseB, unicodeRoot, nestedRoot, symlinkedSharedRoot]) {
    mkdirSync(d, { recursive: true })
  }

  // Ancestor instruction file for cwd
  writeFileSync(join(work, 'parent', 'AGENTS.md'), 'PARENT_INSTRUCTIONS\n')
  // Primary instruction file + symlink alias to primary
  writeFileSync(join(primary, 'AGENTS.md'), 'PRIMARY_INSTRUCTIONS\n')
  symlinkSync(primary, aliasOfPrimary, DIR_LINK_TYPE)

  // Global ~/.pi/agent/AGENTS.md symlink (or junctioned agentDir on Windows without file-symlink privilege)
  writeFileSync(join(symlinkedSharedRoot, 'AGENTS.md'), 'SHARED_GLOBAL_INSTRUCTIONS\n')
  let effectiveAgentDir = agentDir
  try {
    symlinkSync(join(symlinkedSharedRoot, 'AGENTS.md'), join(agentDir, 'AGENTS.md'), 'file')
  } catch (err: any) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EINVAL')) {
      const junctionAgentDir = join(work, 'agent-dir-junction')
      symlinkSync(symlinkedSharedRoot, junctionAgentDir, 'junction')
      effectiveAgentDir = junctionAgentDir
    } else {
      throw err
    }
  }

  // Distinct instruction files in duplicate basenames, unicode, nested, and oversized file
  writeFileSync(join(duplicateBaseA, 'AGENTS.md'), 'APP_A_RULES\n')
  writeFileSync(join(duplicateBaseB, 'CLAUDE.md'), 'APP_B_RULES\n')
  writeFileSync(join(unicodeRoot, 'AGENTS.override.md'), 'UNICODE_OVERRIDE_RULES\n')
  writeFileSync(join(unicodeRoot, 'AGENTS.md'), 'UNICODE_LOWER_PRIORITY\n')
  writeFileSync(join(nestedRoot, 'AGENTS.md'), 'X'.repeat(MAX_CONTEXT_FILE_BYTES + 1024))

  const roots = [
    aliasOfPrimary,
    symlinkedSharedRoot,
    duplicateBaseA,
    duplicateBaseB,
    unicodeRoot,
    nestedRoot,
    missingRoot
  ]
  const ctx = collectAdditionalRootContext(primary, roots, effectiveAgentDir)

  // All roots appear in the addendum, including symlink alias and missing root marker
  assert.ok(ctx.promptAddendum.includes(`- ${aliasOfPrimary}`))
  assert.ok(ctx.promptAddendum.includes(`- ${missingRoot} (not found at session start)`))
  assert.ok(ctx.promptAddendum.includes(`- ${duplicateBaseA}`))
  assert.ok(ctx.promptAddendum.includes(`- ${duplicateBaseB}`))
  assert.ok(ctx.promptAddendum.includes(`- ${unicodeRoot}`))
  assert.ok(
    ctx.promptAddendum.includes(
      "Instructions under 'Project instructions for <root>' apply only to files inside that root; Pi's own cwd instructions apply to cwd."
    )
  )

  // Symlink alias of primary and symlinked global AGENTS.md must NOT be double-injected
  assert.equal(ctx.promptAddendum.includes('PRIMARY_INSTRUCTIONS'), false)
  assert.equal(ctx.promptAddendum.includes('SHARED_GLOBAL_INSTRUCTIONS'), false)

  // Distinct roots are included with priority order and 64 KiB cap
  assert.ok(ctx.promptAddendum.includes('APP_A_RULES'))
  assert.ok(ctx.promptAddendum.includes('APP_B_RULES'))
  assert.ok(ctx.promptAddendum.includes('UNICODE_OVERRIDE_RULES'))
  assert.equal(ctx.promptAddendum.includes('UNICODE_LOWER_PRIORITY'), false)
  assert.ok(ctx.promptAddendum.includes('[Truncated at 65536 bytes (64 KiB)'))
})

test('writeRootsPromptFile writes mode 0600 inside mode 0700 dir and deleteRootsPromptFile cleans up', () => {
  const filePath = writeRootsPromptFile('sess-test-mode', '## Workspace Roots\n- /tmp/a\n')
  assert.equal(readFileSync(filePath, 'utf8'), '## Workspace Roots\n- /tmp/a\n')

  if (process.platform !== 'win32') {
    const fileMode = statSync(filePath).mode & 0o777
    assert.equal(fileMode, 0o600)
  }

  deleteRootsPromptFile(filePath)
  assert.throws(() => statSync(filePath))
})
