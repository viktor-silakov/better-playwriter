import { observeToolMethods } from './local-diagnostics.js'
/**
 * A wait for a control by a guessed name runs out the whole timeout. A control the page does not have yet
 * comes with other changes to the page: when nothing on the page changes for a few seconds, or a control of
 * the same role has a name a letter or two away, stop the wait early and list the names the page has.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Locator, Page } from '@xmorse/playwright-core'
import { evaluateIsolated } from './playwright-import.js'
import { SANDBOX_FILENAME } from './process-guard.js'

/** The abort signal of the script that runs now: a stopped call is aborted with it combined. */
export const scriptSignal = new AsyncLocalStorage<AbortSignal>()
type RunWithSignal = <R>(signal: AbortSignal, callback: () => R) => R

/** The running agent script's hook, called before each of its actions and evaluations on a page. */
export const scriptActions = new AsyncLocalStorage<(page: Page, method: string, args?: unknown[], frame?: unknown) => Promise<void | (() => Promise<void>)>>()
/** Calls that change the page, as opposed to reads and waits. */
export const ACTION_METHODS = new Set(['click', 'dblclick', 'fill', 'press', 'pressSequentially', 'type', 'check', 'uncheck', 'setChecked', 'selectOption', 'tap', 'setInputFiles', 'clear', 'dispatchEvent'])
const NOTICED_LOCATOR_METHODS = ['evaluate', 'evaluateAll', 'evaluateHandle', 'dispatchEvent', 'tap', 'setInputFiles', 'clear']
const PAGE_NOTICED_METHODS = ['evaluate', 'evaluateHandle', 'click', 'dblclick', 'fill', 'press', 'type', 'check', 'uncheck', 'selectOption', 'dispatchEvent', 'tap', 'setInputFiles', 'waitForTimeout', 'goto']
const PAGE_PATCHED = Symbol.for('better-playwriter.pageActionNotice')
const ENTER_PATCHED = Symbol.for('better-playwriter.enterNotice')
/** Keyboards whose last press was a select-all shortcut, so the next typing is meant to replace the field's text. */
const selectAllPressed = new WeakSet<object>()
const SELECT_ALL_KEY = /^(Control|Meta|ControlOrMeta)\+a$/i

/** A press of Enter, alone or with modifiers: in a field it can send the field's form. */
const ENTER_KEY = /(^|\+)(Numpad)?Enter$/

/** The line of agent code that made a call, from a stack taken when the call started. */
function agentLine(stack: string | undefined): string {
  return stack?.match(new RegExp(SANDBOX_FILENAME.replace(/\./g, '\\.') + ':(\\d+):'))?.[1] ?? ''
}

/** Tells the running script's hook; what the hook returns runs after the call, such as a note on a wait. */
export async function notifyAction(page: Page | null | undefined, method: string, args?: unknown[], frame?: unknown): Promise<void | (() => Promise<void>)> {
  const hook = scriptActions.getStore()
  if (hook && page) {
    return await hook(page, method, args, frame).catch(() => undefined)
  }
}

/** Runs what the hook returned once the call succeeded; a failed call did not do what the hook watches for. */
async function afterSuccess<T>(call: Promise<T> | T, after: void | (() => Promise<void>)): Promise<T> {
  const result = await call
  if (after) await after().catch(() => {})
  return result
}

/**
 * Scrolls so that a drag's source and target are both on screen; a mouse drag cannot reach a target out of view.
 * When they are too far apart for one screen and the source is an HTML5 draggable, the page's drag events are the
 * way to drop it: returns 'events' then.
 */
async function bringIntoOneView(source: Locator, target: Locator): Promise<'native' | 'events'> {
  const sourceHandle = await source.elementHandle({ timeout: 5000 })
  const targetHandle = await target.elementHandle({ timeout: 5000 })
  if (!sourceHandle || !targetHandle) return 'native'
  try {
    return (await sourceHandle.evaluate(
      (src: any, dst: any) => {
        const view = src.ownerDocument.defaultView
        const a = src.getBoundingClientRect()
        const b = dst.getBoundingClientRect()
        const top = Math.min(a.top, b.top)
        const bottom = Math.max(a.bottom, b.bottom)
        // A fixed or sticky bar along the top or bottom of the window (a header) takes the mouse over an end
        // under it: the part of the window between such bars is what a drag can use.
        const doc = src.ownerDocument
        // Several points across the window: a small fixed badge at one of them is not a bar.
        const barAt = (y: number, lowest: boolean) => {
          let best: any = null
          for (const share of [0.1, 0.3, 0.5, 0.7, 0.9]) {
            let bar: any = null
            for (let node = doc.elementFromPoint(view.innerWidth * share, y); node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
              if (/^(fixed|sticky)$/.test(view.getComputedStyle(node).position)) bar = node
            }
            if (!bar || bar.contains(src) || bar.contains(dst)) continue
            const rect = bar.getBoundingClientRect()
            if (rect.width < view.innerWidth / 2 || rect.height >= view.innerHeight * 0.4) continue
            if (!best || (lowest ? rect.bottom > best.bottom : rect.top < best.top)) best = rect
          }
          return best
        }
        // Bars stack (an announcement strip over a nav bar): look again just past each one found.
        let safeTop = 0
        let safeBottom = view.innerHeight
        for (let i = 0; i < 4; i++) {
          const bar = barAt(safeTop + 1, true)
          if (!bar || bar.top > safeTop + 1 || bar.bottom <= safeTop) break
          safeTop = bar.bottom
        }
        for (let i = 0; i < 4; i++) {
          const bar = barAt(safeBottom - 2, false)
          if (!bar || bar.bottom < safeBottom - 1 || bar.top >= safeBottom) break
          safeBottom = bar.top
        }
        if (safeBottom - safeTop < view.innerHeight * 0.3) {
          safeTop = 0
          safeBottom = view.innerHeight
        }
        if (top >= safeTop && bottom <= safeBottom) return 'native'
        // The nearest box that scrolls and holds both, else the page.
        let box: any = src.parentElement
        while (box && !(box.scrollHeight > box.clientHeight + 1 && /(auto|scroll)/.test(view.getComputedStyle(box).overflowY) && box.contains(dst))) box = box.parentElement
        box = box ?? src.ownerDocument.scrollingElement
        const page = box === src.ownerDocument.scrollingElement
        const height = page ? safeBottom - safeTop : box.clientHeight
        if (bottom - top > height - 20) {
          const draggable = src.closest('[draggable="true"]')
          return draggable ? 'events' : 'native'
        }
        box.scrollBy(0, (top + bottom) / 2 - (page ? (safeTop + safeBottom) / 2 : box.getBoundingClientRect().top + height / 2))
        return 'native'
      },
      targetHandle,
    )) as 'native' | 'events'
  } finally {
    await sourceHandle.dispose().catch(() => {})
    await targetHandle.dispose().catch(() => {})
  }
}

/** Drops an HTML5 draggable on a target with the page's own drag events and one DataTransfer. */
async function dragByEvents(source: Locator, target: Locator): Promise<void> {
  const targetHandle = await target.elementHandle({ timeout: 5000 })
  try {
    await source.evaluate((src: any, dst: any) => {
      const from = src.closest('[draggable="true"]') ?? src
      const win = src.ownerDocument.defaultView
      const data = new win.DataTransfer()
      const rect = dst.getBoundingClientRect()
      const fire = (el: any, type: string) =>
        el.dispatchEvent(new win.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }))
      fire(from, 'dragstart')
      fire(dst, 'dragenter')
      fire(dst, 'dragover')
      fire(dst, 'drop')
      fire(from, 'dragend')
    }, targetHandle)
  } finally {
    await targetHandle?.dispose().catch(() => {})
  }
}

/** Lets go of a mouse button a failed drag or press left down; the tool's own call, not one of the agent's. */
export async function releaseMouse(page: Page): Promise<void> {
  await scriptActions.exit(() => page.mouse.up()).catch(() => {})
}

