const SNAPSHOT_SEARCH_MAX_MATCHES = 10
const SNAPSHOT_SEARCH_MAX_TREE_MATCHES = 25
const SNAPSHOT_SEARCH_CONTEXT_LINES = 5

const SNAPSHOT_LINE = /^(\s*)- ([^\s"]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/
const EMPTY_LEAF_ROLES = new Set(['status', 'alert', 'log', 'labeltext'])
const EMPTY_CONTAINER_ROLES = new Set(['group', 'generic', 'toolbar', 'tablist', 'tabpanel', 'list', 'region', 'navigation'])
const UNNAMED_CONTAINER_ROLES = new Set(['row', 'rowgroup', 'grid', 'table', 'listitem'])
const NUMBERED_GRID_ROLES = new Set(['button', 'gridcell', 'link'])
/** Roles that page.getByRole finds and that hold a region worth a snapshot of its own. */
export const LOCATABLE_REGION_ROLES = new Set(['list', 'listbox', 'tree', 'grid', 'treegrid', 'table', 'navigation', 'main', 'region', 'toolbar', 'tablist', 'tabpanel', 'dialog', 'group', 'log', 'menu', 'feed', 'complementary', 'form', 'article'])
const NUMBERED_GRID_MIN = 15
const MAX_CONDENSED_NAME_CHARS = 120
const REPEATED_CONTROLS_KEPT = 3

/**
 * Bound the rendered tree on whole lines, keeping ancestor paths and giving
 * dialogs and status messages priority over other parts of a large page.
 */
export function limitSnapshotOutput({
  snapshot,
  maxChars,
  condense = true,
}: {
  snapshot: string
  maxChars: number
  /** Off for diffs and search results: their lines are not a tree. */
  condense?: boolean
}): string {
  if (snapshot.length <= maxChars) {
    return snapshot
  }

  const originalLineCount = snapshot.split('\n').length
  // Condensing reads the @ref notation. Legacy locator lines (role=button[name="Save"i]) carry no ref, so
  // a control would look like a plain label and could be dropped.
  const isRefTree = / @e\d+\b/.test(snapshot) && !/^\s*- (?:\[[^\]]*\] )*role=/m.test(snapshot)
  const condensed =
    condense && isRefTree
      ? condenseSnapshotLines(snapshot.split('\n'))
      : { lines: snapshot.split('\n'), disabled: 0, repeated: 0, empty: 0 }
  const lines = condensed.lines
  const dropped = [
    condensed.disabled ? `${condensed.disabled} disabled` : '',
    condensed.repeated ? `${condensed.repeated} repeated` : '',
    condensed.empty ? `${condensed.empty} empty` : '',
  ].filter(Boolean)
  const notice = (omitted: number) => {
    const detail = dropped.length ? ` (${dropped.join(', ')})` : ''
    return `[${omitted} snapshot lines omitted${detail}. Use locator or search to narrow the snapshot.]`
  }
  if (lines.join('\n').length + 1 + notice(originalLineCount).length <= maxChars) {
    return [...lines, notice(originalLineCount - lines.length)].join('\n')
  }
  // Room for the names of the regions that get cut, so the reader knows where to look next.
  const cutRoom = maxChars >= 1000 ? 220 : 0
  const readCallRoom = cutRoom ? 130 : 0
  let remaining = maxChars - notice(originalLineCount).length - cutRoom - readCallRoom
  const parents: number[] = []
  const ancestors: Array<{ index: number; indent: number }> = []
  const priority: number[] = []
  let priorityIndent: number | undefined
  // The main landmark holds what the page is about. Navigation and toolbars come first in the page and
  // used to take the whole budget, so the content was the part that got cut.
  const main: number[] = []
  let mainIndent: number | undefined
  // The page footer (links, legal text) comes last when there is no main landmark to put first.
  const footer = new Set<number>()
  let footerIndent: number | undefined

  for (const [index, line] of lines.entries()) {
    const body = line.trimStart()
    const indent = line.length - body.length
    while (ancestors.length && ancestors.at(-1)!.indent >= indent) {
      ancestors.pop()
    }
    parents[index] = ancestors.at(-1)?.index ?? -1
    ancestors.push({ index, indent })

    if (priorityIndent !== undefined && indent <= priorityIndent) {
      priorityIndent = undefined
    }
    if (/^- (?:alert|alertdialog|dialog|status|log)\b/i.test(body)) {
      priorityIndent ??= indent
    }
    if (priorityIndent !== undefined) {
      priority.push(index)
    }
    if (mainIndent !== undefined && indent <= mainIndent) {
      mainIndent = undefined
    }
    if (/^- main\b/i.test(body)) {
      mainIndent ??= indent
    }
    if (mainIndent !== undefined) {
      main.push(index)
    }
    if (footerIndent !== undefined && indent <= footerIndent) {
      footerIndent = undefined
    }
    if (/^- contentinfo\b/i.test(body)) {
      footerIndent ??= indent
    }
    if (footerIndent !== undefined) {
      footer.add(index)
    }
  }

  const included = new Set<number>()
  const include = (index: number) => {
    const pending: number[] = []
    let needed = 0
    for (let ancestor = index; ancestor >= 0 && !included.has(ancestor); ancestor = parents[ancestor]!) {
      pending.push(ancestor)
      needed += lines[ancestor]!.length + 1
    }
    if (needed <= remaining) {
      remaining -= needed
      for (const index of pending) {
        included.add(index)
      }
    }
  }
  priority.forEach(include)
  // Content gets most of what is left, not all: the page chrome holds the controls that change the view.
  if (main.length && main.length < lines.length) {
    const forOthers = Math.round(remaining * 0.3)
    remaining -= forOthers
    main.forEach(include)
    remaining += forOthers
  }
  for (const index of lines.keys()) {
    if (!footer.has(index)) include(index)
  }
  footer.forEach(include)

  // The largest cut subtrees, by name: "the message list is missing" tells the agent what to scope to.
  const cutSizes = new Map<number, number>()
  for (const index of lines.keys()) {
    if (included.has(index)) {
      continue
    }
    // Count a cut line under its nearest named ancestor: that is the region an agent can scope to.
    let top = parents[index]!
    while (top >= 0 && !SNAPSHOT_LINE.exec(lines[top]!)?.[3] && parents[top]! >= 0) {
      top = parents[top]!
    }
    if (top < 0) {
      top = index
    }
    cutSizes.set(top, (cutSizes.get(top) ?? 0) + 1)
  }
  const cut = [...cutSizes]
    .filter(([, size]) => size >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([index, size]) => {
      const match = SNAPSHOT_LINE.exec(lines[index]!)
      const name = match?.[3] ? ` "${match[3].length > 30 ? `${match[3].slice(0, 30)}…` : match[3]}"` : ''
      return `${match?.[2] ?? 'region'}${name} (${size} lines)`
    })
  // A ready call for the largest cut region that Playwright can find by role and name.
  const largest = [...cutSizes]
    .filter(([, size]) => size >= 3)
    .sort((a, b) => b[1] - a[1])
    .map(([index]) => SNAPSHOT_LINE.exec(lines[index]!))
    .find((match) => match?.[3] && LOCATABLE_REGION_ROLES.has(match[2]!.replace(/:$/, '')))
  const readCall = (() => {
    if (!largest) {
      return ''
    }
    const name = largest[3]!.replace(/\\(.)/g, '$1').slice(0, 40).replace(/[\\']/g, (char) => `\\${char}`)
    return `\n[Read it: snapshot({ locator: page.getByRole('${largest[2]!.replace(/:$/, '')}', { name: '${name}' }).first() })]`
  })()
  const cutNote = cutRoom && cut.length ? `\n[Cut: ${cut.join(', ')}]`.slice(0, cutRoom) + readCall : ''
  return [...lines.filter((_, i) => included.has(i)), notice(originalLineCount - included.size)].join('\n') + cutNote
}

/**
 * Make room in a snapshot that does not fit its budget. Large web apps spend most of it on toolbars: disabled
 * buttons, the same per-row button on every row, empty status regions and deep indentation. Only lines without
 * children are dropped, so every kept control still sits under its real ancestors.
 */
export function condenseSnapshotLines(input: string[]): { lines: string[]; disabled: number; repeated: number; empty: number } {
  const counts = { disabled: 0, repeated: 0, empty: 0 }
  type Node = { body: string; role: string; name?: string; rest: string; children: Node[] }

  // Parents come from indentation: the nearest line above with a smaller indent.
  const roots: Node[] = []
  const stack: Array<{ indent: number; node: Node }> = []
  for (const line of input) {
    const body = line.trimStart()
    const indent = line.length - body.length
    const match = SNAPSHOT_LINE.exec(body)
    const node: Node = { body, role: (match?.[2] ?? '').replace(/:$/, ''), name: match?.[3], rest: match?.[4] ?? '', children: [] }
    while (stack.length && stack.at(-1)!.indent >= indent) {
      stack.pop()
    }
    ;(stack.at(-1)?.node.children ?? roots).push(node)
    stack.push({ indent, node })
  }

  const hasRef = (node: Node) => /@\w+/.test(node.rest)
  // Day cells of a date grid ("1, May, 2030") and page-number rows ("7") differ only in their digits.
  // One number inside a longer name ("Order 1042") is content, not a grid.
  const numberedKey = (node: Node) => {
    if (node.name === undefined || !NUMBERED_GRID_ROLES.has(node.role) || !hasRef(node)) {
      return undefined
    }
    const isDateLike = (node.name.match(/\d+/g) ?? []).length >= 2 || /^\d+$/.test(node.name.trim())
    return isDateLike ? `${node.role} ${node.name.replace(/\d+/g, '#')}` : undefined
  }
  const numbered = new Map<string, number>()
  const countNumbered = (nodes: Node[]) => {
    for (const node of nodes) {
      const key = node.children.length === 0 ? numberedKey(node) : undefined
      if (key) numbered.set(key, (numbered.get(key) ?? 0) + 1)
      countNumbered(node.children)
    }
  }
  countNumbered(roots)
  const seen = new Map<string, number>()
  const condense = (nodes: Node[], parent?: Node): Node[] => {
    return nodes.flatMap((node) => {
      // A disabled control cannot be used, and neither can its tooltip text.
      if (/\[disabled\]/.test(node.rest)) {
        counts.disabled++
        return []
      }
      const childrenBefore = node.children.length
      const disabledBefore = counts.disabled
      // A row named by joining the names of its cells says everything twice.
      const [first, second] = node.children
      if (node.name && !hasRef(node) && first?.name && second?.name && node.name.startsWith(first.name) && node.name.includes(second.name)) {
        node.body = node.body.replace(`"${node.name}"`, () => '').replace(/\s+/g, ' ').replace(' :', ':')
        node.name = undefined
      }
      node.children = condense(node.children, node)
      if (node.children.length === 0) {
        const isEmptyRegion = node.name === undefined && EMPTY_LEAF_ROLES.has(node.role) && !hasRef(node)
        // Text that is only an ellipsis or a separator.
        const isEmptyText = node.role === 'text' && node.name !== undefined && !/[\p{L}\p{N}]/u.test(node.name)
        // An icon or label that repeats the name of the control it sits in, or a part of it.
        const repeatsParent = !!node.name && !hasRef(node) && !!parent?.name?.includes(node.name)
        // A group left with nothing in it: unnamed, or a toolbar section whose buttons were all disabled.
        // A named group that never had children is content, such as a chat message.
        const emptiedByDisabled = childrenBefore > 0 && counts.disabled - disabledBefore >= childrenBefore
        const isEmptyContainer =
          !hasRef(node) &&
          (node.name === undefined
            ? EMPTY_CONTAINER_ROLES.has(node.role) || UNNAMED_CONTAINER_ROLES.has(node.role)
            : EMPTY_CONTAINER_ROLES.has(node.role) && emptiedByDisabled)
        if (isEmptyRegion || isEmptyText || repeatsParent || isEmptyContainer) {
          counts.empty++
          return []
        }
        if (node.name !== undefined && hasRef(node)) {
          const gridKey = numberedKey(node)
          const key = gridKey && (numbered.get(gridKey) ?? 0) >= NUMBERED_GRID_MIN ? gridKey : `${node.role} ${node.name}`
          const count = (seen.get(key) ?? 0) + 1
          seen.set(key, count)
          if (count > REPEATED_CONTROLS_KEPT) {
            counts.repeated++
            return []
          }
        }
      }
      // A wrapper that only repeats the name of its single child adds a line and a level.
      const [only] = node.children
      if (node.children.length === 1 && node.name !== undefined && !hasRef(node) && only!.name === node.name) {
        return [only!]
      }
      return [node]
    })
  }

  const lines: string[] = []
  // Only plain data cells qualify. Keep both endpoints and describe the exact change between them.
  const nextRowColumn = (a: Node, b: Node): number => {
    if (a.body !== '- row:' || b.body !== '- row:' || a.children.length !== b.children.length) return -1
    let column = -1
    for (let i = 0; i < a.children.length; i++) {
      const left = a.children[i]!, right = b.children[i]!
      if (left.role !== 'cell' || right.role !== 'cell' || left.name === undefined || right.name === undefined ||
          left.rest || right.rest || left.children.length || right.children.length) return -1
      if (left.name === right.name) continue
      const digits = /[0-9]+$/.exec(left.name)
      if (column !== -1 || !digits || !Number.isSafeInteger(Number(digits[0]) + 1) ||
          String(Number(digits[0])) !== digits[0] ||
          right.name !== left.name.slice(0, digits.index) + String(Number(digits[0]) + 1)) return -1
      column = i
    }
    return column
  }
  const render = (nodes: Node[], depth: number, parentRole?: string) => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!
      let body = node.body
      if (node.role !== 'text') {
        // Only controls: the name of a paragraph or a message is the content the agent came to read.
        if (hasRef(node) && node.name !== undefined && node.name.length > MAX_CONDENSED_NAME_CHARS) {
          const head = node.name.slice(0, MAX_CONDENSED_NAME_CHARS).replace(/\\$/, '')
          body = body.replace(`"${node.name}"`, () => `"${head}…"`)
        }
        body = body.replace(/:$/, '') + (node.children.length ? ':' : '')
      }
      lines.push('  '.repeat(depth) + body)
      render(node.children, depth + 1, node.role)
      if ((parentRole === 'table' || parentRole === 'rowgroup') && node.role === 'row' && i + 3 < nodes.length) {
        const column = nextRowColumn(node, nodes[i + 1]!)
        if (column < 0) continue
        let last = i + 1
        while (last + 1 < nodes.length && nextRowColumn(nodes[last]!, nodes[last + 1]!) === column) last++
        if (last - i >= 3) {
          lines.push('  '.repeat(depth) + `[${last - i - 1} intervening rows: column ${column + 1} increments by 1; other cells identical]`)
          i = last - 1
        }
      }
    }
  }
  render(condense(roots), 0)

  return { lines, ...counts }
}

/** Matching snapshot lines with context. Strings match case-insensitively. */
/** The top-level alternatives of a pattern, "To|(?:Cc|Bcc)" giving "To" and "(?:Cc|Bcc)"; one when there is no "|". */
export function splitAlternatives(source: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inClass = false
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (char === '\\') {
      i++
    } else if (inClass) {
      inClass = char !== ']'
    } else if (char === '[') {
      inClass = true
    } else if (char === '(') {
      depth++
    } else if (char === ')') {
      depth--
    } else if (char === '|' && depth === 0) {
      parts.push(source.slice(start, i))
      start = i + 1
    }
  }
  parts.push(source.slice(start))
  return parts.length > 1 ? parts.filter(Boolean) : []
}

