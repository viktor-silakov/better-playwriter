# Snapshots and page content

## Choose the smallest useful view

```js
return await snapshot({ page: state.page })
```

- `mode: 'interactive'` shows controls with accessibility context. This is the default.
- `mode: 'compact'` keeps meaningful text and controls while dropping empty structure.
- `mode: 'full'` requests the full accessibility snapshot with Playwright locator strings.
- `locator` scopes the snapshot to one subtree. Pass a locator and omit `page` if convenient. Use `frame` to inspect an iframe: a page snapshot ends with a note for each visible one, and for a visible region the page hides from the accessibility tree.
- `search` accepts a case-insensitive string or a regular expression. It reads the compact view of the whole page and returns matching lines with their refs. It tests the whole line without the ref, such as `  - textbox "To"`, and the name alone, so `/^To$/` finds that line too. Combine it with a `locator` to search within a known region.
- `maxDepth` caps the rendered depth. Prefer a locator when you need a control inside a deeply nested page.
- `maxChars` controls the text budget. The interactive and compact modes default to 4,000 characters. Give an integer of at least 100. A snapshot over the budget first drops disabled, repeated and empty lines, then reports what it omitted. If the control is missing, narrow the scope or search for it. In a large app the page chrome can use up the budget: take `mode: 'compact'` with a larger `maxChars`, or scope to the pane by its role and name, such as `page.getByRole('listbox', { name: /messages/i }).first()`. A locator that matches nothing fails after 2 seconds.

```js
const form = state.page.getByRole('form', { name: 'Lookup' })
return await snapshot({ locator: form, mode: 'compact', maxDepth: 4, maxChars: 1800 })
```

A snapshot taken within 5 seconds of a navigation first waits up to 4 seconds for the page to load its content. Pass `waitForLoad: false` to skip that.

Subsequent snapshots of the same scope can return a diff when it is shorter. Use `showDiffSinceLastCall: false` for a fresh view. Search uses a fresh view by default. A navigated document needs a fresh snapshot.

Existing calls with `interactiveOnly` or `format: 'raw'` use legacy locator output. Set `mode` explicitly to choose a view.

## Act on a ref

```js
const control = await elementForRef({ page: state.page, ref: '@e5' })
await control.click()
await state.page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor({ state: 'visible' })
return 'Saved'
```

Use the ref with the page that returned it. A surviving DOM node keeps its ref within the same document. If the element is removed or its document navigates, take a new snapshot. Hints on unnamed or repeated controls help distinguish them. For a legacy locator printed by a full snapshot, use the locator with Playwright. Positional locators ending in `>> nth=N` reflect the order of matching elements at capture time.

## Read the page text

Plain text of one region: `await locator.innerText()`.

**Open each row of a list and read the pane it fills.** In an app a click loads the pane without a navigation, and the list redraws its rows, so a row found by `nth()`, by `.all()` or by an attribute you set yourself is soon another row or gone. Use an attribute the page gives the row, and read the pane until it has changed and stopped changing; two rows can hold the same text, so after 4 s a row that says `aria-selected="true"` counts as changed. The list redraws after a click: a row that is gone is opened in the next round. Read the whole pane, not one element in it: some rows open in another layout. For the body without the header, read the `document` or `article` inside the pane. For "the first 10", open rows in screen order and scroll down when the page has no more. The first row has nothing to compare with: open it again if its text is much shorter than the rest.

```js
const list = state.page.getByRole('listbox').first()
const pane = state.page.getByRole('main')
const opened = new Set()
const sizes = []
await scrollRegion({ locator: list, by: -100000 }) // "the first 10" start at the top
let step = 300
for (let round = 0; round < 20 && sizes.length < 10; round++) {
  const ids = await list.locator('[data-id]').evaluateAll((rows) =>
    rows.filter((row) => row.getBoundingClientRect().height > 0).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((row) => row.dataset.id))
  let redrawn = false
  for (const id of ids.filter((id) => !opened.has(id)).slice(0, 10 - sizes.length)) {
    const row = list.locator(`[data-id="${id}"]`)
    if (!(await row.count())) { redrawn = true; break } // gone after a redraw: read the rows again
    opened.add(id)
    const before = await pane.innerText()
    await row.click()
    let text = before
    for (let i = 0, same = 0; i < 60 && same < 4; i++) { // unchanged for a second: a loading state can hold for half of one
      await state.page.waitForTimeout(250)
      const now = await pane.innerText()
      const changed = now !== before || (i >= 16 && (await row.getAttribute('aria-selected')) === 'true')
      same = now.trim() && changed && now === text ? same + 1 : 0
      text = now
    }
    // A header can hold still before the body comes: give a text much shorter than all the others a few more seconds.
    for (let i = 0; i < 12 && sizes.length && text.length * 3 < Math.min(...sizes.map((size) => size.pane)); i++) {
      await state.page.waitForTimeout(250)
      text = await pane.innerText()
    }
    // The header can be most of the pane: the body is the document or article inside it, when there is one.
    const body = pane.locator('[role=document], article').first()
    sizes.push({ pane: text.length, body: (await body.count()) ? (await body.innerText()).length : null })
  }
  // Less than the visible height: a longer jump skips rows the page never drew.
  if (sizes.length < 10 && !redrawn) step = Math.round((await scrollRegion({ locator: list, by: step })).viewHeight * 0.7) || step
}
return sizes
```