/** Tell the running script's hook about page.click(), page.evaluate() and the like. */
export function installPageActionNotice(page: Page): void {
  const proto = Object.getPrototypeOf(page)
  if (!proto || proto[PAGE_PATCHED]) {
    return
  }
  proto[PAGE_PATCHED] = true
  // waitForURL() waited for the load event, which a page with ads or a stalled file never sends, after the
  // address had long matched. The address and a parsed document are what an agent waits for.
  const waitForURL = proto.waitForURL
  if (typeof waitForURL === 'function') {
    proto.waitForURL = async function (this: Page, url: unknown, options?: { waitUntil?: string; timeout?: number }) {
      const result = await waitForURL.call(this, url, options?.waitUntil ? options : { ...options, waitUntil: 'domcontentloaded' })
      // A single-page app changes its address before it draws the new view: a read right after the wait got the
      // old view's rows. Wait until the page stops changing for a moment, 1.5 s at most.
      await evaluateIsolated({
        target: this,
        fn: () =>
          new Promise<void>((resolve) => {
            const doc = (globalThis as any).document
            let quiet: ReturnType<typeof setTimeout>
            const done = () => {
              observer.disconnect()
              clearTimeout(quiet)
              clearTimeout(limit)
              resolve()
            }
            const observer = new (globalThis as any).MutationObserver(() => {
              clearTimeout(quiet)
              quiet = setTimeout(done, 300)
            })
            observer.observe(doc, { subtree: true, childList: true, characterData: true })
            quiet = setTimeout(done, 300)
            const limit = setTimeout(done, 1500)
          }),
      }).catch(() => {})
      return result
    }
  }
  // A page restored from the back-forward cache sends no load event: goBack() waited out its timeout
  // after the page was already back. Return when it commits, then give it a moment to draw.
  for (const method of ['goBack', 'goForward']) {
    const original = proto[method]
    if (typeof original !== 'function') continue
    proto[method] = async function (this: Page, options?: { waitUntil?: string; timeout?: number }) {
      if (options?.waitUntil) return original.call(this, options)
      const response = await original.call(this, { ...options, waitUntil: 'commit' })
      await this.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {})
      return response
    }
  }
  // Typing into a field that keeps its value (a date picker, a masked input): the agent read on as if it had worked.
  const keyboardProto = (page as any).keyboard ? Object.getPrototypeOf((page as any).keyboard) : undefined
  if (keyboardProto && !keyboardProto[PAGE_PATCHED]) {
    keyboardProto[PAGE_PATCHED] = true
    for (const method of ['type', 'insertText']) {
      const original = keyboardProto[method]
      if (typeof original !== 'function') continue
      keyboardProto[method] = async function (this: any, text: string, ...rest: any[]) {
        const owner = this._page as Page | undefined
        const selected = selectAllPressed.delete(this)
        // The focused field (by its place among the fields, no mark left on the page) and how much text all
        // fields hold: a code input moves focus to its next box after each key, and drops keys typed too fast.
        const read = () =>
          owner
            ? evaluateIsolated({
                target: owner,
                fn: () => {
                  let doc = (globalThis as any).document
                  let el = doc.activeElement
                  // Focus inside a same-origin frame (a rich text editor): read the frame's focused element.
                  while (el && /^I?FRAME$/.test(el.tagName)) {
                    let inner = null
                    try {
                      inner = el.contentDocument
                    } catch {}
                    if (!inner) break
                    doc = inner
                    el = doc.activeElement
                  }
                  if (el && (el.isContentEditable || doc.designMode === 'on') && !('value' in el)) {
                    return { at: -2, total: 0, max: 0, field: `EDITABLE|${el.getAttribute('aria-label') || el.id || ''}|${String(el.innerText ?? '').replace(/\n$/, '')}` }
                  }
                  const fields = [...doc.querySelectorAll('input, textarea')]
                  const at = fields.indexOf(el)
                  const total = fields.reduce((sum: number, field: any) => sum + String(field.value ?? '').length, 0)
                  const max = at >= 0 && el.maxLength > 0 ? el.maxLength : 0
                  if (at < 0 || el.readOnly) return { at, total, max, field: '' }
                  return { at, total, max, field: `${el.tagName}|${el.name || el.id || el.placeholder || ''}|${el.value}` }
                },
              }).catch(() => null)
            : Promise.resolve(null)
        const before = text ? await read() : null
        const result = await original.call(this, text, ...rest)
        if (before && (before.at >= 0 || before.at === -2) && owner) {
          const after = await read()
          // A field that already held exactly what was typed (a retry, a one-character box) did not ignore it.
          const held = before.field.split('|').slice(2).join('|')
          if (after && after.at === before.at && before.field && after.field === before.field && held !== text && !held.endsWith(text)) {
            await notifyAction(owner, 'typingIgnored', [before.field.split('|')[1] || before.field.split('|')[0]])
          } else if (selected && after && after.at === before.at && before.field) {
            // Typed next to the old text after a select-all: Control+a moves to the line start on macOS.
            const old = before.field.split('|').slice(2).join('|')
            const now = after.field.split('|').slice(2).join('|')
            if (old && (now === old + text || now === text + old)) await notifyAction(owner, 'typedAppended', [old.slice(0, 40), now.slice(0, 60)])
          } else if (after && !/[\n\t]/.test(text)) {
            // Fewer characters than keys, and the text is not in the field: keys were dropped (a code box that
            // moves focus, a field that takes one character), not typed over a selection.
            const took = after.total - before.total
            const kept = after.at === before.at && after.field.split('|').slice(2).join('|').includes(text)
            if (took > 0 && took < text.length && !kept) await notifyAction(owner, 'typingLost', [String(text.length), String(took)])
          }
        }
        return result
      }
    }
  }
  // Enter in a field sends its form when no popup takes the key: a dialog opened later covered the next click,
  // and nothing said which step had sent the form.
  const originalPress = keyboardProto?.press
  if (keyboardProto && typeof originalPress === 'function' && !keyboardProto[ENTER_PATCHED]) {
    keyboardProto[ENTER_PATCHED] = true
    keyboardProto.press = async function (this: any, key: string, ...rest: any[]) {
      const owner = this._page as Page | undefined
      if (typeof key === 'string' && SELECT_ALL_KEY.test(key)) selectAllPressed.add(this)
      else selectAllPressed.delete(this)
      if (!owner || typeof key !== 'string' || !ENTER_KEY.test(key)) return originalPress.call(this, key, ...rest)
      const line = agentLine(new Error().stack)
      const after = await notifyAction(owner, 'enterKey', [line])
      return afterSuccess(originalPress.call(this, key, ...rest), after)
    }
  }
  // Raw mouse moves and presses: a drag done by hand can leave Chrome in a drag that blocks later input.
  const mouseProto = (page as any).mouse ? Object.getPrototypeOf((page as any).mouse) : undefined
  if (mouseProto && !mouseProto[PAGE_PATCHED]) {
    mouseProto[PAGE_PATCHED] = true
    for (const method of ['down', 'up']) {
      const original = mouseProto[method]
      if (typeof original !== 'function') continue
      mouseProto[method] = async function (this: any, ...args: any[]) {
        const result = await original.apply(this, args)
        const owner = this._page as Page | undefined
        if (owner) await notifyAction(owner, 'rawMouse')
        return result
      }
    }
  }
  const dragAndDrop = proto.dragAndDrop
  if (typeof dragAndDrop === 'function') {
    proto.dragAndDrop = async function (this: Page, ...args: any[]) {
      try {
        return await dragAndDrop.apply(this, args)
      } catch (error) {
        await releaseMouse(this)
        throw error
      }
    }
  }
  for (const method of PAGE_NOTICED_METHODS) {
    const original = proto[method]
    if (typeof original !== 'function') {
      continue
    }
    proto[method] = async function (this: Page, ...args: any[]) {
      const after = await notifyAction(this, method, args)
      if (method === 'waitForTimeout') {
        try {
          return await original.apply(this, args)
        } finally {
          if (after) {
            await after().catch(() => {})
          }
        }
      }
      const result = await original.apply(this, args)
      if (after) {
        await after().catch(() => {})
      }
      return result
    }
  }
  observeToolMethods(proto)
}

const CONTROL_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'combobox',
  'textbox',
  'searchbox',
])
export const MISSING_CONTROL_FIRST_LOOK_MS = 2000
export const MISSING_CONTROL_QUIET_MS = 3000
const MISSING_CONTROL_LOOK_EVERY_MS = 1000
const PATCHED = Symbol.for('better-playwriter.missingControlStop')
const DIAGNOSTIC_EVALUATE_TIMEOUT_MS = 500
/** Unpatched Locator.prototype.evaluate saved before installMissingControlStop wraps it. */
const rawLocatorEvaluates = new WeakMap<object, (...args: any[]) => Promise<any>>()

function evaluateDiagnostic<R = unknown>(
  target: Locator,
  fn: (...args: any[]) => R,
  arg?: unknown,
  timeout = DIAGNOSTIC_EVALUATE_TIMEOUT_MS,
): Promise<R> {
  const proto = Object.getPrototypeOf(target)
  const raw = (proto && rawLocatorEvaluates.get(proto)) || target.evaluate
  return raw.call(target, fn, arg, { timeout }) as Promise<R>
}
// Calls that wait for their element. Reads are in it: a read of a missing element waits as long as a click.
const STOPPED_METHODS = [
  'waitFor',
  'click',
  'dblclick',
  'fill',
  'press',
  'pressSequentially',
  'type',
  'hover',
  'check',
  'uncheck',
  'setChecked',
  'selectOption',
  'focus',
  'getAttribute',
  'innerText',
  'textContent',
  'innerHTML',
  'inputValue',
  // locator(sel).evaluate((el) => el.remove()).catch(() => {}) on an overlay that is not there waited out the
  // whole action timeout, 15 s a call, on pages that show it only sometimes.
  'evaluate',
] as const

