declare const process: { env: { PLAYWRITER_PORT: string } }

import { createStore } from 'zustand/vanilla'
import { DEFAULT_RELAY_PORT } from 'better-playwriter/src/brand'
import type { ExtensionState } from './types'

export function isTruthy<T>(value: T): value is NonNullable<T> {
  return Boolean(value)
}

export const RELAY_HOST = '127.0.0.1'
export const RELAY_PORT = Number(process.env.PLAYWRITER_PORT) || DEFAULT_RELAY_PORT

// CDP commands that should return near-instantly on a healthy tab. If a tab is
// frozen/hibernated (e.g. Ghost Browser suspended tabs), chrome.debugger.sendCommand
// hangs forever. These commands get a 10s timeout so frozen tabs fail fast instead of
// blocking the entire Playwright connection setup for 30s per command.
// Note: Page.addScriptToEvaluateOnNewDocument is NOT included because user-provided
// scripts with runImmediately:true can legitimately take longer than 10s.
export const FAST_CDP_COMMAND_TIMEOUT_MS = new Map<string, number>([
  ['Browser.getWindowForTarget', 10000],
  ['Page.enable', 10000],
  ['Page.getFrameTree', 10000],
  ['Page.getNavigationHistory', 10000],
  ['Page.setLifecycleEventsEnabled', 10000],
  ['Page.createIsolatedWorld', 10000],
  ['Page.setDownloadBehavior', 10000],
  ['Log.enable', 10000],
  ['Network.enable', 10000],
  ['Emulation.setFocusEmulationEnabled', 10000],
  ['Emulation.setEmulatedMedia', 10000],
  ['Runtime.runIfWaitingForDebugger', 10000],
  ['Target.getTargetInfo', 10000],
  ['Target.setAutoAttach', 10000],
])

export async function sendCommandWithTimeout(
  debuggee: chrome.debugger.DebuggerSession,
  method: string,
  params: object | undefined,
  timeout: number,
): Promise<unknown> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      chrome.debugger.sendCommand(debuggee, method, params),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`CDP command timed out after ${timeout}ms: ${method} (tab may be frozen/hibernated)`))
        }, timeout)
      }),
    ])
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
  }
}

// Resolve to `fallback` if `promise` does not settle within `timeoutMs`, or rejects.
// Chrome 153 can leave chrome.storage / chrome.identity / navigator.userAgentData calls
// pending forever during profile startup; identity must never block the relay connect.
// The late result of the original promise is intentionally ignored. See issue #40.
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false
    const timeoutId = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        resolve(fallback)
      },
    )
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export const store = createStore<ExtensionState>(() => ({
  tabs: new Map(),
  connectionState: 'idle',
  currentTabId: undefined,
  preferredWindowId: undefined,
  errorText: undefined,
}))

const MAX_LOG_STRING_LENGTH = 2000

function truncateLogString(value: string): string {
  if (value.length <= MAX_LOG_STRING_LENGTH) {
    return value
  }
  return `${value.slice(0, MAX_LOG_STRING_LENGTH)}…[truncated ${value.length - MAX_LOG_STRING_LENGTH} chars]`
}

function safeSerialize(arg: any): string {
  if (arg === undefined) return 'undefined'
  if (arg === null) return 'null'
  if (typeof arg === 'function') return `[Function: ${arg.name || 'anonymous'}]`
  if (typeof arg === 'symbol') return String(arg)
  if (typeof arg === 'string') return truncateLogString(arg)
  if (arg instanceof Error) return truncateLogString(arg.stack || arg.message || String(arg))
  if (typeof arg === 'object') {
    try {
      const seen = new WeakSet()
      const serialized = JSON.stringify(arg, (key, value) => {
        if (typeof value === 'object' && value !== null) {
          if (seen.has(value)) return '[Circular]'
          seen.add(value)
          if (value instanceof Map) return { dataType: 'Map', value: Array.from(value.entries()) }
          if (value instanceof Set) return { dataType: 'Set', value: Array.from(value.values()) }
        }
        return value
      })
      return truncateLogString(serialized)
    } catch {
      return truncateLogString(String(arg))
    }
  }
  return truncateLogString(String(arg))
}