**Collect a list that loads more as it scrolls** (history, feed, long table). It keeps only the rows near the viewport in the page, and a snapshot, also one with `search`, ends with a `[scrolls: …]` note for it. Keep what you saw in `state`, keyed by a stable attribute of the row, and scroll until nothing new comes:

```js
state.rows ??= new Map()
const list = state.page.getByLabel('History', { exact: true }).first() // the list, or any element inside it
for (let round = 0; round < 30 && state.rows.size < 100; round++) {
  const seen = await list.locator('[data-id]').evaluateAll((rows) => rows.map((row) => [row.dataset.id, row.innerText]))
  const before = state.rows.size
  seen.forEach(([id, text]) => text.length >= (state.rows.get(id)?.length ?? 0) && state.rows.set(id, text)) // a row seen half drawn comes back
  const moved = await scrollRegion({ locator: list, by: -1500 }) // negative is up; or { ref: '@e12', page, by }
  await state.page.waitForTimeout(600)
  if (!moved.scrolled && state.rows.size === before) break
}
return state.rows.size
```

`scrollRegion` scrolls the element that really scrolls at, inside or above the locator and returns `{ scrolled, top, height, viewHeight, atStart, atEnd }`. The note names the row attribute when most rows have one; otherwise find it with one `getCleanHTML` of a single row. Rows can sit in the page in another order than on screen and are reused as the list scrolls: track a row by its attribute, not by `nth()`, and sort by `getBoundingClientRect().top` for "the first 10".
**getCleanHTML** - get cleaned HTML from a locator or page, with search and diffing:

```js
await getCleanHTML({ locator, search?, showDiffSinceLastCall?, includeStyles? })
// Examples:
const html = await getCleanHTML({ locator: state.page.locator('body') })
const html = await getCleanHTML({ locator: state.page, search: /button/i })
const fullHtml = await getCleanHTML({ locator: state.page, showDiffSinceLastCall: false })  // disable diff
```

**Parameters:**

- `locator` - Playwright Locator or Page to get HTML from
- `ref` with `page` - read the element of a snapshot ref instead of a locator: `getCleanHTML({ ref: '@e12', page: state.page })`
- `search` - string/regex to filter results (returns first 10 matching lines with 5 lines context)
- `showDiffSinceLastCall` - returns diff since last call (default: `true`, but `false` when `search` is provided). Pass `false` to get full HTML.
- `includeStyles` - keep style and class attributes (default: false)

Cleans HTML automatically: removes script/style/svg/head tags, unwraps empty wrappers, removes empty elements, truncates long values. Keeps semantic attributes (`href`, `name`, `type`, `aria-*`, `data-*`).

**getPageMarkdown** - extract main page content as plain text using Mozilla Readability (same algorithm as Firefox Reader View). Strips navigation, ads, sidebars, and other clutter. Returns formatted text with title, author, and content:

```js
await getPageMarkdown({ page: state.page, search?, showDiffSinceLastCall? })
// Examples:
const content = await getPageMarkdown({ page: state.page, showDiffSinceLastCall: false })  // full article
const matches = await getPageMarkdown({ page: state.page, search: /API/i })  // search within content
```

**Output format:**

```
# Article Title

Site: example.com | Published: 2024-01-15

> Article excerpt or description

The main article content as plain text, with paragraphs preserved...
```

**Parameters:**

- `page` - Playwright Page to extract content from
- `search` - string/regex to filter content (returns first 10 matching lines with 5 lines context)
- `showDiffSinceLastCall` - returns diff since last call (default: `true`, but `false` when `search` is provided). Pass `false` to get full content.

## Screenshots

Use an annotated screenshot when the task needs visual or spatial context. The response includes the image and accessibility snapshot. Set `ifChanged: true` for repeated shots of the same view to skip an unchanged image:

```js
await screenshotWithAccessibilityLabels({ page: state.page, ifChanged: true })
```

Use a timeout of up to 20 seconds on complex pages if the default is too short. Label colors distinguish links, buttons, inputs, checkboxes, sliders, menus, and tabs.

Always use `scale: 'css'` to avoid 2-4x larger images on high-DPI displays:

```js
await state.page.screenshot({ path: '/absolute/path/to/shot.png', scale: 'css' })
```

If you want to read back the image file into context, resize it first so it consumes fewer tokens:

```js
await resizeImageForAgent({ input: './shot.png' })
```