export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]!
}

/** The role and name of a locator such as getByRole('button', { name: /^New mail$/ }); literal when the name is a plain one. */
export function askedControl(locatorText: string): { role: string; name: string; literal?: string } | undefined {
  const match = /^getByRole\('([a-z]+)', \{ name: (?:'((?:[^'\\]|\\.)*)'|\/((?:[^/\\]|\\.)+)\/[a-z]*)(?:, exact: (?:true|false))? \}\)(?:\.first\(\))?$/.exec(
    locatorText,
  )
  if (!match || !CONTROL_ROLES.has(match[1]!)) {
    return undefined
  }
  if (match[2] !== undefined) {
    const name = match[2].replace(/\\(.)/g, '$1')
    return { role: match[1]!, name, literal: name }
  }
  const pattern = match[3]!
  const plain = pattern.replace(/^\^/, '').replace(/\$$/, '')
  return { role: match[1]!, name: `/${pattern}/`, literal: /[.*+?()[\]{}|\\^$]/.test(plain) ? undefined : plain }
}

/** A name on the page that is the asked one with a letter or two changed, not a different number. */
export function nearName(asked: string, names: string[]): string | undefined {
  const wanted = asked.trim().toLowerCase().replace(/\s+/g, ' ')
  if (wanted.length < 4) {
    return undefined
  }
  const limit = wanted.length >= 8 ? 2 : 1
  for (const name of names) {
    const seen = name.trim().toLowerCase().replace(/\s+/g, ' ')
    if (Math.abs(seen.length - wanted.length) > limit) {
      continue
    }
    // Names that differ only in their digits are different items, not a typo.
    if (/\d/.test(seen + wanted) && seen.replace(/\d/g, '') === wanted.replace(/\d/g, '')) {
      continue
    }
    if (editDistance(wanted, seen) <= limit) {
      return name.trim()
    }
  }
  return undefined
}

type Look = { count: number; signature: string; names: string[]; roleCount: number; loading?: boolean }

/** The frame the lookup runs in: a locator inside an iframe waits there, not in the top document. */
function lookupFrame(locator: Locator): any {
  return (locator as any)._frame ?? locator.page().mainFrame()
}

/** The frame an action lands in: a frameLocator() locator belongs to its parent frame but acts inside the iframe. */
function actionFrame(locator: Locator): unknown {
  return /enter-frame/.test(String((locator as any)._selector ?? '')) ? 'child frame' : lookupFrame(locator)
}

/** The visible names of a role, as the error lists them. */
async function roleNames(locator: Locator, role: string): Promise<string[]> {
  const names = await lookupFrame(locator)
    .getByRole(role)
    .evaluateAll((elements: any[]) => {
      return elements
        .filter((element) => (element.checkVisibility ? element.checkVisibility() : true))
        .map((element) => {
          // A field's name comes from its label or placeholder, never from what was typed into it: listing
          // a value as a name sent agents to getByRole('textbox', { name: '<the value>' }).
          const labelledBy = element.getAttribute('aria-labelledby')
          const byId = labelledBy ? element.ownerDocument.getElementById(labelledBy.split(/\s+/)[0])?.innerText : ''
          const field = /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName)
          // textContent, not innerText: CSS text-transform changes innerText ("BOOST") but not the name ("Boost").
          const name = element.getAttribute('aria-label') || byId || (field ? element.labels?.[0]?.textContent || element.placeholder : element.textContent) || element.title || ''
          // A cut name ends with "…": shown whole, its start read as the full name and getByRole missed.
          const whole = String(name).trim().replace(/\s+/g, ' ')
          return whole.length > 60 ? `${whole.slice(0, 60)}…` : whole
        })
        .filter(Boolean)
    })
  return [...new Set(names as string[])]
}

/**
 * Self-contained browser-side snapshot used by `look()` via `evaluateIsolated`.
 * Must not reference any module-level helpers, imports, or outer variables because
 * it is serialized with `fn.toString()` into the page's isolated world.
 */
export function computeLookSnapshot(): { signature: string; loading: boolean } {
  const doc = (globalThis as any).document
  // A visible loading indicator ("Wait for it…" with a spinner) means the page is on its way, even while its
  // elements and text hold still: a button renamed when the load ends was stopped as missing.
  const shown = (element: any) => element.checkVisibility?.() !== false && element.getBoundingClientRect().width > 0
  // Only what the page declares: class names such as "loading" stay on many pages for good.
  const busy = [...doc.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')].slice(0, 40)

  const hashFoldedText = (text: string, maxChars: number, seed: number): number => {
    let h = seed | 0
    const limit = Math.min(text.length, maxChars)
    for (let i = 0; i < limit; i++) {
      const code = text.charCodeAt(i)
      // Fold ASCII digits 0-9 to '0' so a live clock or countdown timer does not look like page progress
      const folded = code >= 48 && code <= 57 ? 48 : code
      h = (Math.imul(h, 31) + folded) | 0
    }
    return h >>> 0
  }

  const MAX_ELEMENTS = 4000
  const all = doc.getElementsByTagName('*')
  const step = all.length > MAX_ELEMENTS ? Math.ceil(all.length / MAX_ELEMENTS) : 1
  let stateHash = 0
  let shadowCount = 0
  let shadowTextHash = 0
  const stateAttrs = [
    'aria-disabled',
    'aria-hidden',
    'aria-expanded',
    'aria-checked',
    'aria-selected',
    'aria-busy',
    'aria-invalid',
    'aria-current',
    'style',
  ]

  for (let i = 0; i < all.length; i += step) {
    const el = all[i] as any
    let mark = (el.hidden ? 1 : 0) | (el.disabled ? 2 : 0) | (el.readOnly ? 4 : 0) | (el.open ? 8 : 0)
    if (typeof el.hasAttributes === 'function' ? el.hasAttributes() : true) {
      for (const attr of stateAttrs) {
        const val = typeof el.getAttribute === 'function' ? el.getAttribute(attr) : null
        if (val !== null) {
          mark = (Math.imul(mark, 33) + hashFoldedText(String(val), 80, attr.charCodeAt(5) || 7)) | 0
        }
      }
    }
    stateHash = (Math.imul(stateHash, 31) + mark + i) | 0
    if (el.shadowRoot) {
      const sEls = typeof el.shadowRoot.querySelectorAll === 'function' ? el.shadowRoot.querySelectorAll('*').length : 0
      shadowCount += sEls
      shadowTextHash = hashFoldedText(String(el.shadowRoot.textContent ?? ''), 20_000, shadowTextHash)
    }
  }

  const bodyText = String(doc.body?.textContent ?? '')
  const textHash = hashFoldedText(bodyText, 200_000, 0)

  return {
    signature: `${all.length}:${bodyText.length}:${textHash}:${stateHash >>> 0}:${shadowCount}:${shadowTextHash}`,
    loading: busy.some(shown),
  }
}

/**
 * One look at a missing element. The names of its role are read on each look only when a near name is to be
 * found; otherwise a count of the role is enough until the error is thrown.
 */
async function look(locator: Locator, role: string | undefined, wantNames: boolean): Promise<Look> {
  // The tool's own looks are not actions of agent code.
  return scriptActions.exit(async () => {
    const count = await locator.count()
    if (count > 0) {
      return { count, signature: '', names: [], roleCount: 0 }
    }
    const frame = lookupFrame(locator)
    // Track element count, digit-folded text hash, control/ARIA state, and open shadow roots so SPA
    // transitions without tag-count or length changes still register, while ticking clocks settle.
    const { signature, loading } = await evaluateIsolated({
      target: frame,
      fn: computeLookSnapshot,
    })
    if (!role) {
      return { count, signature, names: [], roleCount: 0, loading }
    }
    if (wantNames) {
      const names = await roleNames(locator, role)
      return { count, signature, names, roleCount: names.length, loading }
    }
    return { count, signature, names: [], roleCount: await frame.getByRole(role).count(), loading }
  })
}

const PRESENT_ROLES = ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'tab', 'menuitem', 'option']