export type LogSink = (level: string, args: string[]) => void

let logSink: LogSink | null = null

export function setLogSink(fn: LogSink | null): void {
  logSink = fn
}

function sendLog(level: string, args: any[]) {
  logSink?.(level, args.map(safeSerialize))
}

export const logger = {
  log: (...args: any[]) => {
    console.log(...args)
    sendLog('log', args)
  },
  debug: (...args: any[]) => {
    console.debug(...args)
    sendLog('debug', args)
  },
  info: (...args: any[]) => {
    console.info(...args)
    sendLog('info', args)
  },
  warn: (...args: any[]) => {
    console.warn(...args)
    sendLog('warn', args)
  },
  error: (...args: any[]) => {
    console.error(...args)
    sendLog('error', args)
  },
}

// Our extension IDs: removeRestrictedIframes keeps our own iframes
export const OUR_EXTENSION_IDS = [chrome.runtime.id]

/** Our own pages (welcome, tutorial). Attachable only by a user icon click, see userApprovedExtensionPageTabs. */
export function isOwnExtensionPage(url: string | undefined): boolean {
  return Boolean(url?.startsWith(chrome.runtime.getURL('')))
}

// undefined URL is for about:blank pages (not restricted) and chrome:// URLs (restricted).
// We can't distinguish them without the `tabs` permission, so we just let attachment fail.
// Our own extension pages are restricted too: automatic attach paths (popups, tab groups) must
// never attach them. onActionClicked handles the explicit user click with isOwnExtensionPage.
export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url) return false

  const restrictedPrefixes = [
    'chrome://',
    'chrome-extension://',
    'devtools://',
    'edge://',
    'https://chrome.google.com/',
    'https://chromewebstore.google.com/',
  ]
  return restrictedPrefixes.some((prefix) => url.startsWith(prefix))
}

/**
 * Error for a URL a CDP client may not open with Target.createTarget or Page.navigate, or null.
 * Our extension pages would give the client extension privileges that outlive Stop sharing.
 * chrome.tabs.create resolves relative URLs against our extension origin, so only absolute URLs pass.
 */
export function getBlockedNavigationError(url: string): string | null {
  if (!URL.canParse(url)) {
    return `Cannot open "${url}": pass an absolute URL.`
  }
  if (new URL(url).protocol === 'chrome-extension:') {
    return 'Better Playwriter clients cannot open extension pages.'
  }
  return null
}

type NavigatorWithUaData = Navigator & {
  userAgentData?: {
    brands: Array<{ brand: string; version: string }>
    getHighEntropyValues?: (hints: string[]) => Promise<{
      fullVersionList?: Array<{ brand: string; version: string }>
    }>
  }
}

export type ExtensionIdentity = {
  browser: string
  email: string
  id: string
  installId: string
}

function createInstallId(): string {
  const values = new Uint32Array(2)
  crypto.getRandomValues(values)
  return Array.from(values)
    .map((value) => {
      return value.toString(36)
    })
    .join('')
}

function browserNameFromBrands(brands: Array<{ brand: string; version: string }>): string | null {
  const brandNames = brands.map((brand) => {
    return brand.brand.trim().toLowerCase()
  })

  if (brandNames.some((brand) => brand === 'brave')) return 'Brave'
  if (brandNames.some((brand) => brand === 'microsoft edge')) return 'Edge'
  if (brandNames.some((brand) => brand === 'opera')) return 'Opera'
  if (brandNames.some((brand) => brand === 'vivaldi')) return 'Vivaldi'
  if (brandNames.some((brand) => brand === 'google chrome canary')) return 'Chrome Canary'
  if (brandNames.some((brand) => brand === 'google chrome')) return 'Chrome'
  if (brandNames.some((brand) => brand === 'chromium')) return 'Chromium'
  return null
}

