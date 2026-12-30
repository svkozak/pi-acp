import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function isObject(x: unknown): x is Record<string, unknown> {
  return Boolean(x) && typeof x === 'object' && !Array.isArray(x)
}

function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a }
  for (const [k, v] of Object.entries(b)) {
    const av = out[k]
    if (isObject(av) && isObject(v)) out[k] = deepMerge(av, v)
    else out[k] = v
  }
  return out
}

function readJsonFile(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {}
    const raw = readFileSync(path, 'utf-8')
    const data = JSON.parse(raw)
    return isObject(data) ? data : {}
  } catch {
    return {}
  }
}

function getMergedSettings(cwd: string): Record<string, unknown> {
  const globalSettingsPath = join(getAgentDir(), 'settings.json')
  const projectSettingsPath = resolve(cwd, '.pi', 'settings.json')

  const global = readJsonFile(globalSettingsPath)
  const project = readJsonFile(projectSettingsPath)
  return deepMerge(global, project)
}

/**
 * Expand a leading `~` the way pi does. Clients such as Zed pass env values without shell expansion,
 * so `PI_CODING_AGENT_DIR=~/.pi-work` reaches us verbatim.
 */
export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    return join(homedir(), path.slice(2))
  }
  return path
}

export function getAgentDir(): string {
  const dir = process.env.PI_CODING_AGENT_DIR
  return dir ? resolve(expandHome(dir)) : join(homedir(), '.pi', 'agent')
}

/**
 * Mirror pi settings semantics (global + project merge, project overrides global).
 * Only returns the bits we currently need.
 */
export function getEnableSkillCommands(cwd: string): boolean {
  const merged = getMergedSettings(cwd)

  const direct = merged.enableSkillCommands
  if (typeof direct === 'boolean') return direct

  // Back-compat: some versions used skills.enableSkillCommands
  const nested = isObject(merged.skills) ? merged.skills.enableSkillCommands : undefined
  if (typeof nested === 'boolean') return nested

  return true
}

/**
 * Mirror pi's enabledModels setting (global + project merge). Patterns use the same
 * format as `--models`: `provider/id`, globs (`anthropic/*`, `*sonnet*`), matched
 * case-insensitively against both `provider/id` and the bare model id.
 *
 * Returns null when no scope is configured (all models enabled).
 */
export function getEnabledModels(cwd: string): string[] | null {
  const merged = getMergedSettings(cwd)
  const direct = merged.enabledModels
  if (!Array.isArray(direct)) return null
  const patterns = direct.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  return patterns.length ? patterns : null
}

/**
 * Match a model against pi's enabledModels patterns. A pattern matches when it
 * equals `provider/id` or the bare id (case-insensitive), or — when it contains
 * glob characters (`*`, `?`) — when the glob matches either form. An optional
 * `:thinking` suffix is stripped before matching, as pi does.
 *
 * This intentionally implements the exact/glob subset of pi's resolver; fuzzy
 * one-shot resolution is a CLI convenience, not a list filter.
 */
export function matchesEnabledModels(patterns: string[], provider: string, id: string): boolean {
  const full = `${provider}/${id}`.toLowerCase()
  const bare = id.toLowerCase()
  for (const raw of patterns) {
    // Strip optional thinking suffix (provider/*:high, model:off, ...). Only
    // treat ':' as a suffix marker when what follows is a plausible level.
    const pattern = raw.replace(/:(off|minimal|low|medium|high|xhigh|max)$/i, '').toLowerCase()
    if (!pattern) continue
    if (pattern.includes('*') || pattern.includes('?')) {
      if (globMatch(pattern, full) || globMatch(pattern, bare)) return true
    } else if (pattern === full || pattern === bare) {
      return true
    }
  }
  return false
}

/** Translate a simple `*`/`?` glob into a RegExp (case-insensitive match). */
function globMatch(glob: string, value: string): boolean {
  const re = new RegExp(
    '^' +
      glob
        .split('')
        .map(ch => {
          if (ch === '*') return '.*'
          if (ch === '?') return '.'
          return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
        })
        .join('') +
      '$',
    'i'
  )
  return re.test(value)
}

/**
 * Mirror pi's quietStartup setting: if true, pi suppresses the verbose startup prelude.
 * We use it to decide whether to synthesize + emit our own "startup info" message.
 */
export function getQuietStartup(cwd: string): boolean {
  const merged = getMergedSettings(cwd)

  const direct = merged.quietStartup
  if (typeof direct === 'boolean') return direct

  // Back-compat: some versions used quietStart
  const legacy = (merged as any).quietStart
  if (typeof legacy === 'boolean') return legacy

  return false
}
