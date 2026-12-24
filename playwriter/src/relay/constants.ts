import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_RELAY_PORT } from '../brand.js'
import { dataPath } from '../runtime-config.js'
import { EXTENSION_IDS } from '../utils.js'
import type { Protocol } from '../cdp-types.js'

/** Session id counter of the relay daemon. One file per port, so relays on other ports never share it. */
export function defaultSessionCounterPath(port: number): string {
  const name = port === DEFAULT_RELAY_PORT ? 'session-counter.json' : `session-counter-${port}.json`
  return dataPath(name)
}

export function readSessionCounter(filePath: string | undefined): number {
  if (!filePath) {
    return 1
  }
  try {
    const next = JSON.parse(fs.readFileSync(filePath, 'utf-8'))?.nextSessionNumber
    return Number.isInteger(next) && next > 0 ? next : 1
  } catch {
    return 1
  }
}

/** Atomic write, so a crash mid-write never resets the counter. Never throws. */
export function writeSessionCounter({
  filePath,
  next,
  logger,
}: {
  filePath: string | undefined
  next: number
  logger?: { error(...args: any[]): void }
}): void {
  if (!filePath) {
    return
  }
  const tmpFile = `${filePath}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(tmpFile, JSON.stringify({ nextSessionNumber: next }) + '\n')
    fs.renameSync(tmpFile, filePath)
  } catch (error) {
    logger?.error(`Could not write session counter ${filePath}:`, error)
  }
}

export function normalizeSessionId(value: string | number | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null
  }
  const normalized = String(value)
  return normalized ? normalized : null
}

export const SCREENSHOT_CSS = [
  '[data-playwriter-toolbar], [data-playwriter-overlay], #__playwriter_ghost_cursor__ { display: none !important; }',
  '::-webkit-scrollbar { display: none !important; }',
  '* { scrollbar-width: none !important; caret-color: transparent !important; }',
].join('\n')

// Run in the isolated world, where the sheet global is private. The adopted sheet leaves no node or attribute.
export const HIDE_UI_FOR_SCREENSHOT = `(() => {
  const sheet = globalThis.__playwriterScreenshotSheet ??= new CSSStyleSheet()
  sheet.replaceSync(${JSON.stringify(SCREENSHOT_CSS)})
  if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
})()`

export const SHOW_UI_AFTER_SCREENSHOT = `(() => {
  const sheet = globalThis.__playwriterScreenshotSheet
  if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet)
})()`

/**
 * Checks if a target should be filtered out (not exposed to Playwright).
 * Filters extension pages, service workers, and other restricted targets,
 * but allows our own extension pages for debugging purposes.
 */
export function isRestrictedTarget(targetInfo: Protocol.Target.TargetInfo): boolean {
  const { url, type } = targetInfo

  // Filter by type - allow pages and iframe targets (OOPIFs)
  if (type !== 'page' && type !== 'iframe') {
    return true
  }

  // Filter by URL - block extension and chrome internal pages
  if (!url) {
    return false
  }

  // Allow our own extension pages
  if (url.startsWith('chrome-extension://')) {
    const extensionId = url.replace('chrome-extension://', '').split('/')[0]
    if (EXTENSION_IDS.includes(extensionId)) {
      return false
    }
    return true
  }

  // Block other restricted URLs
  const blockedPrefixes = ['chrome://', 'devtools://', 'edge://']
  return blockedPrefixes.some((prefix) => url.startsWith(prefix))
}

// CDP events dropped entirely (not forwarded to Playwright clients, not logged).
// Only events that no Playwright API depends on. See: https://github.com/remorses/playwriter/issues/96
// NOTE: *ExtraInfo events feed Playwright's ResponseExtraInfoTracker for request/response.allHeaders().
// webSocketFrame* events feed page.on('websocket') frame events. Both must be forwarded.
export const DEFAULT_EXTENSION_TIMEOUTS = {
  command: 60_000,
  // page.evaluate() and waitForFunction() await a page promise that can take minutes
  awaitPromise: 5 * 60_000,
}

export const DROPPED_CDP_EVENTS = new Set([
  'Network.dataReceived',
  'Network.resourceChangedPriority',
])

// Events filtered from human-readable logs and cdp.jsonl (superset of dropped events).
// These are still forwarded to Playwright but excluded from disk logs to reduce I/O.
export const NOISY_LOG_EVENTS = new Set([
  ...DROPPED_CDP_EVENTS,
  'Page.screencastFrame',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceivedExtraInfo',
  'Network.requestServedFromCache',
  'Network.webSocketFrameSent',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameError',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
])

// Console output of the page. The text log prints one line per event without its text, in both
// directions, and a chat app sends thousands. The texts stay in cdp.jsonl.
export const TEXT_LOG_SKIPPED_EVENTS = new Set(['Log.entryAdded', 'Runtime.consoleAPICalled'])