/** The named controls of the locator's frame, for an error whose role guess found nothing: a link taken for a button. */
async function presentControls(locator: Locator): Promise<string> {
  const frame = lookupFrame(locator)
  const found: string[] = []
  for (const role of PRESENT_ROLES) {
    if (found.length >= 10) break
    const names = await roleNames(locator, role).catch(() => [] as string[])
    found.push(...names.slice(0, 10 - found.length).map((name) => `${role} "${name}"`))
  }
  if (!found.length) return ''
  const where = frame === frame.page().mainFrame() ? 'The page' : 'This frame'
  return `${where} has ${found.join(', ')}. `
}

function listNames(role: string, names: string[], asked: string): string {
  const words = asked.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  const close = (name: string) => words.some((word) => name.toLowerCase().includes(word))
  const sorted = [...names].sort((a, b) => Number(close(b)) - Number(close(a)))
  return `The page has ${names.length} named ${role} elements: ${sorted.slice(0, 12).map((name) => `"${name}"`).join(', ')}${names.length > 12 ? ', …' : ''}.`
}

/** Calls that need the pointer on the element: they wait for nothing to lie over it. */
const POINTER_METHODS = new Set(['click', 'dblclick', 'check', 'uncheck', 'setChecked', 'hover'])

/** What lies over the middle of an element in view, described for the error; '' when nothing does. */
function coveringElement(el: any): string {
  const doc = el.ownerDocument
  const view = doc.defaultView
  const rect = el.getBoundingClientRect()
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  if (!rect.width || !rect.height || x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) return ''
  const root = el.getRootNode()
  const hit = (typeof root.elementFromPoint === 'function' ? root : doc).elementFromPoint(x, y)
  if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return ''
  // A label wrapped around the target, or a pseudo-checkbox drawn over it, takes the click for it.
  if (hit.closest('label') && (hit.closest('label').contains(el) || hit.closest('label').control === el)) return ''
  const describe = (box: any) => {
    const role = box.getAttribute('role') || box.tagName.toLowerCase()
    const name = (box.getAttribute('aria-label') || box.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 50)
    return name ? `${role} "${name}"` : `${role}${box.className && typeof box.className === 'string' ? '.' + box.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`
  }
  // A part of the same widget drawn over the target (a select's input over its placeholder): close the widget
  // has nothing to close; the agent should act on the widget itself.
  for (let ancestor = el.parentElement, level = 0; ancestor && ancestor !== doc.body && ancestor !== doc.documentElement && level < 3; ancestor = ancestor.parentElement, level++) {
    if (ancestor.contains(hit)) return `${describe(hit)}, a part of the same control: click the control itself (its combobox or textbox, or its ref from a snapshot)`
  }
  // The outermost fixed box over the page (an overlay, an ad, a consent wall), as a selector to remove it by.
  let overlay: any
  for (let node = hit; node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
    if (/^(fixed|sticky)$/.test(view.getComputedStyle(node).position)) overlay = node
  }
  // Its root: a wrapper that holds nothing else on screen. Removing only the inner box left the wrapper (a
  // consent tool's root) to come back over the page.
  while (overlay && overlay.parentElement && overlay.parentElement !== doc.body && overlay.parentElement !== doc.documentElement && [...overlay.parentElement.children].every((child: any) => child === overlay || child.getClientRects().length === 0)) {
    overlay = overlay.parentElement
  }
  const selectorOf = (node: any) => (node.id ? `#${node.id}` : `${node.tagName.toLowerCase()}${typeof node.className === 'string' && node.className.trim() ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`)
  // Its own close control first, in its frame too (ads draw theirs in an iframe): removing an overlay can
  // leave the page marked aria-hidden or break what the overlay was for.
  const label = (node: any) => String(node.getAttribute('aria-label') || node.textContent || node.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 40)
  // A close control told apart in any language: one that shows no letters or digits (×, ✕, an icon), else the
  // control nearest the box's top right corner, where pages put it.
  const findClose = (root: any) => {
    const controls = [...root.querySelectorAll('button, [role=button], a, [aria-label]')].filter((node: any) => node.getClientRects().length > 0)
    const symbol = controls.find((node: any) => !/[\p{L}\p{N}]/u.test(String(node.textContent || '')))
    if (symbol) return symbol
    const win = root.defaultView ?? root.ownerDocument?.defaultView
    const area = root.nodeType === 9 ? { top: 0, right: win.innerWidth, height: win.innerHeight } : root.getBoundingClientRect()
    let best: any
    let bestDistance = Infinity
    for (const node of controls as any[]) {
      const box = node.getBoundingClientRect()
      if (box.top > area.top + area.height * 0.25) continue
      const distance = Math.hypot(area.right - box.right, box.top - area.top)
      if (distance < bestDistance) {
        best = node
        bestDistance = distance
      }
    }
    return best
  }
  let closer = ''
  if (overlay) {
    const own = findClose(overlay)
    const frame = own ? null : overlay.querySelector('iframe')
    let inner: any
    try {
      inner = frame?.contentDocument && findClose(frame.contentDocument)
    } catch {}
    const frameLocator = frame ? `page.frameLocator(${JSON.stringify(selectorOf(overlay) + ' iframe')})` : ''
    closer = own
      ? label(own) ? `its button "${label(own)}"` : `its close control ${JSON.stringify(selectorOf(own))}`
      : inner && label(inner)
        ? `its button "${label(inner)}", inside its frame: ${frameLocator}.getByRole('button', { name: ${JSON.stringify(label(inner))} })`
        : frame
          ? `its close control inside its frame ${frameLocator}, if it has one (take a snapshot of that frame; a frame from another site may have none: then remove it: await page.locator(${JSON.stringify(selectorOf(overlay))}).evaluate((el) => el.remove()))`
          : ''
  }
  const removable = closer
    ? `; close it with ${closer}`
    : overlay
      ? `; if it has no close control, remove it: await page.locator(${JSON.stringify(selectorOf(overlay))}).evaluate((el) => el.remove())`
      : ''
  const dialogs = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'
  const box = hit.closest(dialogs)
  if (box) return describe(box) + removable
  // The backdrop of a modal takes the click: name the modal the agent has to close.
  const modal = [...doc.querySelectorAll(dialogs)].find((el: any) => el.getBoundingClientRect().width > 0 && view.getComputedStyle(el).visibility !== 'hidden')
  return (modal ? `${describe(hit)}, the backdrop of ${describe(modal)}` : describe(hit)) + removable
}

/**
 * A full-page overlay (an ad between pages, a popup) that marked the rest of the page aria-hidden="true": role
 * queries then see only the overlay's controls, and the names an error lists are the overlay's. '' when none.
 */
/**
 * How to close a full-page overlay: a close control in it, or in its frame (ads draw theirs in an iframe, where
 * a page locator does not reach). Runs in the page on the overlay element.
 */
function overlayCloser(overlay: any, selector: string): string {
  const nameOf = (el: any) => String(el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 40)
  // A close control told apart in any language: one that shows no letters or digits (×, ✕, an icon), else the
  // control nearest the box's top right corner, where pages put it.
  const findClose = (root: any) => {
    const controls = [...root.querySelectorAll('button, [role=button], a, [aria-label]')].filter((node: any) => node.getClientRects().length > 0)
    const symbol = controls.find((node: any) => !/[\p{L}\p{N}]/u.test(String(node.textContent || '')))
    if (symbol) return symbol
    const win = root.defaultView ?? root.ownerDocument?.defaultView
    const area = root.nodeType === 9 ? { top: 0, right: win.innerWidth, height: win.innerHeight } : root.getBoundingClientRect()
    let best: any
    let bestDistance = Infinity
    for (const node of controls as any[]) {
      const box = node.getBoundingClientRect()
      if (box.top > area.top + area.height * 0.25) continue
      const distance = Math.hypot(area.right - box.right, box.top - area.top)
      if (distance < bestDistance) {
        best = node
        bestDistance = distance
      }
    }
    return best
  }
  const find = findClose
  const own = find(overlay)
  if (own && nameOf(own)) return `its button "${nameOf(own)}": page.locator(${JSON.stringify(selector)}).getByRole('button', { name: ${JSON.stringify(nameOf(own))} })`
  if (own) return `its close control: page.locator(${JSON.stringify(selector)}).locator(${JSON.stringify(own.tagName.toLowerCase() + (own.id ? '#' + own.id : ''))}).first()`
  const frame = overlay.querySelector('iframe')
  if (!frame) return ''
  const frameSelector = JSON.stringify(`${selector} iframe`)
  let inner: any
  try {
    inner = frame.contentDocument && find(frame.contentDocument)
  } catch {}
  return inner && nameOf(inner)
    ? `its button "${nameOf(inner)}", inside its frame: page.frameLocator(${frameSelector}).getByRole('button', { name: ${JSON.stringify(nameOf(inner))} })`
    : `its close control inside its frame page.frameLocator(${frameSelector}), if it has one (take a snapshot of that frame; a frame from another site may have none: then remove it with page.locator(${JSON.stringify(selector)}).evaluate((el) => el.remove()))`
}

