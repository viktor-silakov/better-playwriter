/**
 * Isolated-world DOM probes and page-action state diffing for PlaywrightExecutor.
 */

import type { Frame, Locator, Page } from '@xmorse/playwright-core'
import { evaluateIsolated } from '../playwright-import.js'
import { sleep } from '../utils.js'
import { scriptActions, releaseMouse } from '../missing-control.js'
import { ID_LIKE_SEGMENT } from './formatting.js'
import { LOCATABLE_REGION_ROLES } from './snapshot-format.js'

export { releaseMouse }

/** Counts the page's trusted pointer and key events from the first call on; returns the count so far. */
export function countTrustedInput(): number {
  const w = globalThis as any
  if (!w.__betterPlaywriterInput) {
    const state = { count: 0 }
    w.__betterPlaywriterInput = state
    for (const type of ['pointerdown', 'mousedown', 'keydown', 'beforeinput', 'input']) {
      w.addEventListener(type, (event: any) => { if (event.isTrusted) state.count++ }, true)
    }
  }
  return w.__betterPlaywriterInput.count
}
/** Whether a mouse move reaches the page: the tool's own probe, not an action of the agent. */
export async function inputComesThrough(page: Page): Promise<boolean> {
  const seen = () => evaluateIsolated({ target: page, fn: () => (globalThis as any).__betterPlaywriterMoves ?? 0 }) as Promise<number>
  // A point of the page's own document: a move over an iframe goes to that frame's document.
  const point = (await evaluateIsolated({
    target: page,
    fn: () => {
      const w = globalThis as any
      if (w.__betterPlaywriterMoves === undefined) {
        w.__betterPlaywriterMoves = 0
        w.addEventListener('pointermove', (event: any) => { if (event.isTrusted) w.__betterPlaywriterMoves++ }, true)
      }
      const doc = w.document
      for (const [x, y] of [[4, 4], [w.innerWidth / 2, w.innerHeight / 2], [w.innerWidth - 6, w.innerHeight - 6], [w.innerWidth / 2, 6], [6, w.innerHeight / 2]]) {
        const hit = doc.elementFromPoint(x, y)
        if (hit && !/^(IFRAME|FRAME|FRAMESET|EMBED|OBJECT)$/.test(hit.tagName)) return { x: Math.round(x), y: Math.round(y) }
      }
      return null
    },
  }).catch(() => null)) as { x: number; y: number } | null
  // Frames cover the whole page: nothing to tell from a move.
  if (!point) return true
  const before = await seen().catch(() => -1)
  await scriptActions.exit(async () => {
    await page.mouse.move(point.x, point.y)
    await page.mouse.move(point.x + 2, point.y + 2)
  }).catch(() => {})
  await sleep(100)
  const after = await seen().catch(() => -1)
  return before >= 0 && after > before
}

export function readTrustedInput(): number {
  return (globalThis as any).__betterPlaywriterInput?.count ?? -1
}

/**
 * Bars drawn with CSS: an empty element whose inline width or height is a percent (a progress fill, a meter).
 * The accessibility tree has nothing of them, and agents took screenshots to see how full one was.
 */
export async function describeCssBars(page: Page): Promise<string> {
  const bars = (await evaluateIsolated({
    target: page,
    fn: () => {
      const out: string[] = []
      const name = (el: any) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '')
      const walk = (root: any, prefix: string) => {
        for (const el of root.querySelectorAll('[style]') as any) {
          if (out.length >= 4) return
          const size = /(?:^|;)\s*(width|height)\s*:\s*([\d.]+%)/.exec(el.getAttribute('style') || '')
          // A plain box: an input with a percent width (a select's typing box) is a field, not a bar.
          if (!size || !/^(DIV|SPAN|I|B|EM|LI)$/.test(el.tagName) || el.children.length || el.textContent.trim() || el.closest('[role=progressbar],[role=meter],[role=slider],progress,meter')) continue
          // A bar is thin across its length; an empty spacer or a full-page layer is not one.
          const box = el.getBoundingClientRect()
          if (!box.width || !box.height || (size[1] === 'width' ? box.height > 40 : box.width > 40)) continue
          out.push(`${prefix}${name(el)} ${size[1]} ${size[2]}`)
        }
        for (const host of root.querySelectorAll('*') as any) if (host.shadowRoot && out.length < 4) walk(host.shadowRoot, `${prefix}${name(host)} shadow > `)
      }
      walk((globalThis as any).document, '')
      return out
    },
  })) as string[]
  return bars.length ? `[bars drawn with CSS, not in the accessibility tree: ${bars.join(', ')}. The after-actions line reports when one changes.]` : ''
}

/** A busy mark on screen: aria-busy, or a progress bar that has no value yet. */
export async function pageShowsBusy(page: Page): Promise<boolean> {
  return Boolean(
    await evaluateIsolated({
      target: page,
      fn: () =>
        // Only what the page itself declares: class names such as "loading" stay on many pages for good.
        [...(globalThis as any).document.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')].some((element: any) => element.getClientRects().length > 0),
    }).catch(() => false),
  )
}

/** Whether two looks at a page saw content of about the same size: rows still arriving change it by more. */
export function isSameContentSize(
  before: { text: number; controls: number },
  after: { text: number; controls: number },
): boolean {
  const close = (a: number, b: number, share: number, floor: number) => Math.abs(a - b) <= Math.max(floor, Math.max(a, b) * share)
  return close(before.text, after.text, 0.02, 20) && close(before.controls, after.controls, 0.05, 3)
}

/**
 * A page snapshot stops at the border of an iframe, and embedded apps keep all their content in one
 * (a calendar inside a chat app). Name the visible ones so the agent knows where to look next.
 */

/**
 * Elements a page made draggable without a role have no line in a snapshot: drag-and-drop pages showed only
 * their buttons, and agents read the DOM to find the items.
 */
/**
 * Items a person clicks that have no role (time slots, chips, calendar cells drawn as divs): a snapshot shows
 * them as bare text, and a state kept only in a class (taken, selected) did not show at all.
 */
export async function describeClickables(page: Page): Promise<string> {
  const found = (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const view = (globalThis as any).window
      const out: string[] = []
      let count = 0
      for (const el of doc.querySelectorAll('div, span, li, td') as any) {
        if (el.children.length > 1 || el.getAttribute('role') || el.closest('a[href], button, [role], label, select, input, textarea')) continue
        const text = String(el.textContent || '').trim().replace(/\s+/g, ' ')
        if (!text || text.length > 24) continue
        const style = view.getComputedStyle(el)
        if (style.cursor !== 'pointer' && style.cursor !== 'not-allowed') continue
        // A wrapper and its one child with the same text count once: keep the outer one.
        if (el.parentElement && view.getComputedStyle(el.parentElement).cursor === style.cursor && el.parentElement.textContent.trim().replace(/\s+/g, ' ') === text) continue
        const box = el.getBoundingClientRect()
        if (!box.width || !box.height) continue
        count++
        // The state as drawn, in any language and class naming: blocked, dimmed or struck through.
        const states: string[] = []
        if (style.cursor === 'not-allowed') states.push('not-allowed')
        if (Number(style.opacity) < 0.6) states.push('dimmed')
        if (/line-through/.test(style.textDecorationLine)) states.push('struck through')
        if (out.length < 12) out.push(states.length ? `"${text}" (${states.join(' ')})` : `"${text}"`)
      }
      return { count, out }
    },
  })) as { count: number; out: string[] }
  if (found.count < 3) return ''
  return `[${found.count} clickable items without a role are not in this snapshot: ${found.out.join(', ')}${found.count > found.out.length ? ', …' : ''}. Click one with page.getByText('…', { exact: true }).]`
}

