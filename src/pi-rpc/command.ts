import { statSync } from 'node:fs'
import { platform } from 'node:os'
import { isAbsolute, join } from 'node:path'

export function defaultPiCommand(): string {
  return platform() === 'win32' ? 'pi.cmd' : 'pi'
}

export function getPiCommand(override?: string): string {
  return override ?? defaultPiCommand()
}

export function shouldUseShellForPiCommand(cmd: string): boolean {
  if (platform() !== 'win32') return false

  const normalized = cmd.trim().toLowerCase()
  return normalized.endsWith('.cmd') || normalized.endsWith('.bat')
}

export function piNotFoundMessage(cmd: string): string {
  return `Could not start pi: executable not found (command: ${cmd}). Pi needs to be installed before it can run in ACP clients. Install it via \`npm install -g @earendil-works/pi-coding-agent\` or ensure \`pi\` is on your PATH. Then try again.`
}

/**
 * Resolve the pi command to the path that will be spawned, or null if it can't be found.
 *
 * Windows looks for a bare command name in the working directory before PATH, and pi runs with
 * the project as its working directory, so a `pi.cmd` committed to a project would run instead
 * of the installed pi. Bare names are therefore looked up on PATH only. Commands containing a
 * path separator, and every command on other platforms, are returned unchanged.
 */
export function resolvePiCommand(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (platform() !== 'win32' || /[\\/]/.test(cmd)) return cmd

  const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const hasExtension = extensions.some(ext => cmd.toLowerCase().endsWith(ext.toLowerCase()))
  const names = hasExtension ? [cmd] : extensions.map(ext => cmd + ext)

  for (const entry of (env.PATH ?? '').split(';')) {
    const dir = entry.replace(/^"(.*)"$/, '$1')
    // A relative entry would be resolved against the working directory.
    if (!isAbsolute(dir)) continue
    for (const name of names) {
      const candidate = join(dir, name)
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
      } catch {
        // e.g. ENOTDIR when a PATH entry is a file
      }
    }
  }
  return null
}
