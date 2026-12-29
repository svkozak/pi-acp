const CONTEXT_LINES = 3

/**
 * The change to one file as Git patch text, with the absolute, unprefixed paths ACP v2 asks for.
 * All changed lines go in one hunk: it is a valid patch without needing a diff algorithm.
 */
export function gitPatch(path: string, oldText: string | null, newText: string): string {
  const before = toLines(oldText ?? '')
  const after = toLines(newText)

  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++
  }

  const name = quotePath(path)
  const header = [`diff --git ${name} ${name}`]
  if (oldText === null) header.push('new file mode 100644')
  if (start === before.length && start === after.length) return `${header.join('\n')}\n`

  const first = Math.max(0, start - CONTEXT_LINES)
  const lead = before.slice(first, start)
  const trail = before.slice(before.length - end, before.length - end + CONTEXT_LINES)
  const removed = before.slice(start, before.length - end)
  const added = after.slice(start, after.length - end)
  const range = (changed: number) => {
    const count = lead.length + changed + trail.length
    return `${count === 0 ? first : first + 1},${count}`
  }

  return [
    ...header,
    `--- ${oldText === null ? '/dev/null' : headerPath(name)}`,
    `+++ ${headerPath(name)}`,
    `@@ -${range(removed.length)} +${range(added.length)} @@`,
    ...lead.map(line => patchLine(' ', line)),
    ...removed.map(line => patchLine('-', line)),
    ...added.map(line => patchLine('+', line)),
    ...trail.map(line => patchLine(' ', line))
  ]
    .join('\n')
    .concat('\n')
}

/** Lines with their line break, so a missing one at the end of the file counts as a change. */
function toLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function patchLine(sign: string, line: string): string {
  return line.endsWith('\n') ? sign + line.slice(0, -1) : `${sign}${line}\n\\ No newline at end of file`
}

/** Git quotes a path that holds a quote, a backslash or a control character. */
function quotePath(path: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/["\\\x00-\x1f\x7f]/.test(path)) return path
  // eslint-disable-next-line no-control-regex
  const escaped = path.replace(/["\\]/g, '\\$&').replace(/[\x00-\x1f\x7f]/g, c => {
    return `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`
  })
  return `"${escaped}"`
}

/** Git ends a `---` or `+++` path that holds a space with a tab, so tools see where it stops. */
function headerPath(name: string): string {
  return name.includes(' ') && !name.startsWith('"') ? `${name}\t` : name
}