/** A page that loads more as the window scrolls (a busy mark at its end): a search found nothing yet to come. */
export async function describeLoadMore(page: Page): Promise<string> {
  const found = (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const view = (globalThis as any).window
      const end = doc.scrollingElement.scrollHeight
      if (end < view.innerHeight * 1.2) return ''
      // What the page declares as loading, not words in one language: aria-busy or a progress bar without a value.
      for (const el of doc.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])') as any) {
        const box = el.getBoundingClientRect()
        if (!box.height || box.bottom + view.scrollY < end - 600) continue
        return String(el.getAttribute('aria-label') || el.textContent || 'busy').trim().replace(/\s+/g, ' ') || 'busy'
      }
      return ''
    },
  })) as string
  return found ? `[the page ends with "${found.slice(0, 30)}": it loads more as the window scrolls. Scroll with await page.mouse.wheel(0, 3000), wait a moment, and look again for what is not here yet.]` : ''
}

export async function describeDraggables(page: Page): Promise<string> {
  const found = (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const items = [...doc.querySelectorAll('[draggable="true"]')].filter((el: any) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && !el.getAttribute('role') && !['A', 'IMG', 'BUTTON'].includes(el.tagName)
      })
      // All of them, in page order, for a list short enough: sorting it needs the whole order, not its start.
      return { count: items.length, texts: items.slice(0, items.length <= 12 ? 12 : 5).map((el: any) => String(el.innerText || el.id || '').trim().replace(/\s+/g, ' ').slice(0, 30)) }
    },
  })) as { count: number; texts: string[] }
  if (!found.count) return ''
  const texts = found.texts.filter(Boolean)
  return `[${found.count} draggable element${found.count > 1 ? 's' : ''} without a role ${found.count > 1 ? 'are' : 'is'} not in this snapshot${texts.length ? ` (${texts.map((text) => JSON.stringify(text)).join(', ')}${found.count > texts.length ? ', …' : ''})` : ''}: page.locator('[draggable="true"]') finds them; drag with locator.dragTo(target), and if that changes nothing, with page.mouse.down() and mouse.move(x, y, { steps: 10 }) to the target, then mouse.up().]`
}

/**
 * Counts the forms a document sends; with start, also names the focused field. Runs in the isolated world, so
 * the listener and the counter are out of the page's reach; a new document starts again from zero.
 */
export function watchSubmits(start: boolean): { count: number; form: string; field: string } {
  const g = globalThis as any
  const doc = g.document
  let state = g.__betterPlaywriterSubmits
  if (!state) {
    state = g.__betterPlaywriterSubmits = { count: 0, form: '' }
    doc.addEventListener(
      'submit',
      (event: any) => {
        const form = event.target
        state.count += 1
        const label = form.getAttribute?.('aria-label') || form.getAttribute?.('name')
        state.form = form.id ? `form#${form.id}` : label ? `form "${String(label).slice(0, 40)}"` : ''
      },
      true,
    )
  }
  const el = start ? doc.activeElement : null
  const name = el && el !== doc.body ? el.labels?.[0]?.textContent || el.getAttribute('aria-label') || el.placeholder || el.name || el.id || '' : ''
  return { count: state.count, form: state.form, field: String(name).replace(/\s+/g, ' ').trim().slice(0, 60) }
}

/** Role and name of a frame's visible controls, as getByRole would see them; [] when it has more than eight. Runs in the frame. */
export function frameControls(): string[] {
  const doc = (globalThis as any).document
  const out: string[] = []
  for (const el of doc.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=link], [role=tab], [role=checkbox], iframe') as Iterable<any>) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    const type = String(el.type || '').toLowerCase()
    if (el.tagName === 'INPUT' && type === 'hidden') continue
    // A frame inside the frame: a form's newsletter box often sits one frame deeper.
    if (el.tagName === 'IFRAME') {
      const title = (el.getAttribute('title') || el.getAttribute('name') || '').trim().slice(0, 40)
      out.push(title ? `iframe "${title}"` : 'iframe')
      if (out.length > 8) return []
      continue
    }
    const role =
      el.getAttribute('role') ||
      (el.tagName === 'A' ? 'link' : el.tagName === 'SELECT' ? 'combobox' : el.tagName === 'BUTTON' || /^(button|submit|reset)$/.test(type) ? 'button' : type === 'checkbox' || type === 'radio' ? type : 'textbox')
    // textContent, as Playwright names it: CSS text-transform changes what innerText shows.
    const name = (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder || el.value && /^(button|submit|reset)$/.test(type) && el.value || el.textContent || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 40)
    out.push(name ? `${role} "${name}"` : role)
    if (out.length > 8) return []
  }
  return out
}

export async function describeChildFrames(page: Page): Promise<string> {
  const main = page.mainFrame()
  const frames = page.frames()
  const notes = await Promise.all(
    frames.map(async (frame, index) => {
      const parent = frame.parentFrame()
      // A frame inside a frame of the page too: a form often sits two frames deep.
      const depth = parent === main ? 1 : parent?.parentFrame() === main ? 2 : 0
      if (frame === main || !depth || frame.isDetached() || !/^(?:https?:|about:srcdoc)/.test(frame.url())) {
        return ''
      }
      let host = ''
      try {
        host = new URL(frame.url()).host
      } catch {}
      let timer: ReturnType<typeof setTimeout> | undefined
      const meta = await Promise.race([
        frame.frameElement().then((element) =>
          element.evaluate((el: any) => {
            const rect = el.getBoundingClientRect()
            const titleAttr = el.getAttribute('title')
            const nameAttr = el.getAttribute('name')
            return {
              width: rect.width,
              height: rect.height,
              label: titleAttr || nameAttr || el.getAttribute('aria-label') || el.id || '',
              titled: titleAttr ? `title=${JSON.stringify(titleAttr)}` : nameAttr ? `name=${JSON.stringify(nameAttr)}` : '',
            }
          }),
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1000)
        }),
      ])
        .catch(() => null)
        .finally(() => clearTimeout(timer))
      // Trackers and hidden helper frames are tiny or have no box.
      if (!meta || meta.width < 200 || meta.height < 100) {
        return ''
      }
      const url = frame.url().split(/[?#]/)[0]!.slice(0, 120)
      const label = meta.label
      const where = depth === 2 ? ` inside page.frames()[${frames.indexOf(parent!)}]` : ''
      // A small frame shows its controls here: agents guessed their roles (a link taken for a button) rather
      // than take one more snapshot.
      let timer2: ReturnType<typeof setTimeout> | undefined
      const controls = await Promise.race([
        evaluateIsolated({ target: frame, fn: frameControls }),
        new Promise<string[]>((resolve) => {
          timer2 = setTimeout(() => resolve([]), 1000)
        }),
      ])
        .catch(() => [] as string[])
        .finally(() => clearTimeout(timer2))
      // A frame inside this one: give its index, which page.frames() needs and the frame's own note may not.
      for (const child of frame.childFrames()) {
        const title = await child
          .frameElement()
          .then((element) => element.evaluate((el: any) => (el.getAttribute('title') || el.getAttribute('name') || '').trim().slice(0, 40)))
          .catch(() => '')
        const at = controls.indexOf(title ? `iframe "${title}"` : 'iframe')
        if (at >= 0) controls[at] = `${controls[at]} (page.frames()[${frames.indexOf(child)}])`
      }
      const has = controls.length && controls.length <= 8 ? `, it has ${controls.join(', ')}` : ''
      // A frameLocator by title waits for the frame: page.frames()[n] right after goto can be undefined.
      const titled = meta.titled
      // Two frames deep: chain the parent's frameLocator when both frames have a title or name.
      const parentTitled = depth === 2 && titled ? await parent!.frameElement().then((element) => element.evaluate((el: any) => (el.getAttribute('title') ? `title=${JSON.stringify(el.getAttribute('title'))}` : el.getAttribute('name') ? `name=${JSON.stringify(el.getAttribute('name'))}` : ''))).catch(() => '') : ''
      const reach = titled && depth === 1 ? `page.frameLocator(${JSON.stringify(`iframe[${titled}]`)})` : titled && parentTitled ? `page.frameLocator(${JSON.stringify(`iframe[${parentTitled}]`)}).frameLocator(${JSON.stringify(`iframe[${titled}]`)})` : `page.frames()[${index}]`
      const description = `iframe${label ? ` ${JSON.stringify(String(label).slice(0, 60))}` : ''} not included${where}: ${url}${has}`
      return { description, reach, index }
    }),
  )
  const visible = notes.filter((note) => note !== '')
  const first = visible[0]
  if (!first) return ''
  if (visible.length === 1) {
    return `[${first.description}. Read it with snapshot({ page, frame: ${first.reach} }); act in it with ${first.reach}.getByRole(…)]`
  }
  const rows = visible.slice(0, 6).map(({ description, reach, index }) => {
    const frame = visible.some((note) => note.index !== index && note.reach === reach) ? `page.frames()[${index}]` : reach
    return `[${description}; frame: ${frame}]`
  })
  return [...rows, '[Use snapshot({ page, frame }) or frame.getByRole(…).]'].join('\n')
}