async function pageVeil(locator: Locator): Promise<string> {
  const found = await evaluateIsolated({
    target: lookupFrame(locator),
    fn: () => {
      const doc = (globalThis as any).document
      const view = doc.defaultView
      let overlay: any = null
      for (let node = doc.elementFromPoint(view.innerWidth / 2, view.innerHeight / 2); node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
        if (/^(fixed|absolute)$/.test(view.getComputedStyle(node).position)) overlay = node
      }
      if (!overlay) return null
      const box = overlay.getBoundingClientRect()
      if (box.width * box.height < 0.5 * view.innerWidth * view.innerHeight) return null
      const veiled = [...doc.querySelectorAll('[aria-hidden="true"]')].filter((el: any) => {
        if (el.contains(overlay) || el.parentElement?.closest('[aria-hidden="true"]')) return false
        const rect = el.getBoundingClientRect()
        return rect.width * rect.height >= 0.25 * view.innerWidth * view.innerHeight && el.querySelectorAll('a[href], button, input, select, textarea').length >= 3
      })
      if (!veiled.length) return null
      const selectorOf = (node: any) =>
        node.id ? `#${node.id}` : `${node.tagName.toLowerCase()}${typeof node.className === 'string' && node.className.trim() ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`
      return { overlay: selectorOf(overlay), veiled: veiled.slice(0, 3).map(selectorOf) }
    },
  }).catch(() => null)
  if (!found) return ''
  const closer = await closerOf(locator, found.overlay)
  return `Most of the page (${found.veiled.join(', ')}) is under aria-hidden="true", set by the overlay ${found.overlay} over it (an ad or popup between pages): role queries see only the overlay's controls. Close it with ${closer || "its close button, or keyboard.press('Escape')"}, or load the page again: await page.goto(page.url().split('#')[0]). `
}

async function closerOf(locator: Locator, selector: string): Promise<string> {
  return (await evaluateDiagnostic(lookupFrame(locator).locator(selector).first(), overlayCloser, selector, 1500).catch(() => '')) as string
}

/** Calls that type into a field: they wait for it to be editable. */
const EDIT_METHODS = new Set(['fill', 'pressSequentially', 'type', 'clear'])
const OTHER_ROLES = ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'option', 'textbox', 'combobox', 'heading']
const FIELD_ROLES = ['textbox', 'combobox', 'searchbox', 'spinbutton', 'slider']

/**
 * The same element by another way: a "Logout" asked as a link that the page has as a button, or a field
 * whose name comes from a placeholder that getByLabel does not read. Agents guess these and wait twice.
 */
async function otherWaysToFind(locator: Locator, asked: { role: string; literal?: string } | undefined): Promise<string> {
  const frame = lookupFrame(locator)
  const count = (candidate: Locator) => candidate.count().catch(() => 0) as Promise<number>
  if (asked?.literal) {
    const name = asked.literal
    const roles = OTHER_ROLES.filter((role) => role !== asked.role)
    const counts = await Promise.all(roles.map((role) => count(frame.getByRole(role as Parameters<Page['getByRole']>[0], { name, exact: true }))))
    const found = roles.filter((_, index) => counts[index]! > 0)
    if (found.length) {
      return `The page has ${found.map((role) => `${role} "${name}"`).join(' and ')}: use getByRole('${found[0]}', { name: ${JSON.stringify(name)} }). `
    }
    // The same words under another role and in other letter case ("edit" asked as a link, the page has button
    // "Edit"): the exact check above misses both at once, and the wait ran its whole course.
    const sameWords = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'i')
    const caseCounts = await Promise.all(roles.map((role) => count(frame.getByRole(role as Parameters<Page['getByRole']>[0], { name: sameWords }))))
    const caseFound = roles.filter((_, index) => caseCounts[index]! > 0)
    if (caseFound.length) {
      return `The page has ${caseFound[0]} named ${sameWords} (other letter case): use getByRole('${caseFound[0]}', { name: ${sameWords} }). `
    }
    // Shown in capitals by CSS (text-transform) while the name itself is not: a case-sensitive pattern misses it.
    const anyCase = new RegExp(name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'i')
    if (await count(frame.getByRole(asked.role as Parameters<Page['getByRole']>[0], { name: anyCase }))) {
      return `getByRole('${asked.role}', { name: ${anyCase} }) finds it: its name is in other letter case than shown (CSS text-transform), so match it without case. `
    }
    // There but hidden: a wizard's Next appears when the field above is valid or loses focus.
    const hidden = await count(frame.getByRole(asked.role as Parameters<Page['getByRole']>[0], { name, exact: true, includeHidden: true }))
    if (hidden) {
      // An open modal dialog hides everything outside it from role queries.
      const modal = await evaluateIsolated({
        target: frame,
        fn: () => {
          const doc = (globalThis as any).document
          const open = [...doc.querySelectorAll('dialog, [aria-modal="true"]')].find((el: any) => (el.tagName === 'DIALOG' ? el.matches(':modal') : el.checkVisibility?.() !== false))
          if (!open) return null
          const labelled = open.getAttribute('aria-labelledby')
          const title = open.getAttribute('aria-label') || (labelled && doc.getElementById(labelled.split(/\s+/)[0])?.textContent) || open.querySelector('h1, h2, h3, h4')?.textContent || ''
          return String(title).trim().replace(/\s+/g, ' ').slice(0, 60)
        },
      }).catch(() => null)
      if (modal !== null) {
        return `The page has ${asked.role} "${name}", but an open dialog${modal ? ` "${modal}"` : ''} hides the rest of the page from role queries: close it first (its close button, or keyboard.press('Escape')). `
      }
      // On screen, but under aria-hidden="true": a full-page overlay (an ad between pages, a popup) marks the rest
      // of the page so while it is open. Role queries skip it; a hint about the field above sent agents astray.
      const veiled = await evaluateDiagnostic(
        frame.getByRole(asked.role as Parameters<Page['getByRole']>[0], { name, exact: true, includeHidden: true }).first(),
        (el: any) => {
          const doc = el.ownerDocument
          const view = doc.defaultView
          if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return null
          let hidden: any = null
          for (let node = el; node && node !== doc.documentElement; node = node.parentElement) {
            if (node.getAttribute('aria-hidden') === 'true') hidden = node
          }
          if (!hidden) return null
          const selectorOf = (node: any) =>
            node.id ? `#${node.id}` : `${node.tagName.toLowerCase()}${typeof node.className === 'string' && node.className.trim() ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`
          let overlay: any = null
          for (let node = doc.elementFromPoint(view.innerWidth / 2, view.innerHeight / 2); node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
            if (/^(fixed|absolute)$/.test(view.getComputedStyle(node).position)) overlay = node
          }
          if (overlay && hidden.contains(overlay)) overlay = null
          return { hidden: selectorOf(hidden), overlay: overlay ? selectorOf(overlay) : '' }
        },
        undefined,
        2000,
      ).catch(() => null)
      if (veiled) {
        const closer = veiled.overlay ? await closerOf(locator, veiled.overlay) : ''
        return veiled.overlay
          ? `The page has ${asked.role} "${name}" on screen, but aria-hidden="true" on ${veiled.hidden} hides it from role queries: the overlay ${veiled.overlay} over the page set it (an ad or popup between pages). Close the overlay with ${closer || "its close button, or keyboard.press('Escape')"}, or load the page again: await page.goto(page.url().split('#')[0]). `
          : `The page has ${asked.role} "${name}" on screen, but aria-hidden="true" on ${veiled.hidden} hides it from role queries: something open over the page may have set it; close it, or use a CSS or text locator. `
      }
      return `The page has ${asked.role} "${name}" but it is hidden: it may appear once a field above is valid or loses focus (press Tab), or after another step. `
    }
    // A clickable element without a role Playwright knows (an <a> without href, a div with a handler).
    const byText = await count(frame.getByText(name, { exact: true }))
    if (byText) {
      return `getByText(${JSON.stringify(name)}, { exact: true }) finds ${byText === 1 ? 'one element' : `${byText} elements`}: it has no role getByRole knows, so use that or a ref from a snapshot. `
    }
    return ''
  }
  const label = /^getByLabel\('((?:[^'\\]|\\.)*)'(?:, \{ exact: (?:true|false) \})?\)(?:\.first\(\))?$/.exec(String(locator))?.[1]?.replace(/\\(.)/g, '$1')
  if (label) {
    const counts = await Promise.all(FIELD_ROLES.map((role) => count(frame.getByRole(role as Parameters<Page['getByRole']>[0], { name: label }))))
    const role = FIELD_ROLES.find((_, index) => counts[index]! > 0)
    if (role) {
      return `getByRole('${role}', { name: ${JSON.stringify(label)} }) finds it: its name does not come from a <label>. `
    }
    if (await count(frame.getByPlaceholder(label))) {
      return `getByPlaceholder(${JSON.stringify(label)}) finds it. `
    }
    // The label text is there but tied to no field: a snapshot shows the field as (no name, after "<label>").
    if (await count(frame.getByText(label, { exact: true }))) {
      return `The text ${JSON.stringify(label)} is on the page but is not linked to a field. In a snapshot the field shows as (no name, after ${JSON.stringify(label)}): act on its ref. `
    }
  }
  return ''
}

