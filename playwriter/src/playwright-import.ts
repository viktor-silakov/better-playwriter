/**
 * Playwright driver import. Each connection picks its driver: @xmorse/playwright-core by default,
 * or @playwriter/patchright-core for sessions created with patchright.
 *
 * Type imports use @xmorse/playwright-core for both drivers.
 */

import { scriptActions } from './missing-control.js'
import { getCDPSessionForFrame, PLAYWRITER_WORLD_NAME } from './cdp-session.js'

export type {
  Page,
  Frame,
  Browser,
  BrowserContext,
  Locator,
  FrameLocator,
  ElementHandle,
  CDPSession,
  MouseActionEvent,
} from '@xmorse/playwright-core'

export type { BrowserType } from '@xmorse/playwright-core'

type Chromium = typeof import('@xmorse/playwright-core').chromium
type EvaluateFunction<R> = string | ((...args: any[]) => R | Promise<R>)
type EvaluateArg = object | string | number | boolean | null

const chromiumByDriver = new Map<'playwright' | 'patchright', Promise<Chromium>>()
let patchrightChromium: Chromium | undefined

/** Chromium BrowserType of the chosen driver. Both drivers can be loaded in one process. */
export function getChromium({ patchright = false }: { patchright?: boolean } = {}): Promise<Chromium> {
  const driver = patchright ? 'patchright' : 'playwright'
  let chromium = chromiumByDriver.get(driver)
  if (!chromium) {
    // Lazy: Patchright is only loaded by sessions that use it.
    // Both packages ship the same types.d.ts (Playwright 1.64.1), but TS cannot relate the generic
    // conditional types (Unboxed<Arg>) of two separate declaration copies, so the cast stays.
    chromium = patchright
      ? import('@playwriter/patchright-core').then((mod) => {
          patchrightChromium = mod.chromium as unknown as Chromium
          return patchrightChromium
        })
      : import('@xmorse/playwright-core').then((mod) => mod.chromium)
    chromiumByDriver.set(driver, chromium)
  }
  return chromium
}

/**
 * Evaluates in an isolated world, where pages cannot see the call, its stack or the globals it sets.
 * Patchright has an isolated argument for evaluate. In Playwright sessions a page or frame target runs in
 * playwriter's own world (Page.createIsolatedWorld): page.evaluate there would leave the tool's globals in
 * window. A locator target, or an argument that is not plain data (a handle), still runs in the main world.
 */
export async function evaluateIsolated<R>({
  target,
  fn,
  arg,
}: {
  target:
    | import('@xmorse/playwright-core').Page
    | import('@xmorse/playwright-core').Frame
    | import('@xmorse/playwright-core').Locator
  fn: EvaluateFunction<R>
  arg?: EvaluateArg
}): Promise<R> {
  const page = 'mainFrame' in target ? target : target.page()
  // Patchright's evaluate takes isolatedContext as fourth argument, Playwright's types do not have it
  const evaluate = target.evaluate.bind(target) as (
    fn: EvaluateFunction<R>,
    arg?: EvaluateArg,
    options?: undefined,
    isolatedContext?: boolean,
  ) => Promise<R>
  // The tool's own look at the page: not an action of agent code, even when an agent script runs.
  if (patchrightChromium && page.context().browser()?.browserType() === patchrightChromium) {
    return await scriptActions.exit(() => evaluate(fn, arg, undefined, true))
  }
  if (!('mainFrame' in target && 'goto' in target) && !('parentFrame' in target)) {
    return await scriptActions.exit(() => evaluate(fn, arg))
  }
  if (!isPlainData(arg)) return await scriptActions.exit(() => evaluate(fn, arg))
  const frame = 'parentFrame' in target ? target : target.mainFrame()
  return (await evaluateInWorld(frame, fn, arg)) as R
}

/** Values Runtime.callFunctionOn takes as they are: no handles, no class instances. */
function isPlainData(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)) return true
  if (typeof value !== 'object' || depth > 20) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return false
  return Object.values(value as object).every((item) => isPlainData(item, depth + 1))
}

/** The world's context per frame: it stays the same until the frame loads a new document. */
const worldContexts = new WeakMap<import('@xmorse/playwright-core').Frame, number>()

async function evaluateInWorld(frame: import('@xmorse/playwright-core').Frame, fn: EvaluateFunction<unknown>, arg: EvaluateArg | undefined): Promise<unknown> {
  const cdp = await getCDPSessionForFrame(frame)
  const run = async (fresh: boolean) => {
    let contextId = fresh ? undefined : worldContexts.get(frame)
    if (contextId === undefined) {
      contextId = (await cdp.send('Page.createIsolatedWorld', { frameId: frame.frameId(), worldName: PLAYWRITER_WORLD_NAME })).executionContextId
      worldContexts.set(frame, contextId)
    }
    return typeof fn === 'string'
      ? await cdp.send('Runtime.evaluate', { expression: fn, contextId, returnByValue: true, awaitPromise: true, silent: true })
      : await cdp.send('Runtime.callFunctionOn', {
          functionDeclaration: fn.toString(),
          executionContextId: contextId,
          arguments: arg === undefined ? [] : [{ value: arg }],
          returnByValue: true,
          awaitPromise: true,
          silent: true,
        })
  }
  // A cached context is gone once the frame loaded a new document: make the world again.
  const reply = await run(false).catch((error) => {
    if (/context/i.test(String(error))) return run(true)
    throw error
  })
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
  const { value, unserializableValue } = reply.result
  if (unserializableValue !== undefined) return unserializableValue.endsWith('n') ? BigInt(unserializableValue.slice(0, -1)) : Number(unserializableValue)
  return value
}