/**
 * Notes for regions a person sees that the page hides from assistive technology with aria-hidden. A snapshot
 * is built from the accessibility tree, so an app launcher marked this way was missing from it without a word.
 */
export async function describeHiddenRegions(page: Page): Promise<string> {
  const regions = await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const view = (globalThis as any).window
      const controls = 'a[href],button,input,select,textarea,[role=menuitem],[role=option]'
      const found: Array<{ selector: string; controls: number }> = []
      for (const element of doc.querySelectorAll('[aria-hidden="true"]') as Iterable<any>) {
        if (found.length >= 3) {
          break
        }
        // Only the outermost hidden element, and only one that holds things to act on.
        if (element.parentElement?.closest('[aria-hidden="true"]')) {
          continue
        }
        const inside = [...element.querySelectorAll(controls)].filter((control: any) => {
          return control.checkVisibility ? control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true
        })
        if (inside.length < 2) {
          continue
        }
        // Really in front of the user: a point in the middle of one of its controls belongs to it. This leaves
        // out carousel slides parked off screen and content under a modal's backdrop.
        const box = inside[0].getBoundingClientRect()
        const x = box.left + box.width / 2
        const y = box.top + box.height / 2
        if (box.width < 4 || box.height < 4 || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) {
          continue
        }
        const top = doc.elementFromPoint(x, y)
        if (!top || !element.contains(top)) {
          continue
        }
        const tag = element.tagName.toLowerCase()
        const role = element.getAttribute('role')
        const id = element.id && /^[A-Za-z][\w-]*$/.test(element.id) ? `#${element.id}` : ''
        found.push({ selector: id || `${tag}${role ? `[role="${role}"]` : ''}[aria-hidden="true"]`, controls: inside.length })
      }
      return found
    },
  })
  return regions
    .map((region) => {
      return `[visible region not included: the page hides it from the accessibility tree (${region.controls} controls). Read it with getCleanHTML({ locator: page.locator('${region.selector}') })]`
    })
    .join('\n')
}

/**
 * Lists that scroll inside the page. An app often keeps only the rows near the viewport in the page, so a
 * snapshot of such a list looks complete while most of its rows are missing.
 */