export async function detectBrowserName(): Promise<string> {
  // Keep the existing browser name so discovery keys for these profiles stay stable.
  if ((chrome as { ghostPublicAPI?: unknown }).ghostPublicAPI) {
    return 'Ghost'
  }

  const navigatorWithUaData = navigator as NavigatorWithUaData
  const brands = navigatorWithUaData.userAgentData?.brands
  const highEntropyPromise = navigatorWithUaData.userAgentData?.getHighEntropyValues?.(['fullVersionList'])
  // Keep the high-entropy lookup (it distinguishes Brave/Edge for the stable identity key),
  // but bound it so a hung call cannot stall the relay connection.
  const highEntropyValues = highEntropyPromise
    ? await withTimeout(highEntropyPromise, 2000, null)
    : null
  const fullVersionList = highEntropyValues?.fullVersionList || []

  const highEntropyName = browserNameFromBrands(fullVersionList)
  if (highEntropyName) {
    return highEntropyName
  }

  if (brands && brands.length > 0) {
    const lowEntropyName = browserNameFromBrands(brands)
    if (lowEntropyName) {
      return lowEntropyName
    }
  }

  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes('edg/')) return 'Edge'
  if (ua.includes('opr/')) return 'Opera'
  if (ua.includes('vivaldi')) return 'Vivaldi'
  if (ua.includes('brave')) return 'Brave'
  if (ua.includes('chrome')) return 'Chrome'
  return 'Chromium'
}

let identityPromise: Promise<ExtensionIdentity> | null = null
let installIdPromise: Promise<string> | null = null
// Chrome can leave this API pending indefinitely. Never make connecting depend on it.
// Keep the promise so a late answer can still update the relay without reconnecting.
export const profileInfoPromise = chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }).catch(() => null)
export const tabSessionScope = (() => {
  const values = new Uint32Array(2)
  crypto.getRandomValues(values)
  return Array.from(values)
    .map((value) => {
      return value.toString(36)
    })
    .join('')
})()

export type ReconnectHandler = (reason: string) => Promise<void>

let reconnectHandler: ReconnectHandler | null = null

export function setReconnectHandler(fn: ReconnectHandler | null): void {
  reconnectHandler = fn
}

export async function getInstallId(): Promise<string> {
  if (installIdPromise) {
    return installIdPromise
  }

  installIdPromise = (async () => {
    const existing = await chrome.storage.local.get('playwriterInstallId')
    const storedInstallId = typeof existing.playwriterInstallId === 'string' ? existing.playwriterInstallId : ''
    if (storedInstallId) {
      return storedInstallId
    }

    const installId = createInstallId()
    await chrome.storage.local.set({ playwriterInstallId: installId })
    return installId
  })().catch((error) => {
    installIdPromise = null
    throw error
  })

  return installIdPromise
}

/** Storage answered after the connect went out under a temporary id: reconnect under the stored one. */
export async function adoptLateInstallId(installId: string): Promise<void> {
  const current = await identityPromise?.catch(() => null)
  if (!installId || current?.installId === installId) {
    return
  }
  const browser = current?.browser ?? (await detectBrowserName())
  identityPromise = Promise.resolve({ browser, email: '', id: '', installId })
  logger.debug('Install id arrived after the connect, reconnecting under it')
  await reconnectHandler?.('Install id ready')
}

export async function getExtensionIdentity(): Promise<ExtensionIdentity> {
  if (identityPromise) {
    return identityPromise
  }

  identityPromise = (async () => {
    const browser = await detectBrowserName()
    // Storage can be unavailable or hang during startup. Fall back to the per-worker
    // runtime scope so we still avoid the coarse browser-only key that causes
    // cross-browser relay takeovers, and never block the connection on storage.
    const stored = getInstallId()
    const installId = await withTimeout(stored, 2000, tabSessionScope)
    if (installId === tabSessionScope) {
      // The temporary id gives this profile a different browser key. Go back to the stored id when it arrives.
      stored.then(adoptLateInstallId, () => {
        // Storage failed: read it again on the next connect.
        identityPromise = null
      })
    }
    return {
      browser,
      email: '',
      id: '',
      installId,
    }
  })()

  return identityPromise
}
