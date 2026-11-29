import { describe, expect, it } from 'vitest'
import { skillSection } from './skill-references.js'

describe('skillSection', () => {
  const doc = ['## Read', 'Intro.', '', '**Open a row.** Click it.', '', '```js', 'code()', '```', '', '**Parameters:**', '- one', '', '**Collect rows.** Scroll.', '## Next', 'Other.'].join('\n')
  it('prints the part whose title has the words, with its code and sub-lists', () => {
    expect(skillSection(doc, 'open a')).toEqual({ found: true, text: '**Open a row.** Click it.\n\n```js\ncode()\n```\n\n**Parameters:**\n- one\n' })
  })
  it('falls back to a part that mentions the words', () => {
    expect(skillSection(doc, 'code()').text).toContain('**Open a row.**')
  })
  it('lists the titles when nothing matches', () => {
    expect(skillSection(doc, 'missing')).toEqual({ found: false, text: 'No part titled "missing". Parts: "Read", "Open a row", "Collect rows", "Next"\n' })
  })
})
