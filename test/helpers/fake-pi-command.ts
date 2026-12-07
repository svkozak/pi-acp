import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Write `source` (CommonJS) as a runnable fake `pi` in `dir` and return its command path:
 * a `pi.cmd` launcher on Windows, where scripts can't run through a shebang, and an
 * executable `pi` script elsewhere.
 */
export function writeFakePiCommand(dir: string, source: string): string {
  const script = join(dir, 'fake-pi.cjs')
  writeFileSync(script, source)

  if (process.platform === 'win32') {
    const launcher = join(dir, 'pi.cmd')
    writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return launcher
  }

  const launcher = join(dir, 'pi')
  writeFileSync(launcher, `#!${process.execPath}\nrequire(${JSON.stringify(script)})\n`)
  chmodSync(launcher, 0o755)
  return launcher
}