export function searchSnapshot({ snapshot, search }: { snapshot: string; search: string | RegExp }): string {
  const lines = snapshot.split('\n')
  const needle = typeof search === 'string' ? search.toLowerCase() : ''
  const isMatch = (line: string) => {
    // A ref is an address, not content: "@" or "e12" must not match every control.
    const text = line.replace(/ @e\d+\b/g, '')
    if (typeof search === 'string') {
      return text.toLowerCase().includes(needle)
    }
    // The name alone too, so an anchored pattern such as /^To/ finds textbox "To".
    const name = text.match(/^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/)?.[1] ?? text.match(/^\s*- [\w-]+: (.*)$/)?.[1]
    // A /g or /y regex keeps lastIndex between test() calls and skips matches
    search.lastIndex = 0
    if (search.test(text)) {
      return true
    }
    search.lastIndex = 0
    return name !== undefined && search.test(name)
  }
  // A list marker ("•", "1.") is decoration: a broad search such as /./ filled its whole output with them.
  const matchIndices = lines.flatMap((line, i) => (!/^\s*- listmarker\b/.test(line) && isMatch(line) ? [i] : []))
  if (matchIndices.length === 0) {
    // A guessed name usually shares a word with the real one: show controls that have one.
    const words = ((typeof search === 'string' ? search : search.source).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).slice(0, 8)
    const near = lines
      .filter((line) => / @e\d+\b/.test(line))
      .map((line) => line.trim().replace(/^- /, '').replace(/:$/, ''))
      .filter((line) => {
        const name = line.match(/"((?:[^"\\]|\\.)*)"/)?.[1]?.toLowerCase()
        return name !== undefined && name.length <= 60 && words.some((word) => name.split(/[^\p{L}\p{N}]+/u).some((part) => part.length >= 3 && (part.startsWith(word) || word.startsWith(part))))
      })
      .slice(0, 8)
    return near.length ? `No matches found. Controls that share a word with it: ${near.join(', ')}` : 'No matches found'
  }

  // In a tree the lines above a match that matter are its ancestors, which say where it is. Its
  // neighbours are other controls: showing them spent the output on the page chrome.
  const isTree = lines.filter((line) => /^\s*- /.test(line)).length * 2 > lines.length
  // With more matches than fit, a control is the likelier target than a description line.
  // A line whose whole name is the search, such as textbox "To" for /To|Cc/, comes before names that only contain it.
  const single = typeof search === 'string' ? undefined : new RegExp(search.source, search.flags.replace(/[gy]/g, ''))
  const isWholeName = (line: string) => {
    const name = line.match(/^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/)?.[1]
    // A name without a letter or a digit ("•", "|") is no control the search names.
    if (name === undefined || !/[\p{L}\p{N}]/u.test(name)) {
      return false
    }
    return single ? single.exec(name)?.[0] === name : name.toLowerCase() === needle
  }
  // Then what lies in the main content, a dialog or a form, before the page's bars and menus: short words
  // such as "To" or "Send" match many controls of the chrome around the part the agent works in.
  const inWorkArea = new Set<number>()
  if (isTree) {
    const stack: Array<{ indent: number; work: boolean }> = []
    lines.forEach((line, i) => {
      const indent = line.search(/\S/)
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop()
      if (stack.some((entry) => entry.work)) inWorkArea.add(i)
      stack.push({ indent, work: /^\s*- (?:main|dialog|alertdialog|form)\b/.test(line) })
    })
  }
  const rank = (i: number) => (isWholeName(lines[i]!) ? 0 : 4) + (inWorkArea.has(i) ? 0 : 2) + (/ @e\d+\b/.test(lines[i]!) ? 0 : 1)
  const wholeNames = isTree ? matchIndices.filter((i) => rank(i) < 4).slice(0, SNAPSHOT_SEARCH_MAX_TREE_MATCHES).length : 0
  const shown = isTree
    ? [...matchIndices]
        .sort((a, b) => rank(a) - rank(b) || a - b)
        .slice(0, SNAPSHOT_SEARCH_MAX_TREE_MATCHES)
        .sort((a, b) => a - b)
    : matchIndices.slice(0, SNAPSHOT_SEARCH_MAX_MATCHES)
  const includedLines = new Set<number>()
  for (const idx of shown) {
    if (isTree) {
      includedLines.add(idx)
      // A matched cell comes with the rest of its row: a label cell's value is the next cell.
      if (/^\s*- (?:cell|gridcell|rowheader)\b/.test(lines[idx]!)) {
        const cellIndent = lines[idx]!.search(/\S/)
        let row = idx - 1
        while (row >= 0 && lines[row]!.search(/\S/) >= cellIndent) row--
        if (row >= 0 && /^\s*- row\b/.test(lines[row]!)) {
          const rowIndent = lines[row]!.search(/\S/)
          for (let i = row + 1; i < lines.length && lines[i]!.search(/\S/) > rowIndent; i++) includedLines.add(i)
        }
      }
      // A label in its own text line ("Total Paid", "Confirmation #") has its value in the next one: show it.
      const next = lines[idx + 1]
      if (/^\s*- text: /.test(lines[idx]!) && next !== undefined && /^\s*- text: /.test(next) && next.search(/\S/) === lines[idx]!.search(/\S/)) {
        includedLines.add(idx + 1)
      }
      let indent = lines[idx]!.search(/\S/)
      for (let i = idx - 1; i >= 0 && indent > 0; i--) {
        const lineIndent = lines[i]!.search(/\S/)
        if (lineIndent >= 0 && lineIndent < indent) {
          includedLines.add(i)
          indent = lineIndent
        }
      }
      continue
    }
    const start = Math.max(0, idx - SNAPSHOT_SEARCH_CONTEXT_LINES)
    const end = Math.min(lines.length - 1, idx + SNAPSHOT_SEARCH_CONTEXT_LINES)
    for (let i = start; i <= end; i++) {
      includedLines.add(i)
    }
  }

  const total = matchIndices.length
  // Each alternative of a pattern such as /To|Attach|Send/ that matched nothing: a guessed name, said plainly.
  const missing =
    single === undefined
      ? []
      : splitAlternatives(single.source).filter((alternative) => {
          let part: RegExp
          try {
            part = new RegExp(alternative, single.flags)
          } catch {
            return false
          }
          return !matchIndices.some((i) => {
            const text = lines[i]!.replace(/ @e\d+\b/g, '')
            const name = text.match(/^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/)?.[1]
            return part.test(text) || (name !== undefined && part.test(name))
          })
        })
  const missingNote = missing.length ? ` Nothing matched ${missing.map((alternative) => `/${alternative}/`).join(', ')}.` : ''
  const header =
    (total > shown.length
      ? `${total} matches (showing ${shown.length}${wholeNames ? `, the ${wholeNames} whose whole name matches among them` : ''}). Use a more specific search to see the rest.`
      : `${total} ${total === 1 ? 'match' : 'matches'}`) + missingNote
  const result: string[] = [header]
  const sortedIndices = [...includedLines].sort((a, b) => a - b)
  for (let i = 0; i < sortedIndices.length; i++) {
    const lineIdx = sortedIndices[i]
    if (!isTree && i > 0 && sortedIndices[i - 1] !== lineIdx - 1) {
      result.push('---')
    }
    // A match shows where a thing is. A name that is a whole message or row is cut: a snapshot of that
    // element has all of it.
    const line = lines[lineIdx]!
    result.push(isTree ? line.replace(/"((?:[^"\\]|\\.){160})(?:[^"\\]|\\.)+"/, (_, head) => `"${head}…"`) : line)
  }
  return result.join('\n')
}