export function findScrollingLists(root: any): Array<{ role: string; flat: string; name: string; rows: number; total: number; shown: number; atEnd: boolean; key: string; keyed: number; pitch: number; height: number }> {
  const view = (globalThis as any).window
  const listSelector = '[role=listbox],[role=list],[role=grid],[role=treegrid],[role=tree],[role=feed],[role=log],[role=table],ul,ol,table,[aria-label],[aria-labelledby]'
  const rowSelector = '[role=option],[role=row],[role=listitem],[role=treeitem],[role=article],li,tr'
  const nameOf = (element: any) => {
    return (
      element.getAttribute('aria-label') ||
      (element.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id: string) => view.document.getElementById(id)?.textContent ?? '')
        .join(' ')
        .trim()
    ).slice(0, 40)
  }
  // Start from what really scrolls: the scroller of a list can sit many levels above or below the element
  // that carries its role and name.
  const around: any[] = []
  for (let element = root.matches ? root : undefined, level = 0; element && level < 7; element = element.parentElement, level++) {
    around.push(element)
  }
  const all: any[] = [...around, ...root.querySelectorAll('*')].slice(0, 6000)
  // An attribute the page gives each row with a value of its own: what to track a row by while the list redraws.
  // A history mixes rows of messages with date separators and notices, so most rows having it is enough.
  const rowKey = (rows: any[]) => {
    const sample = rows.slice(0, 24)
    const values = new Map<string, Set<string>>()
    const carriers = new Map<string, number>()
    for (const row of sample) {
      const own = new Set<string>()
      for (const element of [row, ...[...row.querySelectorAll('*')].slice(0, 200)] as any[]) {
        for (const attribute of element.attributes as Iterable<any>) {
          const isKey = attribute.name === 'id' || attribute.name.startsWith('data-')
          if (!isKey || !attribute.value || attribute.value.length > 80 || own.has(attribute.name)) {
            continue
          }
          own.add(attribute.name)
          carriers.set(attribute.name, (carriers.get(attribute.name) ?? 0) + 1)
          values.set(attribute.name, (values.get(attribute.name) ?? new Set()).add(attribute.value))
        }
      }
    }
    // A data attribute named like an id comes from the page's own data and survives a redraw; a plain id is
    // often made up by the framework on each render. Prefer it when it covers nearly as many rows.
    const rank = (name: string) => (name.startsWith('data-') && /(?:id|key)$/i.test(name) ? 0 : name === 'id' ? 1 : 2)
    const candidates = [...values]
      .map(([name, seen]) => ({ name, seen: seen.size, carried: carriers.get(name) ?? 0 }))
      .filter(({ seen, carried }) => carried >= 3 && carried >= sample.length * 0.4 && seen >= carried - 1)
    const most = Math.max(0, ...candidates.map(({ carried }) => carried))
    const key =
      candidates
        .filter(({ carried }) => carried >= most * 0.8)
        .sort((a, b) => rank(a.name) - rank(b.name) || b.carried - a.carried)[0]?.name ?? ''
    const selector = key ? `[${view.CSS.escape(key)}]` : ''
    const keyed = selector ? rows.filter((row) => row.matches(selector) || row.querySelector(selector)).length : 0
    return { key, keyed }
  }
  const found: Array<{ role: string; flat: string; name: string; rows: number; total: number; shown: number; atEnd: boolean; key: string; keyed: number; height: number; pitch: number }> = []
  for (const scroller of all) {
    if (scroller.clientHeight <= 40 || scroller.scrollHeight <= scroller.clientHeight * 1.5 || scroller === view.document.body) {
      continue
    }
    const overflow = view.getComputedStyle(scroller).overflowY
    if ((overflow !== 'auto' && overflow !== 'scroll') || (scroller.checkVisibility && !scroller.checkVisibility())) {
      continue
    }
    // Its list: the scroller, the nearest labelled element around it, or the first one inside it.
    let list: any = scroller.matches(listSelector) ? scroller : undefined
    for (let element = scroller.parentElement, level = 0; !list && element && level < 6; element = element.parentElement, level++) {
      // A wrapper that holds much more than this scroller names the page, not the list.
      if (element.matches(listSelector) && element.clientHeight <= scroller.clientHeight * 2) {
        list = element
      }
    }
    if (!list) {
      // A list inside counts when it is most of what scrolls. A pane of text with a short list of links
      // in it is a document, not a list that loads rows.
      const inside = scroller.querySelector(listSelector)
      if (inside && inside.offsetHeight * 2 < scroller.scrollHeight) {
        continue
      }
      list = inside ?? scroller
    }
    let rowElements: any[] = [...scroller.querySelectorAll(rowSelector)]
    // A row can hold items of its own (reactions, attachments): only the outermost ones are rows.
    rowElements = rowElements.filter((row) => !row.parentElement?.closest(rowSelector) || !scroller.contains(row.parentElement.closest(rowSelector)))
    if (rowElements.length < 2) {
      // Rows without a role: the children of the first element under the scroller that has several. A list
      // that keeps only some rows in the page pads them with empty spacers: look past those.
      const isSpacer = (element: any) => element.children.length === 0 && !element.textContent?.trim()
      let holder = scroller
      for (let level = 0; level < 8; level++) {
        const filled = [...holder.children].filter((child: any) => !isSpacer(child))
        if (filled.length !== 1) {
          break
        }
        holder = filled[0]
      }
      rowElements = [...holder.children].filter((child: any) => !isSpacer(child))
    }
    if (rowElements.length < 2) {
      continue
    }
    // A position the page sets to one value on every row, often 0, tells nothing about the order.
    const positions = rowElements
      .slice(0, 50)
      .map((row) => row.getAttribute('aria-posinset') ?? row.querySelector('[aria-posinset]')?.getAttribute('aria-posinset'))
      .filter((value) => value != null)
    found.push({
      role: list.getAttribute('role') || list.tagName.toLowerCase(),
      flat: positions.length >= Math.min(3, rowElements.length) && new Set(positions).size === 1 ? positions[0] : '',
      name: nameOf(list),
      rows: rowElements.length,
      // The page may say how many rows the whole list has.
      total: Math.max(0, ...rowElements.slice(0, 50).map((row) => Number(row.getAttribute('aria-setsize')) || 0)),
      shown: Math.round((scroller.clientHeight / scroller.scrollHeight) * 100),
      // A history opens at its end: the rows that are not in the page yet are above.
      atEnd: scroller.scrollTop > (scroller.scrollHeight - scroller.clientHeight) / 2,
      ...rowKey(rowElements),
      height: scroller.scrollHeight,
      // Rows the same distance apart: row n of a long list is at (n - 1) times that from the top.
      pitch: (() => {
        const tops = rowElements.slice(0, 30).map((row) => row.getBoundingClientRect().top).sort((a, b) => a - b)
        const steps = tops.slice(1).map((top, index) => Math.round(top - tops[index]!))
        return steps.length >= 3 && steps[0]! >= 10 && steps.every((step) => Math.abs(step - steps[0]!) <= 1) ? steps[0]! : 0
      })(),
    })
  }
  return found
    .sort((a, b) => b.height - a.height)
    .slice(0, 3)
    .map(({ role, flat, name, rows, total, shown, atEnd, key, keyed, pitch, height }) => ({ role, flat, name, rows, total, shown, atEnd, key, keyed, pitch, height }))
}

/**
 * Inline styles of the page's elements, open shadow roots included, keyed by a short path. Runs in the page.
 * Progress bars and sliders drawn with CSS keep their state there and nowhere in the accessibility tree.
 */
export function readInlineStyles(): Record<string, string> {
  const out: Record<string, string> = {}
  const seen = new Map<string, number>()
  let left = 400
  const name = (el: any) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : ''
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls)
  }
  const walk = (root: any, prefix: string) => {
    for (const el of root.querySelectorAll('[style]')) {
      if (left-- <= 0) return
      const base = prefix + name(el)
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      out[n ? `${base}[${n}]` : base] = String(el.getAttribute('style')).trim().slice(0, 120)
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot && left > 0) walk(host.shadowRoot, `${prefix}${name(host)} shadow > `)
    }
  }
  walk((globalThis as any).document, '')
  return out
}

/** Up to three elements whose inline style differs between two readings, as 'key: "old" → "new"'. */
export function describeStyleChanges(before: Record<string, string>, after: Record<string, string>): string {
  const changed = Object.keys(after).filter((key) => key in before && before[key] !== after[key])
  if (!changed.length || changed.length > 20) return ''
  return changed
    .slice(0, 3)
    .map((key) => `${key} style "${before[key]}" → "${after[key]}"`)
    .join('; ')
}

export type PageActionState = { url: string; dialogs: string[]; statuses: string[]; hasLiveRegion?: boolean; liveRegionBusy?: boolean; focus: string; errors?: string[]; invalid?: string[]; signature?: string; styles?: Record<string, string>; suggestions?: string }

/**
 * Bars drawn with CSS (a progress fill, a meter) show their state only in an inline width or height: the
 * accessibility tree has nothing, and agents clicked on blind or took screenshots. A few such changes, by percent.
 */