/** Reads of an element's content: what they wait for may be a result the page draws later. */
/** Text inside the open shadow roots under an element (style and script left out), one string per root. */
function shadowTexts(element: any, max: number): string[] {
  const found: string[] = []
  const visit = (root: any) => {
    for (const node of root.querySelectorAll('*')) {
      if (found.length >= max) return
      const shadow = node.shadowRoot
      if (!shadow) continue
      const walker = shadow.ownerDocument.createTreeWalker(shadow, 4)
      const parts: string[] = []
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const parent = text.parentElement
        if (parent && /^(STYLE|SCRIPT|TEMPLATE)$/.test(parent.tagName)) continue
        // A nested root is read on its own visit.
        if (text.getRootNode() !== shadow) continue
        const part = String(text.textContent).trim()
        if (part) parts.push(part)
      }
      const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
      if (joined) found.push(`${node.tagName.toLowerCase()}: ${joined.slice(0, 80)}`)
      visit(shadow)
    }
  }
  if (element.shadowRoot) visit({ querySelectorAll: () => [element] })
  visit(element)
  return found
}

const READ_METHODS = new Set(['textContent', 'innerText', 'innerHTML', 'getAttribute', 'inputValue'])
/** A read this soon after an action on its page waits for the page to stop changing, at most READ_SETTLE_MAX_MS. */
const READ_SETTLE_AFTER_ACTION_MS = 1500
const READ_SETTLE_MAX_MS = 1000

/** Resolves once the document has not changed for 250 ms, or after max ms. Runs in the page. */
function waitForQuietDom(max: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const doc = (globalThis as any).document
    let quiet: ReturnType<typeof setTimeout>
    const done = () => {
      observer.disconnect()
      clearTimeout(quiet)
      clearTimeout(limit)
      resolve()
    }
    const observer = new (globalThis as any).MutationObserver(() => {
      clearTimeout(quiet)
      quiet = setTimeout(done, 250)
    })
    observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true })
    quiet = setTimeout(done, 250)
    const limit = setTimeout(done, max)
  })
}

/** A visible loading indicator keeps a missing element "on its way" for at most this long. */
const MISSING_CONTROL_LOADING_MAX_MS = 15000
/** A text wait that ends faster than this right after an action is checked for text that was there before. */
const STALE_TEXT_WAIT_MS = 400
/** The page's text when an action began, to tell a new result from text that was already there. */
const textBeforeAction = new WeakMap<object, { text: string; at: number }>()

function rememberPageText(page: Page): void {
  // Sent before the action's own commands, so it reads the page as it was.
  evaluateIsolated({
    target: page,
    fn: () => String((globalThis as any).document.body?.textContent ?? ''),
  })
    .then((text) => textBeforeAction.set(page, { text: String(text).slice(0, 300000), at: Date.now() }))
    .catch(() => {})
}

async function checkStaleTextWait(locator: Locator, readText: Locator['textContent']): Promise<void> {
  const page = locator.page()
  const before = textBeforeAction.get(page)
  if (!before || Date.now() - before.at > 10000) return
  const [matched, now] = await scriptActions.exit(() =>
    Promise.all([
      readText.call(locator.first(), { timeout: 1000 }),
      evaluateIsolated({
        target: page,
        fn: () => String((globalThis as any).document.body?.textContent ?? ''),
      }),
    ]),
  )
  const text = String(matched ?? '').trim().replace(/\s+/g, ' ')
  if (text.length < 2 || text.length > 200) return
  const occurrences = (haystack: string) => haystack.replace(/\s+/g, ' ').split(text).length - 1
  const earlier = occurrences(before.text)
  if (earlier > 0 && occurrences(now) <= earlier) await notifyAction(page, 'staleTextWait', [String(locator), text.slice(0, 80)])
}

/** A read with a timeout of its own at least this long waits it out, without an early stop... */
const READ_OWN_TIMEOUT_MS = 10000
/** ...when an action on its page came at most this long before: a result after a click or a timer. */
const READ_AFTER_ACTION_MS = 30000
const lastPageAction = new WeakMap<object, number>()
const settledPageAction = new WeakMap<object, number>()

/** Requests of each page that are still loading, with when they started. */
const pendingRequests = new WeakMap<Page, Map<unknown, number>>()
/** A request open longer than this is a long poll or a stream, not a reply on its way. */
const PENDING_REQUEST_MAX_MS = 20_000

export function trackRequests(page: Page): Map<unknown, number> {
  let pending = pendingRequests.get(page)
  if (!pending) {
    const map = new Map<unknown, number>()
    pending = map
    pendingRequests.set(page, map)
    const done = (request: unknown) => map.delete(request)
    page.on('request', (request) => {
      if (['fetch', 'xhr', 'document', 'script'].includes(request.resourceType())) map.set(request, Date.now())
    })
    page.on('requestfinished', done)
    page.on('requestfailed', done)
  }
  return pending
}

/** Whether a reply the page asked for is still on its way: the content it brings may be what the call waits for. */
function waitingForReply(page: Page | undefined): boolean {
  if (!page) return false
  const now = Date.now()
  for (const started of trackRequests(page).values()) {
    if (now - started < PENDING_REQUEST_MAX_MS) return true
  }
  return false
}

