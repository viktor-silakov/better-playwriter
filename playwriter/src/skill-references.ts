export const skillReferenceNames = ['sessions', 'snapshots', 'actions', 'diagnostics', 'capture', 'input'] as const

/** Lines that start a part of a reference: a heading, or a paragraph that opens with a bold title not ending in ":". */
function partTitle(line: string): string | undefined {
  const heading = /^#{2,3} (.+)/.exec(line)
  if (heading) return heading[1]!.trim()
  const bold = /^\*\*([^*]+)\*\*/.exec(line)
  return bold && !bold[1]!.trim().endsWith(':') ? bold[1]!.trim() : undefined
}

/** The part of a reference whose title contains the words, up to the next part; or the list of titles. */
export function skillSection(markdown: string, words: string): { text: string; found: boolean } {
  const lines = markdown.split('\n')
  const wanted = words.trim().toLowerCase()
  const titles: string[] = []
  const parts: Array<{ title: string; text: string }> = []
  for (let start = 0; start < lines.length; start++) {
    const title = partTitle(lines[start]!)
    if (!title) continue
    let end = start + 1
    while (end < lines.length && !partTitle(lines[end]!)) end++
    titles.push(title)
    parts.push({ title, text: lines.slice(start, end).join('\n').trim() + '\n' })
  }
  // A title first; then a part that mentions the words, such as the name of a helper it shows.
  const part = parts.find(({ title }) => title.toLowerCase().includes(wanted)) ?? parts.find(({ text }) => text.toLowerCase().includes(wanted))
  if (part) {
    return { text: part.text, found: true }
  }
  return { text: `No part titled "${words}". Parts: ${titles.map((title) => `"${title.replace(/[.:]$/, '')}"`).join(', ')}\n`, found: false }
}
