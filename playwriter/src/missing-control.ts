/**
 * A wait for a control by a guessed name runs out the whole timeout. A control the page does not have yet
 * comes with other changes to the page: when nothing on the page changes for a few seconds, or a control of
 * the same role has a name a letter or two away, stop the wait early and list the names the page has.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Locator, Page } from '@xmorse/playwright-core'

/** The abort signal of the script that runs now: a stopped call is aborted with it combined. */
export const scriptSignal = new AsyncLocalStorage<AbortSignal>()
type RunWithSignal = <R>(signal: AbortSignal, callback: () => R) => R

/** The running agent script's hook, called before each of its actions and evaluations on a page. */
export const scriptActions = new AsyncLocalStorage<(page: Page, method: string, args?: unknown[]) => Promise<void | (() => Promise<void>)>>()
/** Calls that change the page, as opposed to reads and waits. */
export const ACTION_METHODS = new Set(['click', 'dblclick', 'fill', 'press', 'pressSequentially', 'type', 'check', 'uncheck', 'setChecked', 'selectOption', 'tap', 'setInputFiles', 'clear', 'dispatchEvent'])
const NOTICED_LOCATOR_METHODS = ['evaluate', 'evaluateAll', 'evaluateHandle', 'dispatchEvent', 'tap', 'setInputFiles', 'clear']
const PAGE_NOTICED_METHODS = ['evaluate', 'evaluateHandle', 'click', 'dblclick', 'fill', 'press', 'type', 'check', 'uncheck', 'selectOption', 'dispatchEvent', 'tap', 'setInputFiles', 'waitForTimeout']
const PAGE_PATCHED = Symbol.for('better-playwriter.pageActionNotice')

/** Tells the running script's hook; what the hook returns runs after the call, such as a note on a wait. */
export async function notifyAction(page: Page | null | undefined, method: string, args?: unknown[]): Promise<void | (() => Promise<void>)> {
  const hook = scriptActions.getStore()
  if (hook && page) {
    return await hook(page, method, args).catch(() => undefined)
  }
}

/** Tell the running script's hook about page.click(), page.evaluate() and the like. */
export function installPageActionNotice(page: Page): void {
  const proto = Object.getPrototypeOf(page)
  if (!proto || proto[PAGE_PATCHED]) {
    return
  }
  proto[PAGE_PATCHED] = true
  for (const method of PAGE_NOTICED_METHODS) {
    const original = proto[method]
    if (typeof original !== 'function') {
      continue
    }
    proto[method] = async function (this: Page, ...args: any[]) {
      const after = await notifyAction(this, method, args)
      const result = await original.apply(this, args)
      if (after) {
        await after().catch(() => {})
      }
      return result
    }
  }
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

type Look = { count: number; signature: string; names: string[]; roleCount: number }

/** The frame the lookup runs in: a locator inside an iframe waits there, not in the top document. */
function lookupFrame(locator: Locator): any {
  return (locator as any)._frame ?? locator.page().mainFrame()
}

/** The visible names of a role, as the error lists them. */
async function roleNames(locator: Locator, role: string): Promise<string[]> {
  const names = await lookupFrame(locator)
    .getByRole(role)
    .evaluateAll((elements: any[]) => {
      return elements
        .filter((element) => (element.checkVisibility ? element.checkVisibility() : true))
        .map((element) => (element.getAttribute('aria-label') || element.innerText || element.value || element.title || '').trim().replace(/\s+/g, ' ').slice(0, 40))
        .filter(Boolean)
    })
  return [...new Set(names as string[])]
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
    // Element count and text length change with anything the page adds, removes or rewrites. Text length,
    // not the text: building the whole text as one string costs a large page a lot on every look.
    const signature = await frame.evaluate(() => {
      const doc = (globalThis as any).document
      return `${doc.getElementsByTagName('*').length}:${doc.body?.textContent?.length ?? 0}`
    })
    if (!role) {
      return { count, signature, names: [], roleCount: 0 }
    }
    if (wantNames) {
      const names = await roleNames(locator, role)
      return { count, signature, names, roleCount: names.length }
    }
    return { count, signature, names: [], roleCount: await frame.getByRole(role).count() }
  })
}

function listNames(role: string, names: string[], asked: string): string {
  const words = asked.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  const close = (name: string) => words.some((word) => name.toLowerCase().includes(word))
  const sorted = [...names].sort((a, b) => Number(close(b)) - Number(close(a)))
  return `The page has ${names.length} named ${role} elements: ${sorted.slice(0, 12).map((name) => `"${name}"`).join(', ')}${names.length > 12 ? ', …' : ''}.`
}

function stopEarly(
  locator: Locator,
  call: Promise<unknown>,
  asked: { role: string; name: string; literal?: string } | undefined,
  method: string,
  abort: () => void,
): Promise<unknown> {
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
    call.catch(() => {})
    abort()
    const seconds = Math.round((Date.now() - started) / 1000)
    if (!asked) {
      return new Error(
        `locator.${method}: Nothing matches ${String(locator)} after ${seconds} s. ${reason} Take a snapshot to find the element; a row of a list that scrolls inside the page comes back with scrollRegion({ locator, by }).`,
      )
    }
    return new Error(
      `locator.${method}: No ${asked.role} named ${asked.name} after ${seconds} s. ${reason} ${listNames(asked.role, names, asked.name)} ${byLabel ? `page.getByLabel(${asked.literal ? JSON.stringify(asked.literal) : asked.name}) finds ${byLabel === 1 ? 'one element' : `${byLabel} elements`}: use it, or its ref from a snapshot. ` : ''}Use one of these names, or take a snapshot. To wait for a ${asked.role} that comes later, use page.waitForSelector('role=${asked.role}[name="..."]'). Locator: ${String(locator)}`,
    )
  }
  const watch = (async () => {
    await new Promise((resolve) => setTimeout(resolve, MISSING_CONTROL_FIRST_LOOK_MS))
    let previous: { signature: string; near?: string; since: number } | undefined
    while (!settled) {
      const seen = await look(locator, asked?.role, Boolean(asked?.literal)).catch(() => undefined)
      if (settled) {
        break
      }
      if (!seen || seen.count > 0) {
        previous = undefined
      } else {
        const near = asked?.literal ? nearName(asked.literal, seen.names) : undefined
        // Seen twice in a row: not a control that is about to be renamed or replaced.
        if (near && previous?.near === near) {
          const error = await stop(`The page has ${asked!.role} "${near}", a letter or two away.`, seen.names)
          if (!error) break
          throw error
        }
        const since = previous && previous.signature === seen.signature ? previous.since : Date.now()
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
      // A wait may be for content that comes later while the page holds still, such as a new row: only a
      // control is not on its way then. An action or a read of anything missing from a still page cannot succeed.
      if (!asked && method === 'waitFor') {
        return original.apply(this, args)
      }
      const run = () => {
        const own = new AbortController()
        const outer = scriptSignal.getStore()
        const signal = outer ? AbortSignal.any([outer, own.signal]) : own.signal
        const call = runWithSignal(signal, () => original.apply(this, args)) as Promise<unknown>
        return stopEarly(this, call, asked, method, () => own.abort(new Error('stopped: missing control')))
      }
      return ACTION_METHODS.has(method) ? notifyAction(this.page(), method).then(run) : run()
    }
  }
  for (const method of NOTICED_LOCATOR_METHODS) {
    const original = proto[method]
    if (typeof original !== 'function') {
      continue
    }
    proto[method] = function (this: Locator, ...args: any[]) {
      return notifyAction(this.page(), method).then(() => original.apply(this, args))
    }
  }
}