export function describeBarChanges(before: Record<string, string>, after: Record<string, string>): string {
  const percent = (style: string, property: string) => new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([\\d.]+%)`).exec(style)?.[1]
  const changes: string[] = []
  for (const key of Object.keys(after)) {
    if (!(key in before) || before[key] === after[key]) continue
    for (const property of ['width', 'height']) {
      const from = percent(before[key]!, property)
      const to = percent(after[key]!, property)
      if (from && to && from !== to) changes.push(`${key} ${property} ${from} → ${to}`)
    }
  }
  return changes.length && changes.length <= 3 ? changes.join(', ') : ''
}

/** What an action can change that the agent would check next: the address, dialogs, status lines, focus. */
export async function capturePageActionState(page: Page): Promise<PageActionState> {
  return (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      // Opacity and visibility too: a message a page keeps in the DOM and fades out is not on screen.
      const shown = (element: any) => (element.checkVisibility ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : element.getClientRects().length > 0)
      // Zero-width characters some apps put around chips and live regions count as nothing.
      const clean = (text: string | null | undefined, max: number) => (text ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().replace(/\s+/g, ' ').slice(0, max)
      const nameOf = (element: any) => {
        const labelledBy = element.getAttribute('aria-labelledby')?.split(/\s+/)[0]
        return clean(
          element.getAttribute('aria-label') ||
            (labelledBy && doc.getElementById(labelledBy)?.innerText) ||
            element.querySelector('h1,h2,h3,h4,[role=heading]')?.innerText,
          60,
        )
      }
      // A named form counts too: a compose form that closes after Send is the sign the send went through.
      const dialogs = [...doc.querySelectorAll('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true],[role=form],form[aria-label],form[aria-labelledby]')]
        .filter(shown)
        // The role as getByRole takes it: an alertdialog is not found by getByRole('dialog').
        .map((element: any) => `${element.matches('[role=form],form') ? 'form' : element.getAttribute('role') === 'alertdialog' ? 'alertdialog' : 'dialog'}:${nameOf(element)}`)
        .slice(0, 6)
      const liveRegions = [...doc.querySelectorAll('[role=status],[role=alert],[aria-live=polite],[aria-live=assertive]')]
      const liveRegionBusy = liveRegions.some((element: any) => element.closest('[aria-busy="true"]') && shown(element))
      const statuses = liveRegions
        .filter(shown)
        .map((element: any) => clean(element.innerText, 100))
        .filter(Boolean)
        .slice(0, 8)
      const active = doc.activeElement
      const editable = active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))
      const inputRoles: Record<string, string> = { range: 'slider', checkbox: 'checkbox', radio: 'radio', number: 'spinbutton', search: 'searchbox', button: 'button', submit: 'button' }
      const focus = editable
        ? `${active.getAttribute('role') || (active.tagName === 'SELECT' ? 'combobox' : inputRoles[String(active.type)] || 'textbox')} "${clean(active.getAttribute('aria-label') || active.labels?.[0]?.innerText || active.getAttribute('placeholder') || active.getAttribute('name'), 40)}"`
        : ''
      // Field errors a form shows without a live region: a save that did nothing said why only there.
      // What the page ties to a field it marks invalid (aria-errormessage, aria-describedby), else the browser's own
      // validation message: not class names, which differ on every site.
      const errors = [
        ...new Set(
          ([...doc.querySelectorAll('[aria-invalid="true"], :user-invalid')] as any[]).flatMap((field: any) => {
            const ids = `${field.getAttribute('aria-errormessage') || ''} ${field.getAttribute('aria-describedby') || ''}`.trim().split(/\s+/).filter(Boolean)
            const tied = ids.map((id) => doc.getElementById(id)).filter((element: any) => element && shown(element) && !element.closest('[role=status],[role=alert],[aria-live]')).map((element: any) => clean(element.innerText, 100))
            if (tied.length) return tied
            return field.validationMessage && (field.getAttribute('aria-invalid') === 'true' || String(field.value ?? '') !== '') ? [clean(field.validationMessage, 100)] : []
          }),
        ),
      ]
        .filter((text: string) => text.length > 1)
        .slice(0, 6)
      // :user-invalid only with a value: a form that resets after a submit leaves required fields empty and "invalid".
      const invalid = [...doc.querySelectorAll('[aria-invalid="true"], :user-invalid')]
        .filter((field: any) => field.getAttribute('aria-invalid') === 'true' || String(field.value ?? '') !== '')
        .map((field: any) => clean(field.getAttribute('aria-label') || field.labels?.[0]?.innerText || field.getAttribute('placeholder') || field.getAttribute('name') || field.id, 40) || 'a field')
        .slice(0, 6)
      // Anything the page adds, removes, rewrites, ticks or fills changes this.
      // Class names too: a list that marks its rows right or wrong changes only those. And the marks that show,
      // hide, tick or fill a part without changing its text (hidden, inline style, aria state), in open shadow
      // roots and same-origin iframes too: a wizard step shown by the hidden attribute, a bar drawn by its width,
      // or a checkbox toggled inside a frame, read as "nothing changed".
      let checkedCount = 0
      let fieldValueLen = 0
      let classes = 0
      let marks = 0
      let shadowText = 0
      let count = 0
      let frameText = 0
      const styles: Record<string, string> = {}
      const seenStyles = new Map<string, number>()
      let stylesLeft = 400
      const styleName = (el: any) => {
        const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : ''
        return el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls)
      }
      const hashDigitsFolded = (raw: string, limit: number, seed: number) => {
        let h = seed
        const end = Math.min(raw.length, limit)
        for (let index = 0; index < end; index++) {
          const ch = raw.charCodeAt(index)
          h = (h * 31 + (ch >= 48 && ch <= 57 ? 48 : ch)) | 0
        }
        return h
      }
      const visit = (root: any, stylePrefix: string, collectStyles: boolean) => {
        // The tool's own elements (the ghost cursor moves with every click) are not the page's change.
        const own = [...root.querySelectorAll('[id^="__playwriter"]')]
        for (const element of root.querySelectorAll('*') as any) {
          if (own.length && own.some((node: any) => node.contains(element))) continue
          count++
          const tag = element.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            if (element.checked) checkedCount++
            fieldValueLen += String(element.value ?? '').length
          }
          if (typeof element.className === 'string') classes += element.className.length
          const styleAttr = element.getAttribute('style')
          if (collectStyles && styleAttr !== null && stylesLeft > 0) {
            stylesLeft--
            const base = stylePrefix + styleName(element)
            const n = seenStyles.get(base) ?? 0
            seenStyles.set(base, n + 1)
            styles[n ? `${base}[${n}]` : base] = String(styleAttr).trim().slice(0, 120)
          }
          let mark = (element.hidden ? 1 : 0) + (element.disabled ? 2 : 0) + (styleAttr?.length ?? 0) * 4
          // With no attributes and a zero mark, each step below would still produce zero.
          if (mark || element.hasAttributes()) {
            for (const name of ['aria-checked', 'aria-selected', 'aria-expanded', 'aria-pressed', 'aria-hidden', 'aria-sort', 'aria-current', 'open']) {
              mark = mark * 3 + (element.getAttribute(name)?.length ?? 0)
            }
          }
          marks = (marks * 31 + mark) % 2147483647
          if (element.shadowRoot) {
            shadowText += element.shadowRoot.textContent?.length ?? 0
            visit(element.shadowRoot, collectStyles ? `${stylePrefix}${styleName(element)} shadow > ` : '', collectStyles)
          }
          // A frame from the same site: a click inside it changes its document, not the page's.
          if (tag === 'IFRAME') {
            let inner: any
            try {
              inner = element.contentDocument
            } catch {}
            if (inner?.body) {
              frameText = hashDigitsFolded(String(inner.body.textContent ?? ''), 100000, frameText)
              visit(inner, '', false)
            }
          }
        }
      }
      visit(doc, '', true)
      // The text itself, not only its length: a table sorted by a click has the same text in another order.
      // Digits count as one: a clock or a running timer changes them every second without any action.
      const bodyRaw = String(doc.body?.textContent ?? '')
      const text = hashDigitsFolded(bodyRaw, 400000, 0)
      const signature = `${text}:${count}:${bodyRaw.length}:${checkedCount}:${fieldValueLen}:${classes}:${marks}:${shadowText}:${frameText}`
      // A list that opened right under the focused field (suggestions as you type): Enter often does not pick
      // from it, and agents pressed Enter and got their text run together.
      let suggestions = ''
      if (editable && !active.matches('select')) {
        const field = active.getBoundingClientRect()
        const view = doc.defaultView
        for (const list of doc.querySelectorAll('ul, ol, [role=listbox], [role=menu]') as any) {
          if (!shown(list) || list.contains(active) || !list.children.length) continue
          const box = list.getBoundingClientRect()
          if (box.top < field.bottom - 4 || box.top > field.bottom + 60 || box.left > field.right || box.right < field.left) continue
          if (!/^(absolute|fixed)$/.test(view.getComputedStyle(list).position) && list.getAttribute('role') !== 'listbox') continue
          const items = [...list.children].map((item: any) => clean(item.textContent, 30)).filter(Boolean).slice(0, 5)
          if (items.length) suggestions = `suggestions under the field: ${items.map((item: string) => JSON.stringify(item)).join(', ')}; click one, Enter may not pick it`
          break
        }
      }
      return { url: String(doc.location.href), dialogs, statuses, hasLiveRegion: liveRegions.length > 0, liveRegionBusy, focus, errors, invalid, signature, suggestions, styles }
    },
  })) as PageActionState
}

export function shortUrl(url: string, base: string): string {
  try {
    const parsed = new URL(url)
    const sameSite = new URL(base).host === parsed.host
    // Ids in the path and long queries say nothing to the reader and can be private: keep the words.
    const path = parsed.pathname
      .split('/')
      .map((segment) => (ID_LIKE_SEGMENT.test(segment) ? '…' : segment))
      .join('/')
    const rest = (parsed.search + parsed.hash).length > 30 ? (parsed.search ? '?…' : '#…') : parsed.search + parsed.hash
    const text = sameSite ? path + rest : parsed.host + path
    return text.length > 80 ? `${text.slice(0, 79)}…` : text
  } catch {
    return url.slice(0, 80)
  }
}

export function describeStateChange(before: PageActionState, after: PageActionState): string[] {
  const parts: string[] = []
  if (after.url !== before.url) {
    parts.push(`URL ${shortUrl(before.url, after.url)} → ${shortUrl(after.url, before.url)}`)
  }
  for (const status of after.statuses.filter((text) => !before.statuses.includes(text)).slice(0, 2)) {
    parts.push(`status ${JSON.stringify(status)}`)
  }
  const named = (entry: string) => {
    const [kind, name] = entry.includes(':') ? [entry.slice(0, entry.indexOf(':')), entry.slice(entry.indexOf(':') + 1)] : ['dialog', entry]
    return name ? `${kind} ${JSON.stringify(name)}` : `a ${kind}`
  }
  for (const dialog of after.dialogs.filter((name) => !before.dialogs.includes(name))) {
    parts.push(`${named(dialog)} opened`)
  }
  for (const dialog of before.dialogs.filter((name) => !after.dialogs.includes(name))) {
    parts.push(`${named(dialog)} closed`)
  }
  for (const error of (after.errors ?? []).filter((text) => !(before.errors ?? []).includes(text)).slice(0, 2)) {
    parts.push(`error ${JSON.stringify(error)}`)
  }
  const newlyInvalid = (after.invalid ?? []).filter((name) => !(before.invalid ?? []).includes(name))
  if (newlyInvalid.length) {
    parts.push(`invalid: ${newlyInvalid.slice(0, 3).map((name) => JSON.stringify(name)).join(', ')}`)
  }
  if (after.suggestions && after.suggestions !== before.suggestions) {
    parts.push(after.suggestions)
  }
  if (after.focus && after.focus !== before.focus) {
    parts.push(`focus in ${after.focus}`)
  }
  return parts
}

/** The tallest named list that scrolls inside the page, as a locator, with the attribute its rows carry. */
export async function mainScrollingList(page: Page): Promise<{ list: Locator; key: string } | undefined> {
  const lists = (await evaluateIsolated({ target: page, fn: `(${findScrollingLists.toString()})(document)` })) as ReturnType<typeof findScrollingLists>
  const found = lists.find((list) => list.name)
  if (!found) {
    return undefined
  }
  const start = new RegExp(`^${found.name.split(/\s+/).slice(0, 2).join(' ').slice(0, 24).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`)
  const list = LOCATABLE_REGION_ROLES.has(found.role)
    ? page.getByRole(found.role as Parameters<Page['getByRole']>[0], { name: start }).first()
    : page.getByLabel(start).first()
  return { list, key: found.key }
}

export function formatScrollingLists(lists: ReturnType<typeof findScrollingLists>): string {
  return lists
    .map((list) => {
      const name = list.name ? ` "${list.name}"` : ''
      const count = list.total > list.rows ? `${list.rows} of about ${list.total} rows` : `${list.rows} rows`
      // The start of the name: a list often appends its state ("3 selected") to it.
      // Its first two words: the rest often says what is selected and changes after a click.
      const start = list.name.split(/\s+/).slice(0, 2).join(' ').slice(0, 24).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      const locator = !list.name
        ? 'a row of it'
        : LOCATABLE_REGION_ROLES.has(list.role)
          ? `page.getByRole('${list.role}', { name: /^${start}/ }).first()`
          : `page.getByLabel(/^${start}/).first()`
      return `[scrolls: ${list.role}${name} has ${count} in the page and shows ${list.shown}% of its height. More rows load as it scrolls: await scrollRegion({ locator: ${locator}, by: ${list.atEnd ? '-1500 }) to go up' : '1500 }) to go down'}.${list.pitch && list.height / list.pitch > list.rows * 2 ? ` Its rows are ${list.pitch} px apart, about ${Math.round(list.height / list.pitch)} in all: row n starts (n - 1) × ${list.pitch} px from the top, so await scrollRegion({ locator: ${locator}, to: (n - 1) * ${list.pitch} }) brings it into view.` : ''}${list.key ? ` Track rows by their ${list.key} attribute${list.keyed < list.rows ? ` (${list.keyed} of ${list.rows} rows have it; tracking by it leaves out the others, often dividers or headers)` : ''}.` : ''}${list.flat ? ` Every row has aria-posinset="${list.flat}", so it gives no order: keep rows in screen order.` : ''}${list.key ? ` To open each row and read the pane it fills: await openEachRow({ list: ${list.name ? locator : '<the list>'}, key: '${list.key}', count: 10 }), with --timeout 60000.` : ''}${list.key ? ` To collect rows: await collectRows({ list: ${list.name ? locator : '<the list>'}, key: '${list.key}', count: 100 }).` : ' To collect rows: skill --ref snapshots --section "Collect a list".'}]`
    })
    .join('\n')
}

export async function describeScrollingLists(target: Page | Locator): Promise<string> {
  const lists =
    'goto' in target
      ? await evaluateIsolated({ target, fn: `(${findScrollingLists.toString()})(document)` })
      : await evaluateIsolated({ target: target.first(), fn: findScrollingLists })
  return formatScrollingLists(lists as ReturnType<typeof findScrollingLists>)
}

/**
 * Single isolated-world DOM probe for snapshot(): combines hidden regions, draggables,
 * clickables, load-more, scrolling lists, CSS bars, and optional inline styles into one
 * CDP round trip instead of seven separate evaluations.
 */
export async function probeSnapshotPage(
  page: Page,
  includeInlineStyles: boolean,
): Promise<{ notes: string[]; inlineStyles?: Record<string, string> }> {
  const raw = (await evaluateIsolated({
    target: page,
    fn: `((includeStyles) => {
      const doc = globalThis.document
      const view = globalThis.window
      const findScrollingLists = ${findScrollingLists.toString()}

      // 1. Hidden regions (aria-hidden="true" with visible controls)
      const hiddenRegions = []
      const hiddenControls = 'a[href],button,input,select,textarea,[role=menuitem],[role=option]'
      for (const element of doc.querySelectorAll('[aria-hidden="true"]')) {
        if (hiddenRegions.length >= 3) break
        if (element.parentElement?.closest('[aria-hidden="true"]')) continue
        const inside = [...element.querySelectorAll(hiddenControls)].filter((control) =>
          control.checkVisibility ? control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true,
        )
        if (inside.length < 2) continue
        const box = inside[0].getBoundingClientRect()
        const x = box.left + box.width / 2
        const y = box.top + box.height / 2
        if (box.width < 4 || box.height < 4 || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) continue
        const top = doc.elementFromPoint(x, y)
        if (!top || !element.contains(top)) continue
        const tag = element.tagName.toLowerCase()
        const role = element.getAttribute('role')
        const id = element.id && /^[A-Za-z][\\w-]*$/.test(element.id) ? '#' + element.id : ''
        hiddenRegions.push({ selector: id || tag + (role ? '[role="' + role + '"]' : '') + '[aria-hidden="true"]', controls: inside.length })
      }

      // 2. Draggables without role
      const draggableItems = [...doc.querySelectorAll('[draggable="true"]')].filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && !el.getAttribute('role') && !['A', 'IMG', 'BUTTON'].includes(el.tagName)
      })
      const draggables = {
        count: draggableItems.length,
        texts: draggableItems
          .slice(0, draggableItems.length <= 12 ? 12 : 5)
          .map((el) => String(el.innerText || el.id || '').trim().replace(/\\s+/g, ' ').slice(0, 30)),
      }

      // 3. Clickables without role (cheap text check before closest() / getComputedStyle())
      const clickableOut = []
      let clickableCount = 0
      const parentCursorCache = new WeakMap()
      const getCursor = (node) => {
        let cursor = parentCursorCache.get(node)
        if (cursor === undefined) {
          cursor = view.getComputedStyle(node).cursor
          parentCursorCache.set(node, cursor)
        }
        return cursor
      }
      for (const el of doc.querySelectorAll('div, span, li, td')) {
        if (el.children.length > 1 || el.hasAttribute('role')) continue
        const rawText = el.textContent
        if (!rawText) continue
        const text = rawText.trim().replace(/\\s+/g, ' ')
        if (!text || text.length > 24) continue
        if (el.closest('a[href], button, [role], label, select, input, textarea')) continue
        const style = view.getComputedStyle(el)
        if (style.cursor !== 'pointer' && style.cursor !== 'not-allowed') continue
        if (el.parentElement && el.parentElement.textContent.trim().replace(/\\s+/g, ' ') === text && getCursor(el.parentElement) === style.cursor) continue
        const box = el.getBoundingClientRect()
        if (!box.width || !box.height) continue
        clickableCount++
        const states = []
        if (style.cursor === 'not-allowed') states.push('not-allowed')
        if (Number(style.opacity) < 0.6) states.push('dimmed')
        if (/line-through/.test(style.textDecorationLine)) states.push('struck through')
        if (clickableOut.length < 12) clickableOut.push(states.length ? '"' + text + '" (' + states.join(' ') + ')' : '"' + text + '"')
      }

      // 4. Load-more indicator at bottom of scrolling document
      let loadMore = ''
      const end = doc.scrollingElement?.scrollHeight ?? 0
      if (end >= view.innerHeight * 1.2) {
        for (const el of doc.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')) {
          const box = el.getBoundingClientRect()
          if (!box.height || box.bottom + view.scrollY < end - 600) continue
          loadMore = String(el.getAttribute('aria-label') || el.textContent || 'busy').trim().replace(/\\s+/g, ' ') || 'busy'
          break
        }
      }

      // 5. Scrolling lists
      const scrollingLists = findScrollingLists(doc)

      // 6. CSS bars + optional inline styles in one shared [style] + shadow-root pass
      const cssBars = []
      const inlineStyles = includeStyles ? {} : undefined
      const seenStyles = includeStyles ? new Map() : undefined
      let stylesLeft = 400
      const elName = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/)[0] : '')
      const walkStyles = (root, prefix) => {
        for (const el of root.querySelectorAll('[style]')) {
          const styleAttr = el.getAttribute('style') || ''
          if (includeStyles && stylesLeft > 0) {
            stylesLeft--
            const base = prefix + elName(el)
            const n = seenStyles.get(base) ?? 0
            seenStyles.set(base, n + 1)
            inlineStyles[n ? base + '[' + n + ']' : base] = styleAttr.trim().slice(0, 120)
          }
          if (cssBars.length < 4) {
            const size = /(?:^|;)\\s*(width|height)\\s*:\\s*([\\d.]+%)/.exec(styleAttr)
            if (size && /^(DIV|SPAN|I|B|EM|LI)$/.test(el.tagName) && !el.children.length && !el.textContent.trim() && !el.closest('[role=progressbar],[role=meter],[role=slider],progress,meter')) {
              const box = el.getBoundingClientRect()
              if (box.width && box.height && !(size[1] === 'width' ? box.height > 40 : box.width > 40)) {
                cssBars.push(prefix + elName(el) + ' ' + size[1] + ' ' + size[2])
              }
            }
          }
        }
        if (cssBars.length < 4 || (includeStyles && stylesLeft > 0)) {
          for (const host of root.querySelectorAll('*')) {
            if (host.shadowRoot && (cssBars.length < 4 || (includeStyles && stylesLeft > 0))) {
              walkStyles(host.shadowRoot, prefix + elName(host) + ' shadow > ')
            }
          }
        }
      }
      walkStyles(doc, '')

      return {
        hiddenRegions,
        draggables,
        clickables: { count: clickableCount, out: clickableOut },
        loadMore,
        scrollingLists,
        cssBars,
        inlineStyles,
      }
    })(${JSON.stringify(includeInlineStyles)})`,
  })) as {
    hiddenRegions: Array<{ selector: string; controls: number }>
    draggables: { count: number; texts: string[] }
    clickables: { count: number; out: string[] }
    loadMore: string
    scrollingLists: ReturnType<typeof findScrollingLists>
    cssBars: string[]
    inlineStyles?: Record<string, string>
  }

  const notes: string[] = []
  const hiddenNote = raw.hiddenRegions
    .map(
      (region) =>
        `[visible region not included: the page hides it from the accessibility tree (${region.controls} controls). Read it with getCleanHTML({ locator: page.locator('${region.selector}') })]`,
    )
    .join('\n')
  if (hiddenNote) notes.push(hiddenNote)
  if (raw.draggables.count) {
    const texts = raw.draggables.texts.filter(Boolean)
    notes.push(
      `[${raw.draggables.count} draggable element${raw.draggables.count > 1 ? 's' : ''} without a role ${raw.draggables.count > 1 ? 'are' : 'is'} not in this snapshot${texts.length ? ` (${texts.map((text) => JSON.stringify(text)).join(', ')}${raw.draggables.count > texts.length ? ', …' : ''})` : ''}: page.locator('[draggable="true"]') finds them; drag with locator.dragTo(target), and if that changes nothing, with page.mouse.down() and mouse.move(x, y, { steps: 10 }) to the target, then mouse.up().]`,
    )
  }
  if (raw.clickables.count >= 3) {
    notes.push(
      `[${raw.clickables.count} clickable items without a role are not in this snapshot: ${raw.clickables.out.join(', ')}${raw.clickables.count > raw.clickables.out.length ? ', …' : ''}. Click one with page.getByText('…', { exact: true }).]`,
    )
  }
  if (raw.loadMore) {
    notes.push(
      `[the page ends with "${raw.loadMore.slice(0, 30)}": it loads more as the window scrolls. Scroll with await page.mouse.wheel(0, 3000), wait a moment, and look again for what is not here yet.]`,
    )
  }
  const scrollNote = formatScrollingLists(raw.scrollingLists)
  if (scrollNote) notes.push(scrollNote)
  if (raw.cssBars.length) {
    notes.push(`[bars drawn with CSS, not in the accessibility tree: ${raw.cssBars.join(', ')}. The after-actions line reports when one changes.]`)
  }
  return { notes, inlineStyles: raw.inlineStyles }
}

/**
 * Digit-folded signature of a single frame's document (including cross-origin OOPIFs).
 * Returns undefined if the frame is detached or cannot be evaluated.
 */
export async function captureFrameActionSignature(frame: Frame): Promise<string | undefined> {
  return (await evaluateIsolated({
    target: frame,
    fn: () => {
      const doc = (globalThis as any).document
      if (!doc) return undefined
      const bodyRaw = String(doc.body?.textContent ?? '')
      let textHash = 0
      const end = Math.min(bodyRaw.length, 400000)
      for (let index = 0; index < end; index++) {
        const ch = bodyRaw.charCodeAt(index)
        textHash = (textHash * 31 + (ch >= 48 && ch <= 57 ? 48 : ch)) | 0
      }
      let count = 0
      let checkedCount = 0
      let fieldValueLen = 0
      let classes = 0
      let marks = 0
      for (const element of doc.querySelectorAll('*') as any) {
        count++
        const tag = element.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          if (element.checked) checkedCount++
          fieldValueLen += String(element.value ?? '').length
        }
        if (typeof element.className === 'string') classes += element.className.length
        const styleAttr = element.getAttribute('style')
        let mark = (element.hidden ? 1 : 0) + (element.disabled ? 2 : 0) + (styleAttr?.length ?? 0) * 4
        if (mark || element.hasAttributes()) {
          for (const name of ['aria-checked', 'aria-selected', 'aria-expanded', 'aria-pressed', 'aria-hidden', 'aria-sort', 'aria-current', 'open']) {
            mark = mark * 3 + (element.getAttribute(name)?.length ?? 0)
          }
        }
        marks = (marks * 31 + mark) % 2147483647
      }
      return `${textHash}:${count}:${bodyRaw.length}:${checkedCount}:${fieldValueLen}:${classes}:${marks}`
    },
  }).catch(() => undefined)) as string | undefined
}

export interface SnapshotMutationWatchState {
  version: number
  hasShadowRoot: boolean
  stateFingerprint: string
}

export interface SnapshotMutationWatchRead extends SnapshotMutationWatchState {
  busy: boolean
  inlineStyles?: Record<string, string>
}

/**
 * Installs an isolated-world MutationObserver + capture-phase input/change listener on the current document
 * so repeated snapshot() calls can detect whether the DOM has changed since the last snapshot.
 */
export async function installSnapshotMutationWatch(page: Page): Promise<SnapshotMutationWatchState | undefined> {
  return (await evaluateIsolated({
    target: page,
    fn: () => {
      const g = globalThis as any
      const doc = g.document
      if (!doc) return undefined
      const existing = g.__pwSnapWatch
      if (existing && existing.doc === doc && typeof existing.computeState === 'function') {
        const state = existing.computeState()
        return { version: existing.version as number, ...state }
      }
      if (existing?.observer) {
        try {
          existing.observer.disconnect()
        } catch {}
      }
      const isOwnUi = (node: any): boolean => {
        let cur = node
        while (cur) {
          if (cur.nodeType === 1) {
            if (
              cur.hasAttribute?.('data-playwriter-toolbar') ||
              cur.hasAttribute?.('data-playwriter-overlay') ||
              (typeof cur.id === 'string' && cur.id.startsWith('__playwriter'))
            ) {
              return true
            }
          }
          cur = cur.parentNode || cur.host
        }
        return false
      }
      const nodeIds = new WeakMap<object, number>()
      let nextNodeId = 0
      const getNodeId = (node: any): number => {
        if (!node || typeof node !== 'object') return 0
        let id = nodeIds.get(node)
        if (id === undefined) {
          id = ++nextNodeId
          nodeIds.set(node, id)
        }
        return id
      }
      const computeState = (): { hasShadowRoot: boolean; stateFingerprint: string } => {
        let hasShadowRoot = false
        for (const el of doc.querySelectorAll('*') as any) {
          if (el.shadowRoot && !isOwnUi(el)) {
            hasShadowRoot = true
            break
          }
        }
        const activeId = getNodeId(doc.activeElement)
        let h = 2166136261
        const mix = (n: number) => {
          h = Math.imul(h ^ n, 16777619) >>> 0
        }
        const mixStr = (s: string) => {
          mix(s.length)
          for (let i = 0; i < s.length; i++) {
            mix(s.charCodeAt(i))
          }
        }
        let controlCount = 0
        for (const el of doc.querySelectorAll('input, textarea, select') as any) {
          if (isOwnUi(el)) continue
          controlCount++
          mix(getNodeId(el))
          mixStr(String(el.tagName || ''))
          if (el.tagName === 'SELECT') {
            mix(typeof el.selectedIndex === 'number' ? el.selectedIndex : -1)
            const opts = el.options
            if (opts) {
              mix(opts.length)
              for (let i = 0; i < opts.length; i++) {
                mix(opts[i]?.selected ? 1 : 0)
              }
            }
          } else {
            mix(el.checked ? 1 : 0)
            mix(el.indeterminate ? 1 : 0)
            mixStr(String(el.value ?? ''))
          }
        }
        return {
          hasShadowRoot,
          stateFingerprint: `${activeId}:${controlCount}:${h}`,
        }
      }
      const watch: { doc: any; version: number; observer: any; computeState: typeof computeState } = {
        doc,
        version: 0,
        observer: null,
        computeState,
      }
      const bump = () => {
        watch.version++
      }
      const observer = new g.MutationObserver((records: any[]) => {
        for (const rec of records) {
          if (isOwnUi(rec.target)) continue
          const added = rec.addedNodes
          const removed = rec.removedNodes
          if (
            rec.type === 'childList' &&
            added.length + removed.length > 0 &&
            [...added, ...removed].every((n: any) => isOwnUi(n))
          ) {
            continue
          }
          watch.version++
          return
        }
      })
      observer.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true })
      watch.observer = observer
      doc.addEventListener('input', bump, true)
      doc.addEventListener('change', bump, true)
      g.__pwSnapWatch = watch
      return { version: watch.version, ...computeState() }
    },
  }).catch(() => undefined)) as SnapshotMutationWatchState | undefined
}

/**
 * Reads the isolated-world snapshot mutation counter, busy state, shadow-root presence,
 * activeElement + form-control fingerprint, and optional inline styles.
 * Returns undefined if the watch is not installed on the current document.
 */
export async function readSnapshotMutationWatch(
  page: Page,
  wantInlineStyles: boolean,
): Promise<SnapshotMutationWatchRead | undefined> {
  return (await evaluateIsolated({
    target: page,
    fn: (includeStyles: boolean) => {
      const g = globalThis as any
      const doc = g.document
      const watch = g.__pwSnapWatch
      if (!watch || watch.doc !== doc || typeof watch.computeState !== 'function') return undefined
      const state = watch.computeState()
      const busy = [...doc.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')].some(
        (element: any) => element.getClientRects().length > 0,
      )
      let inlineStyles: Record<string, string> | undefined
      if (includeStyles) {
        inlineStyles = {}
        const seen = new Map<string, number>()
        let left = 400
        const name = (el: any) => {
          const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : ''
          return el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls)
        }
        const walk = (root: any, prefix: string) => {
          for (const el of root.querySelectorAll('[style]')) {
            if (left-- <= 0) return
            const base = prefix + name(el)
            const n = seen.get(base) ?? 0
            seen.set(base, n + 1)
            inlineStyles![n ? `${base}[${n}]` : base] = String(el.getAttribute('style')).trim().slice(0, 120)
          }
          for (const host of root.querySelectorAll('*')) {
            if (host.shadowRoot && left > 0) walk(host.shadowRoot, `${prefix}${name(host)} shadow > `)
          }
        }
        walk(doc, '')
      }
      return { version: watch.version as number, busy, ...state, inlineStyles }
    },
    arg: wantInlineStyles,
  }).catch(() => undefined)) as SnapshotMutationWatchRead | undefined
}
