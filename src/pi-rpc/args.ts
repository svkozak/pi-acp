/** Splits a command line on whitespace, keeping text in single or double quotes together. */
export function splitArgs(line: string): string[] {
  if (/["']/.test(line.replace(/"[^"]*"|'[^']*'/g, ''))) throw new Error('an unclosed quote')
  const args = line.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []
  return args.map(arg => arg.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single))
}