function stopEarly(
  locator: Locator,
  call: Promise<unknown>,
  asked: { role: string; name: string; literal?: string } | undefined,
  method: string,
  abort: () => void,
  forced = false,
  wanted?: unknown,
): Promise<unknown> {
  let page: Page | undefined
  try {
    page = locator.page()
    trackRequests(page)
  } catch {}
  let settled = false
  call.then(
    () => (settled = true),
    () => (settled = true),
  )
  const started = Date.now()
  // The names first, then the abort: an aborted call rejects at once and would win the race with its bare
  // "stopped" message before this explanation is ready.
  const stop = async (reason: string, seenNames: string[]) => {
    const names = asked && seenNames.length === 0 ? await scriptActions.exit(() => roleNames(locator, asked.role)).catch(() => []) : seenNames
    const elsewhere = await scriptActions.exit(() => otherWaysToFind(locator, asked)).catch(() => '')
    const veil = /aria-hidden/.test(elsewhere) ? '' : await scriptActions.exit(() => pageVeil(locator)).catch(() => '')
    // Nothing of the guessed role: name what is there instead.
    const present = !elsewhere && (!asked || names.length === 0) ? await scriptActions.exit(() => presentControls(locator)).catch(() => '') : ''
    // A field that getByRole cannot see (an editable div) is often found by its label.
    const byLabel = asked
      ? await scriptActions
          .exit(async () => {
            const label = asked.literal ?? new RegExp(asked.name.slice(1, asked.name.lastIndexOf('/')))
            return lookupFrame(locator).getByLabel(label).count() as Promise<number>
          })
          .catch(() => 0)
      : 0
    if (settled) {
      return undefined
    }
    // It came while the explanation was gathered (a button renamed when a load ended): keep waiting.
    if ((await scriptActions.exit(() => locator.count()).catch(() => 0)) > 0) {
      return undefined
    }
    call.catch(() => {})
    abort()
    const seconds = Math.round((Date.now() - started) / 1000)
    if (!asked) {
      return new Error(
        `locator.${method}: Nothing matches ${String(locator)} after ${seconds} s. ${reason} ${veil}${elsewhere}${present}${READ_METHODS.has(method) ? 'For content the page draws later (a result after a timer), wait for it first with locator.waitFor({ timeout }): that wait is not cut short. ' : ''}Take a snapshot to find the element; a row of a list that scrolls inside the page comes back with scrollRegion({ locator, by }).`,
      )
    }
    return new Error(
      `locator.${method}: No ${asked.role} named ${asked.name} after ${seconds} s. ${reason} ${veil}${elsewhere}${names.length ? listNames(asked.role, names, asked.name) : present} ${byLabel ? `page.getByLabel(${asked.literal ? JSON.stringify(asked.literal) : asked.name}) finds ${byLabel === 1 ? 'one element' : `${byLabel} elements`}: use it, or its ref from a snapshot. ` : ''}Use one of these names, or take a snapshot. To wait for a ${asked.role} that comes later, use page.waitForSelector('role=${asked.role}[name="..."]'). Locator: ${String(locator)}`,
    )
  }
  const watch = (async () => {
    await new Promise((resolve) => setTimeout(resolve, MISSING_CONTROL_FIRST_LOOK_MS))
    let previous: { signature: string; near?: string; since: number } | undefined
    let lockedSince: number | undefined
    let looks = 0
    let coveredBy: string | undefined
    let coveredSince = 0
    while (!settled) {
      const seen = await look(locator, asked?.role, Boolean(asked?.literal)).catch(() => undefined)
      if (settled) {
        break
      }
      if (seen && seen.count > 0 && EDIT_METHODS.has(method)) {
        // The field is there but does not take typing: fill() would retry until its timeout.
        const locked = await scriptActions
          .exit(() =>
            evaluateDiagnostic(locator.first(), (el: any) => (el.readOnly ? 'read-only' : el.disabled || el.getAttribute('aria-disabled') === 'true' ? 'disabled' : '')),
          )
          .catch(() => '')
        if (settled) break
        if (!locked) {
          lockedSince = undefined
        } else if (Date.now() - (lockedSince ??= Date.now()) >= MISSING_CONTROL_QUIET_MS) {
          call.catch(() => {})
          abort()
          throw new Error(
            `locator.${method}: ${String(locator)} is ${locked} and stayed so for ${Math.round(MISSING_CONTROL_QUIET_MS / 1000)} s. ${locked === 'read-only' ? 'Some pages unlock a field when it gets focus: click it first, then fill. ' : 'Something on the page enables it, often a choice made earlier in the form. '}Check its state with locator.isEditable().`,
          )
        }
        previous = undefined
      } else if (seen && seen.count > 0 && method === 'selectOption' && wanted !== undefined) {
        // A select that has none of the asked options: selectOption would wait out its timeout for them.
        const missing = await scriptActions
          .exit(() =>
            evaluateDiagnostic(
              locator.first(),
              (el: any, asked: any) => {
                if (!el.options) return null
                const list = Array.isArray(asked) ? asked : [asked]
                const options = [...el.options].map((option: any) => ({ label: option.label.trim(), value: option.value }))
                const found = (item: any) =>
                  typeof item === 'string'
                    ? options.some((option) => option.value === item || option.label === item)
                    : typeof item === 'object' && item
                      ? options.some((option, index) => (item.value === undefined || option.value === item.value) && (item.label === undefined || option.label === item.label) && (item.index === undefined || index === item.index))
                      : true
                return list.filter((item) => !found(item)).length ? options.slice(0, 15).map((option) => option.label || option.value) : null
              },
              wanted,
            ),
          )
          .catch(() => null)
        if (settled) break
        if (!missing) {
          lockedSince = undefined
        } else if (Date.now() - (lockedSince ??= Date.now()) >= MISSING_CONTROL_QUIET_MS) {
          call.catch(() => {})
          abort()
          throw new Error(`locator.selectOption: ${String(locator)} has no option ${JSON.stringify(wanted)}. Its options: ${missing.map((label: string) => JSON.stringify(label)).join(', ')}.`)
        }
        previous = undefined
      } else if (seen && seen.count > 0 && POINTER_METHODS.has(method) && !forced) {
        // Another element lies over the target, often a dialog left open: click() would retry until its timeout.
        const cover = await scriptActions.exit(() => evaluateDiagnostic(locator.first(), coveringElement)).catch(() => '')
        if (settled) break
        if (!cover || cover !== coveredBy) {
          coveredBy = cover || undefined
          coveredSince = Date.now()
        } else if (Date.now() - coveredSince >= MISSING_CONTROL_QUIET_MS) {
          call.catch(() => {})
          abort()
          throw new Error(
            `locator.${method}: ${String(locator)} is covered by ${cover} and stayed so for ${Math.round(MISSING_CONTROL_QUIET_MS / 1000)} s.${/a part of the same control/.test(cover) ? '' : " Close or finish what covers it first (its close button, or keyboard.press('Escape')), or scroll the target clear of it."}`,
          )
        }
        previous = undefined
      } else if (!seen || seen.count > 0) {
        previous = undefined
      } else {
        // The name exists under another role (a "Logout" button asked as a link): the guess is wrong, whatever
        // the page is still loading.
        if (asked?.literal && looks++ < 3) {
          const elsewhere = await scriptActions.exit(() => otherWaysToFind(locator, asked)).catch(() => '')
          if (settled) break
          if ((/^The page has /.test(elsewhere) && !/ but it is hidden/.test(elsewhere)) || /letter case than shown/.test(elsewhere)) {
            const error = await stop('', seen.names)
            if (!error) break
            throw error
          }
        }
        const near = asked?.literal ? nearName(asked.literal, seen.names) : undefined
        // Seen twice in a row: not a control that is about to be renamed or replaced.
        if (near && previous?.near === near) {
          const error = await stop(`The page has ${asked!.role} "${near}", a letter or two away.`, seen.names)
          if (!error) break
          throw error
        }
        // A reply the page asked for and still waits for can bring the element.
        const loading = seen.loading && Date.now() - started < MISSING_CONTROL_LOADING_MAX_MS
        const since = previous && previous.signature === seen.signature && !waitingForReply(page) && !loading ? previous.since : Date.now()
        // No element of the asked role at all: a page still loading may add it, so wait twice as long for that.
        if (asked && seen.roleCount === 0 && Date.now() - since >= 2 * MISSING_CONTROL_QUIET_MS) {
          const error = await stop(`The page has no ${asked.role} at all and has not changed for ${Math.round((2 * MISSING_CONTROL_QUIET_MS) / 1000)} s.`, seen.names)
          if (!error) break
          throw error
        }
        if (Date.now() - since >= MISSING_CONTROL_QUIET_MS && (!asked || seen.roleCount > 0)) {
          const error = await stop(`The page has not changed for ${Math.round(MISSING_CONTROL_QUIET_MS / 1000)} s, so it is not on its way.`, seen.names)
          if (!error) break
          throw error
        }
        previous = { signature: seen.signature, near, since }
      }
      await new Promise((resolve) => setTimeout(resolve, MISSING_CONTROL_LOOK_EVERY_MS))
    }
    return call
  })()
  return Promise.race([call, watch])
}

/**
 * Patch the calls of a Locator class that wait for their element. Calls that end within 2 s are not touched.
 * A stopped call is aborted, so an action never runs later in the background. waitFor stops only for a
 * control found by role and name; actions and reads stop for any locator.
 */
