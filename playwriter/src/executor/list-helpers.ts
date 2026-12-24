/**
 * Scrolling list helpers exposed to the PlaywrightExecutor sandbox.
 */

import type { ElementHandle, Locator, Page } from '@xmorse/playwright-core'
import { sleep } from '../utils.js'
import { scriptActions } from '../missing-control.js'
import { mainScrollingList } from './dom-probes.js'
import { resolveSandboxPage } from './sandbox.js'

export interface ListHelpersDeps {
  elementForRef: (options: { ref: string; page?: Page }) => Promise<ElementHandle>
  onTouchPage: (page: Page) => void
  snapshotScopeWaitMs: number
}

export function createListHelpers(deps: ListHelpersDeps) {
  /**
   * Scroll the region that holds an element. The scroller of a list is often a wrapper above it or a
   * child inside it, and setting scrollTop does not always load more rows: a wheel over it does.
   */
  const scrollRegion = async (options: { locator?: Locator; ref?: string; page?: Page; by?: number; to?: number }) => {
    // to: a position from the top, as for a row far down a long list whose row height is known.
    const absolute = typeof options?.to === 'number' && Number.isFinite(options.to)
    if (!absolute && (typeof options?.by !== 'number' || !Number.isFinite(options.by))) {
      throw new Error('scrollRegion requires by: a number of pixels, negative to scroll up (or to: a position from the top).')
    }
    if (options.locator && !options.ref && (await options.locator.count()) === 0) {
      // A selector that matches nothing must not cost the whole timeout, but a list may still be rendering.
      await options.locator.first().waitFor({ state: 'attached', timeout: deps.snapshotScopeWaitMs }).catch(() => {
        throw new Error(
          `scrollRegion: the locator matched 0 elements (${options.locator}). Take a snapshot to find the list, or pass the ref of a row in it.`,
        )
      })
    }
    const handle = options.ref
      ? await deps.elementForRef({ ref: options.ref, page: options.page })
      : await options.locator?.first().elementHandle()
    if (!handle) {
      throw new Error('scrollRegion requires a locator or a ref of the list, or of an element in it.')
    }
    const targetPage = options.ref ? resolveSandboxPage({ helper: 'scrollRegion', page: options.page }) : options.locator!.page()
    const scroller = (
      await handle.evaluateHandle((start: any) => {
        const view = (globalThis as any).window
        const range = (element: any) => {
          const overflow = view.getComputedStyle(element).overflowY
          return overflow === 'auto' || overflow === 'scroll' ? element.scrollHeight - element.clientHeight : 0
        }
        if (range(start) > 20) {
          return start
        }
        // A list is often a wrapper around its scroller: take the scroller inside that fills most of it.
        let inside: any
        for (const element of [...start.querySelectorAll('*')].slice(0, 3000) as any[]) {
          if (element.clientHeight * 2 >= start.clientHeight && range(element) > 20 && range(element) > (inside ? range(inside) : 0)) {
            inside = element
          }
        }
        if (inside) {
          return inside
        }
        for (let element = start.parentElement; element && element !== view.document.documentElement; element = element.parentElement) {
          if (range(element) > 20) {
            return element
          }
        }
        return view.document.scrollingElement
      })
    ).asElement()
    if (!scroller) {
      throw new Error('scrollRegion: found no scrolling element at, above or inside the locator.')
    }
    if (absolute) {
      options = { ...options, by: options.to! - (await scroller.evaluate((element: any) => element.scrollTop)) }
    }
    const read = () => {
      return scroller.evaluate((element: any) => {
        const view = (globalThis as any).window
        const box = element.getBoundingClientRect()
        const left = Math.max(box.left, 0)
        const top = Math.max(box.top, 0)
        return {
          top: Math.round(element.scrollTop),
          height: element.scrollHeight,
          viewHeight: element.clientHeight,
          // A point inside the part of the scroller that is on screen.
          x: (left + Math.min(box.right, view.innerWidth)) / 2,
          y: (top + Math.min(box.bottom, view.innerHeight)) / 2,
        }
      })
    }
    const before = await read()
    await targetPage.mouse.move(before.x, before.y)
    const by = options.by ?? 0
    await targetPage.mouse.wheel(0, by)
    let after = before
    for (let attempt = 0; attempt < 6; attempt++) {
      await sleep(100)
      after = await read()
      if (after.top !== before.top || after.height !== before.height) {
        break
      }
    }
    const short = absolute && Math.abs(after.top - options.to!) > 2 && after.height - after.viewHeight >= options.to!
    if (short) {
      // A long jump the wheel did not finish: set the position itself.
      await scroller.evaluate((element: any, to: number) => (element.scrollTop = to), options.to!)
      await sleep(150)
      after = await read()
    } else if (after.top === before.top && after.height === before.height) {
      // The wheel went to something else, such as an overlay: scroll the element itself.
      await scroller.evaluate((element: any, distance: number) => element.scrollBy(0, distance), by)
      await sleep(150)
      after = await read()
    }
    return {
      scrolled: after.top !== before.top || after.height !== before.height,
      top: after.top,
      height: after.height,
      viewHeight: after.viewHeight,
      atStart: after.top <= 0,
      atEnd: after.top + after.viewHeight >= after.height - 2,
    }
  }

  // The list a row helper works on and the attribute that tells its rows apart: given, or found.
  const resolveRows = async (helper: string, options: { list?: Locator; page?: Page; key?: string }): Promise<{ listEl: Locator; key: string }> => {
    let { list, key } = options ?? {}
    // No list given: the tallest named list that scrolls inside the page, the one a [scrolls] note names first.
    if (!list && options?.page) {
      // A single-page app draws its list after domcontentloaded: wait for one, up to 15 s.
      let main = await mainScrollingList(options.page)
      for (const started = Date.now(); !main && Date.now() - started < 15_000; ) {
        await sleep(500)
        main = await mainScrollingList(options.page)
      }
      if (!main) {
        throw new Error(`${helper}: the page has no named list that scrolls after 15 s. Take a snapshot to find the list and pass list: a locator of it.`)
      }
      list = main.list
      key ||= main.key || undefined
    }
    if (!list || typeof (list as Locator).count !== 'function') {
      throw new Error(`${helper} requires list: a locator of the list, e.g. ${helper}({ list: state.page.getByRole('listbox').first() }), or page: a page with a named list that scrolls.`)
    }
    if (key !== undefined && (typeof key !== 'string' || !key)) {
      throw new Error(`${helper}: key is the row attribute the [scrolls] note names, e.g. key: 'data-id', or leave it out.`)
    }
    const listEl = list.first()
    if ((await list.count()) === 0) {
      await listEl.waitFor({ state: 'attached', timeout: deps.snapshotScopeWaitMs }).catch(() => {
        throw new Error(`${helper}: the list locator matched 0 elements (${list}). Take a snapshot to find the list.`)
      })
    }
    // No key given for a list passed in: the row attribute the [scrolls] note finds, when the note is about
    // this list. Both must agree, or the helper tracks parts of rows the note does not mean.
    if (!key) {
      const main = await mainScrollingList(listEl.page()).catch(() => undefined)
      const mainHandle = main?.key ? await main.list.elementHandle().catch(() => null) : null
      const sameList = mainHandle ? await listEl.evaluate((node: any, other: any) => node.contains(other) || other.contains(node), mainHandle).catch(() => false) : false
      key = sameList ? main!.key : undefined
    }
    // Else the id or data attribute that most rows carry, each with its own value: the row's own first, then
    // a data attribute inside it. A plain id inside a row is usually on one of its parts.
    key ||= await listEl.evaluate((listNode: any) => {
      let rows: any[] = [...listNode.querySelectorAll('[role=option],[role=row],[role=listitem],[role=treeitem],[role=article],li,tr')]
      rows = rows.filter((row) => !rows.some((other) => other !== row && other.contains(row)))
      if (rows.length < 2) rows = [...listNode.children]
      const sample = rows.slice(0, 60)
      const rank = (name: string) => (name.startsWith('data-') && /(?:id|key)$/i.test(name) ? 0 : name === 'id' ? 1 : 2)
      const pick = (inside: boolean) => {
        const carriers = new Map<string, number>()
        const values = new Map<string, Set<string>>()
        for (const row of sample) {
          const seen = new Set<string>()
          for (const element of inside ? [...row.querySelectorAll('*')].slice(0, 200) : [row]) {
            for (const attribute of element.attributes) {
              const name = attribute.name
              const allowed = inside ? name.startsWith('data-') : name === 'id' || name.startsWith('data-')
              if (!allowed || !attribute.value || attribute.value.length > 80 || seen.has(name)) continue
              seen.add(name)
              carriers.set(name, (carriers.get(name) ?? 0) + 1)
              values.set(name, (values.get(name) ?? new Set()).add(attribute.value))
            }
          }
        }
        return (
          [...carriers]
            .filter(([name, carried]) => carried >= 2 && carried >= sample.length * 0.6 && (values.get(name)?.size ?? 0) >= carried - 1)
            .sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1])[0]?.[0] ?? ''
        )
      }
      return pick(false) || pick(true)
    })
    if (!key) {
      throw new Error(`${helper}: found no attribute that tells the rows apart. Pass key: one, e.g. key: 'data-id'; getCleanHTML of one row shows its attributes.`)
    }
    return { listEl, key }
  }

  // Open each row of a list in screen order and read the pane the click fills. The pane is the region
  // whose text changes after the first click, unless the caller names it.
  const openEachRowInner = async (options: { list?: Locator; page?: Page; key?: string; pane?: Locator; count?: number }) => {
    const { count = 10 } = options ?? {}
    const { listEl, key } = await resolveRows('openEachRow', options ?? {})
    const listPage = listEl.page()
    const landmarks = listPage.locator('[role=main], main, [role=region][aria-label], [role=complementary], [role=document], article')
    // A main region is the pane far more often than a labelled toolbar or side region that also redraws.
    const landmarkRanks = async (): Promise<number[]> =>
      landmarks.evaluateAll((elements: any[]) =>
        elements.map((element) => (element.matches('main, [role=main]') ? 0 : element.matches('[role=document], article') ? 1 : 2)),
      )
    const landmarkTexts = async (): Promise<Array<string | null>> => {
      const listHandle = await listEl.elementHandle()
      return landmarks.evaluateAll(
        (elements: any[], listNode: any) => elements.map((element) => (element.contains(listNode) || listNode.contains(element) ? null : String(element.innerText))),
        listHandle,
      )
    }
    // Changed and then unchanged for a second. Two rows can show the same text: after 4 s a selected row counts.
    const settle = async (read: () => Promise<string>, before: string, row: Locator): Promise<boolean> => {
      let text = before
      for (let i = 0, same = 0; i < 60 && same < 4; i++) {
        await sleep(250)
        const now = await read()
        const changed = now !== before || (i >= 16 && (await row.getAttribute('aria-selected').catch(() => null)) === 'true')
        same = now.trim() && changed && now === text ? same + 1 : 0
        text = now
      }
      return text !== before
    }
    let pane = options.pane
    const readBody = async (): Promise<{ text: string; from: 'body' | 'pane' }> => {
      const body = pane!.locator('[role=document], article').first()
      // The header can come first and hold still while the body is still on its way: give it 3 s more.
      for (let i = 0; i < 12 && !(await body.count()); i++) {
        await sleep(250)
      }
      return (await body.count()) ? { text: (await body.innerText()).trim(), from: 'body' } : { text: (await pane!.innerText()).trim(), from: 'pane' }
    }
    await scrollRegion({ locator: listEl, by: -1_000_000 }).catch(() => {})
    const results: Array<{ id: string; row: string; text: string; from: 'body' | 'pane'; fresh: boolean; check?: string }> = []
    const opened = new Set<string>()
    let step = 300
    for (let round = 0; round < 60 && results.length < count; round++) {
      const ids = [
        ...new Set(
          await listEl.locator(`[${key}]`).evaluateAll(
            (rows: any[], name: string) =>
              rows
                // Only the outermost element with the key is a row: one nested in another is a part of it.
                .filter((row) => row.getBoundingClientRect().height > 0 && !row.parentElement?.closest(`[${name}]`))
                .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
                .map((row) => row.getAttribute(name) as string),
            key,
          ),
        ),
      ].filter((id) => id && !opened.has(id))
      let redrawn = false
      for (const id of ids.slice(0, count - results.length)) {
        const row = listEl.locator(`[${key}=${JSON.stringify(id)}]`).first()
        if (!(await row.count())) {
          redrawn = true
          break
        }
        opened.add(id)
        // The row's own text, to match the pane to it: the list may redraw the row after the click.
        const rowFull = (await row.innerText()).replace(/\s+/g, ' ').trim()
        const rowText = rowFull.slice(0, 80)
        let fresh = false
        if (options.pane) {
          const before = await pane!.innerText()
          await row.click()
          fresh = await settle(() => pane!.innerText(), before, row)
        } else {
          const before = await landmarkTexts()
          await row.click()
          fresh = await settle(async () => JSON.stringify(await landmarkTexts()), JSON.stringify(before), row)
          const after = await landmarkTexts()
          const ranks = await landmarkRanks()
          // A region that changed, of the best kind, then the outermost one: it holds the most text. With no
          // change the row was open already.
          const score = (index: number) => [after[index] !== before[index] ? 0 : 1, ranks[index] ?? 2, -(after[index]?.length ?? 0)]
          let best = -1
          after.forEach((text, index) => {
            if (text === null) return
            const [a, b] = [score(index), best < 0 ? undefined : score(best)]
            if (!b || a[0]! < b[0]! || (a[0] === b[0] && (a[1]! < b[1]! || (a[1] === b[1] && a[2]! < b[2]!)))) {
              best = index
            }
          })
          if (best < 0) {
            throw new Error('openEachRow: found no region outside the list for the pane. Pass pane: a locator of it.')
          }
          // Found again for each row: a pane can replace its body element on each click.
          pane = landmarks.nth(best)
        }
        const read = await readBody()
        // A read that may be wrong says why, so the caller checks those rows and trusts the rest.
        const same = results.findIndex((earlier) => earlier.text === read.text)
        // A repeat whose start the row itself shows, as a preview, is this row's own text.
        const bodyStart = read.text.replace(/\s+/g, ' ').slice(0, 40)
        const shownInRow = bodyStart.length >= 8 && rowFull.includes(bodyStart)
        const check = !fresh
          ? 'the pane did not change after the click'
          : read.from === 'pane'
            ? 'no separate body: the text is the whole pane'
            : same >= 0 && !shownInRow
              ? `same text as results[${same}]`
              : undefined
        results.push({ id, row: rowText, ...read, fresh, ...(check && { check }) })
      }
      if (results.length >= count || redrawn) {
        continue
      }
      const moved = await scrollRegion({ locator: listEl, by: step })
      if (!moved.scrolled && ids.length === 0) {
        break
      }
      // Less than the visible height: a longer jump skips rows the page never drew.
      step = Math.round(moved.viewHeight * 0.7) || step
    }
    // Back at the top, where the rows start, so the caller's next look finds them in order.
    await scrollRegion({ locator: listEl, by: -1_000_000 }).catch(() => {})
    return results
  }

  // Its clicks are its own: the "after your actions" line would only describe the last row it opened.
  const openEachRow = (options: Parameters<typeof openEachRowInner>[0]) =>
    scriptActions.run(async (page) => {
      deps.onTouchPage(page)
    }, () => openEachRowInner(options))

  // Collect the rows of a list that scrolls inside the page, each by the attribute that tells it apart.
  const collectRows = async (options: { list?: Locator; page?: Page; key?: string; count?: number; by?: number }) => {
    const { count = 100 } = options ?? {}
    const { listEl, key } = await resolveRows('collectRows', options ?? {})
    const readRows = (): Promise<Array<[string, string]>> =>
      listEl.locator(`[${key}]`).evaluateAll(
        (rows: any[], name: string) =>
          rows
            // Only the outermost element with the key is a row: one nested in another is a part of it.
                .filter((row) => row.getBoundingClientRect().height > 0 && !row.parentElement?.closest(`[${name}]`))
            .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
            .map((row) => [row.getAttribute(name) as string, String(row.innerText).trim()] as [string, string]),
        key,
      )
    // A history opens at its end and grows upward; a feed grows downward.
    let by = options?.by
    if (by === undefined) {
      const view = await scrollRegion({ locator: listEl, by: 0 })
      by = view.top > (view.height - view.viewHeight) / 2 ? -1500 : 1500
    }
    const texts = new Map<string, string>()
    let order: string[] = []
    for (let round = 0, idle = 0; round < 200 && texts.size < count && idle < 3; round++) {
      const seen = await readRows()
      const added = [...new Set(seen.map(([id]) => id).filter((id) => id && !texts.has(id)))]
      // A row seen half drawn comes back with its whole text.
      for (const [id, text] of seen) {
        if (id && text.length >= (texts.get(id)?.length ?? 0)) texts.set(id, text)
      }
      order = by < 0 ? [...added, ...order] : [...order, ...added]
      idle = added.length ? 0 : idle + 1
      if (texts.size >= count) break
      const before = seen.map(([id]) => id).join()
      await scrollRegion({ locator: listEl, by })
      // Older rows come a moment after the scroll: wait for the rows to change, up to 2 s.
      for (let i = 0; i < 8; i++) {
        await sleep(250)
        if ((await readRows()).map(([id]) => id).join() !== before) break
      }
    }
    const picked = by < 0 ? order.slice(-count) : order.slice(0, count)
    return picked.map((id) => ({ id, text: texts.get(id)! }))
  }

  return {
    scrollRegion,
    resolveRows,
    openEachRowInner,
    openEachRow,
    collectRows,
  }
}
