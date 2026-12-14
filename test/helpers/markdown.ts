// Applies CommonMark backslash escapes, giving the text a Markdown renderer would display.
export function renderMarkdownEscapes(text: string): string {
  return text.replace(/\\([!-/:-@[-`{-~])/g, '$1')
}