export function installMissingControlStop(locator: Locator, runWithSignal: RunWithSignal): void {
  const proto = Object.getPrototypeOf(locator)
  if (!proto || proto[PATCHED]) {
    return
  }
  proto[PATCHED] = true
  // A diagnostic samples the match at wait completion. Only an agent's own read waits for DOM quiet.
  const readText: Locator['textContent'] = proto.textContent
  if (typeof proto.evaluate === 'function') {
    rawLocatorEvaluates.set(proto, proto.evaluate)
  }
  for (const method of STOPPED_METHODS) {
    const original = proto[method]
    if (typeof original !== 'function') {
      continue
    }
    proto[method] = function (this: Locator, ...args: any[]) {
      if (method === 'waitFor' && (args[0]?.state === 'hidden' || args[0]?.state === 'detached')) {
        return original.apply(this, args)
      }
      const asked = askedControl(String(this))
      const enterStack = method === 'press' && ENTER_KEY.test(String(args[0])) ? (new Error().stack ?? '') : undefined
      if (method === 'press') {
        if (SELECT_ALL_KEY.test(String(args[0]))) selectAllPressed.add(this.page().keyboard)
        else selectAllPressed.delete(this.page().keyboard)
      }
      // A wait may be for content that comes later while the page holds still, such as a new row: only a
      // control is not on its way then. An action or a read of anything missing from a still page cannot succeed.
      if (!asked && method === 'waitFor') {
        // A text wait right after an action that matched text already there (instructions that quote the result):
        // it returned at once with nothing new. Say so.
        const started = Date.now()
        const textual = /getByText|hasText|text=|has-text/.test(String(this))
        return original.apply(this, args).then(async (result: unknown) => {
          if (textual && Date.now() - started < STALE_TEXT_WAIT_MS) await checkStaleTextWait(this, readText).catch(() => {})
          return result
        })
      }
      // A read given a long timeout of its own is a wait for content that comes later (a result after a timer):
      // the agent asked to wait, so do not cut it short.
      // Only right after an action on the page: a guessed selector on a page that holds still still stops early.
      const readOptions = method === 'getAttribute' ? args[1] : args[0]
      if (READ_METHODS.has(method) && typeof readOptions?.timeout === 'number' && readOptions.timeout >= READ_OWN_TIMEOUT_MS && Date.now() - (lastPageAction.get(this.page()) ?? 0) < READ_AFTER_ACTION_MS) {
        return original.apply(this, args)
      }
      const run = () => {
        if ((method === 'pressSequentially' || method === 'type') && typeof args[0] === 'string' && args[0]) {
          // Typing into a field that keeps its value (a date picker, a masked input): say so. Text next to the old
          // text counts only after a select-all: an append on purpose (End, then typing) is no slip.
          const selected = selectAllPressed.delete(this.page().keyboard)
          const read = async () => {
            if ((await scriptActions.exit(() => this.count()).catch(() => 0)) === 0) return null
            return scriptActions.exit(() => evaluateDiagnostic(this.first(), (el: any) => ('value' in el ? String(el.value) : null))).catch(() => null)
          }
          return read().then((before) =>
            runStopped().then(async (result) => {
              const after = before !== null ? await read() : null
              if (before !== null && after === before && before !== args[0] && !before.endsWith(args[0])) await notifyAction(this.page(), 'typingIgnored', [String(this)])
              // Typed after the old text rather than over it: select-all does not reach some inputs.
              else if (selected && before && after && after.length === before.length + args[0].length && (after === before + args[0] || after === args[0] + before)) await notifyAction(this.page(), 'typedAppended', [before.slice(0, 40), after.slice(0, 60)])
              return result
            }),
          )
        }
        if (enterStack !== undefined) {
          return notifyAction(this.page(), 'enterKey', [agentLine(enterStack), lookupFrame(this)]).then((after) => afterSuccess(runStopped(), after))
        }
        if (method === 'fill' && typeof args[0] === 'string' && args[0]) {
          return runStopped().then(async (result) => {
            const value = await scriptActions.exit(() => evaluateDiagnostic(this.first(), (el: any) => ('value' in el ? String(el.value) : null))).catch(() => null)
            // Checked again when the call ends: a date picker often takes the value back on blur.
            await notifyAction(this.page(), value === '' ? 'fillHadNoEffect' : 'filled', [String(this), this])
            return result
          })
        }
        if (READ_METHODS.has(method)) {
          // A read right after a click got the page before it changed (a re-sorted table, a new view): let the
          // page stop changing first, 1 s at most, once per action. Its value is kept for the error note if a later step fails.
          const page = this.page()
          const actionAt = lastPageAction.get(page) ?? 0
          const sinceAction = Date.now() - actionAt
          const needsSettle = actionAt > 0 && sinceAction < READ_SETTLE_AFTER_ACTION_MS && settledPageAction.get(page) !== actionAt
          const settle = needsSettle
            ? evaluateIsolated({ target: page, fn: waitForQuietDom, arg: READ_SETTLE_MAX_MS })
                .then(() => {
                  if (lastPageAction.get(page) === actionAt) settledPageAction.set(page, actionAt)
                })
                .catch(() => {})
            : Promise.resolve()
          return settle.then(() => runStopped()).then(async (value) => {
            notifyAction(this.page(), 'readValue', [String(this), method, value]).catch(() => {})
            // innerText and textContent leave out text inside shadow roots: a greeting or a counter drawn in one
            // looked missing, and agents spent a call finding it.
            if ((method === 'innerText' || method === 'textContent') && typeof value === 'string') {
              const hidden = await scriptActions.exit(() => evaluateDiagnostic(this.first(), shadowTexts, 4)).catch(() => [] as string[])
              const missing = hidden.filter((text) => !value.includes(text))
              if (missing.length) await notifyAction(this.page(), 'shadowText', [String(this), method, missing]).catch(() => {})
            }
            return value
          })
        }
        return runStopped()
      }
      const runStopped = () => {
        const own = new AbortController()
        const outer = scriptSignal.getStore()
        const signal = outer ? AbortSignal.any([outer, own.signal]) : own.signal
        const call = runWithSignal(signal, () => original.apply(this, args)) as Promise<unknown>
        const forced = args.some((arg) => arg && typeof arg === 'object' && arg.force === true)
        const stopped = stopEarly(this, call, asked, method, () => own.abort(new Error('stopped: missing control')), forced, method === 'selectOption' ? args[0] : undefined)
        // An action that went through: a read with a long timeout right after it waits for its result.
        if (/^(click|dblclick|press|check|uncheck|setChecked|selectOption|fill)$/.test(method)) {
          stopped.then(() => {
            const page = this.page()
            lastPageAction.set(page, Math.max(Date.now(), (lastPageAction.get(page) ?? 0) + 1))
          }, () => {})
        }
        return stopped
      }
      if (/^(click|dblclick|press|check|uncheck|setChecked|selectOption|fill)$/.test(method)) rememberPageText(this.page())
      return ACTION_METHODS.has(method) ? notifyAction(this.page(), method, undefined, actionFrame(this)).then((after) => afterSuccess(run(), after)) : run()
    }
  }
  // A read of every match that matched nothing returns [] without a word: a guessed class name looked like an
  // empty page. Say so in the result.
  for (const method of ['allInnerTexts', 'allTextContents']) {
    const original = proto[method]
    if (typeof original !== 'function') continue
    proto[method] = async function (this: Locator, ...args: any[]) {
      const result = await original.apply(this, args)
      if (Array.isArray(result) && result.length === 0) await notifyAction(this.page(), 'emptyRead', [String(this), method])
      else notifyAction(this.page(), 'readValue', [String(this), method, result]).catch(() => {})
      return result
    }
  }
  const waitForDragEnd = async (end: Locator, timeout?: number) => {
    if (await scriptActions.exit(() => end.count()).catch(() => 1)) return
    const own = new AbortController()
    const outer = scriptSignal.getStore()
    const signal = outer ? AbortSignal.any([outer, own.signal]) : own.signal
    const call = runWithSignal(signal, () => scriptActions.exit(() => end.first().elementHandle({ timeout }).then((handle) => handle?.dispose()))) as Promise<unknown>
    await stopEarly(end, call, askedControl(String(end)), 'dragTo', () => own.abort(new Error('stopped: missing control')))
  }
  // A drag that failed half way (its target covered, or a timeout) leaves the mouse button down and Chrome in a
  // drag: the tab then takes no keys and Playwright skips the press of every later click. Let go of it.
  const dragTo = proto.dragTo
  if (typeof dragTo === 'function') {
    proto.dragTo = async function (this: Locator, ...args: any[]) {
      try {
        // A drop target out of view when the drag starts was missed on long lists: the drag did nothing.
        const target = args[0] as Locator | undefined
        // An end the page does not have waited out the whole timeout: stop as early as a click would.
        await waitForDragEnd(this, args[1]?.timeout)
        if (target && typeof target.count === 'function') await waitForDragEnd(target, args[1]?.timeout)
        if (target && typeof target.elementHandle === 'function') {
          const plan = await scriptActions.exit(() => bringIntoOneView(this, target)).catch(() => 'native')
          if (plan === 'events') {
            await scriptActions.exit(() => dragByEvents(this, target))
            await notifyAction(this.page(), 'dragByEvents')
            return
          }
        }
        // An overlay (an ad frame, a dialog) over either end takes the mouse: the drag waited out its timeout.
        if (target && typeof target.first === 'function') {
          const covered = () =>
            scriptActions.exit(async () => {
              for (const [end, side] of [
                ['source', this],
                ['target', target],
              ] as const) {
                const cover = await evaluateDiagnostic(side.first(), coveringElement, undefined, 2000).catch(() => '')
                if (cover && !/a part of the same control/.test(cover)) return `its ${end} is covered by ${cover}`
              }
              return ''
            })
          if ((await covered()) && (await new Promise((resolve) => setTimeout(resolve, 1000)), await covered())) {
            throw new Error(`locator.dragTo: ${await covered()}. A mouse drag cannot pass through it: close or remove it first, then drag.`)
          }
        }
        const result = await dragTo.apply(this, args)
        await notifyAction(this.page(), 'rawMouse')
        return result
      } catch (error) {
        await releaseMouse(this.page())
        throw error
      }
    }
  }
  for (const method of NOTICED_LOCATOR_METHODS) {
    const original = proto[method]
    if (typeof original !== 'function') {
      continue
    }
    proto[method] = function (this: Locator, ...args: any[]) {
      return notifyAction(this.page(), method, undefined, actionFrame(this)).then((after) => afterSuccess(original.apply(this, args), after))
    }
  }
  observeToolMethods(proto)
}
