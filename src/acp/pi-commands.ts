import type { AvailableCommand } from '@agentclientprotocol/sdk/unstable'

/** A command from pi's `get_commands`: an extension command, a prompt template, or a skill. */
export type PiCommand = {
  name: string
  description: string
  source: string
  /** File that defines the command (absent for built-in extensions). */
  path?: string
}

/** Parses a `get_commands` response, dropping malformed entries. */
export function parsePiCommands(data: unknown): PiCommand[] {
  const commands = (data as { commands?: unknown } | null)?.commands
  if (!Array.isArray(commands)) return []

  const out: PiCommand[] = []
  for (const c of commands as Array<Record<string, unknown> | null>) {
    const name = typeof c?.name === 'string' ? c.name.trim() : ''
    if (!name) continue
    const source = typeof c?.source === 'string' ? c.source : ''
    const sourceInfo = c?.sourceInfo as { path?: unknown } | undefined
    // Like pi's isSyntheticPath: `builtin:…` and `<…>` name a source, not a file.
    const path =
      typeof sourceInfo?.path === 'string' && !/^(builtin:|<)/.test(sourceInfo.path) ? sourceInfo.path : undefined
    out.push({
      name,
      description: typeof c?.description === 'string' ? c.description.trim() : '',
      source,
      ...(path ? { path } : {})
    })
  }
  return out
}

export function toAvailableCommands(commands: PiCommand[], opts: { enableSkillCommands: boolean }): AvailableCommand[] {
  return commands
    .filter(c => opts.enableSkillCommands || c.source !== 'skill')
    .map(c => ({
      name: c.name,
      description: c.description || `(${c.source || 'command'})`,
      // pi doesn't report which commands take arguments. Without an input, Zed sends the command
      // as soon as it is picked, leaving no chance to type any.
      input: { hint: 'optional arguments' }
    }))
}
