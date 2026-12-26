import os from 'node:os'
import type { Browser, BrowserContext, Page } from '@xmorse/playwright-core'
import { getChromium } from '../playwright-import.js'
import { readEnv, getRelayPort } from '../runtime-config.js'
import { getCdpUrl, parseRelayHost, sleep } from '../utils.js'
import { isRemoteExtensionKey } from '../relay-state.js'
import { REMOTE_EXTENSION_NOT_CONNECTED_ERROR } from '../remote-control.js'
import { EXTENSION_NOT_CONNECTED_ERROR } from '../relay-client.js'
import type { CdpConfig, ExecutorLogger } from './types.js'
import { DEFAULT_ACTION_TIMEOUT_MS } from './formatting.js'

export interface ExtensionStatus {
  connected: boolean
  activeTargets: number
  playwriterVersion: string | null
}

export interface ConnectToBrowserDeps {
  owner: object
  cdpConfig: CdpConfig
  patchright: boolean
  logger: ExecutorLogger
  setupPageListeners: (page: Page) => void
  onDisconnected: () => void
  onExtensionVersion: (playwriterVersion: string | null) => void
  timeout?: number
  signal?: AbortSignal
}

let sharedHeadlessBrowser: Browser | null = null
let sharedHeadlessBrowserPromise: Promise<Browser> | null = null
let headlessLaunchGeneration = 0
let headlessPendingConnects = 0
const headlessOwners = new Set<object>()

async function setDeviceScaleFactorForMacOS(context: BrowserContext): Promise<void> {
  if (os.platform() !== 'darwin') {
    return
  }
  const options = (context as any)._options
  if (!options || options.deviceScaleFactor === 2) {
    return
  }
  options.deviceScaleFactor = 2
}

async function checkExtensionStatus(cdpConfig: CdpConfig, signal?: AbortSignal): Promise<ExtensionStatus> {
  const { host = '127.0.0.1', port = getRelayPort(), extensionId, token } = cdpConfig
  const { httpBaseUrl } = parseRelayHost(host, port)
  const notConnected: ExtensionStatus = { connected: false, activeTargets: 0, playwriterVersion: null }
  const headers: Record<string, string> = {}
  const effectiveToken = token || readEnv('TOKEN')
  if (effectiveToken) {
    headers['Authorization'] = `Bearer ${effectiveToken}`
  }
  const requestSignal = () => (signal ? AbortSignal.any([AbortSignal.timeout(2000), signal]) : AbortSignal.timeout(2000))
  try {
    if (extensionId) {
      const response = await fetch(`${httpBaseUrl}/extensions/status`, {
        signal: requestSignal(),
        headers,
      })
      if (!response.ok) {
        const fallback = await fetch(`${httpBaseUrl}/extension/status`, {
          signal: requestSignal(),
          headers,
        })
        if (!fallback.ok) {
          return notConnected
        }
        return (await fallback.json()) as ExtensionStatus
      }
      const data = (await response.json()) as {
        extensions: Array<{
          extensionId: string
          stableKey?: string
          activeTargets: number
          playwriterVersion?: string | null
        }>
      }
      const extension = data.extensions.find((item) => {
        return item.extensionId === extensionId || item.stableKey === extensionId
      })
      if (!extension) {
        return notConnected
      }
      return {
        connected: true,
        activeTargets: extension.activeTargets,
        playwriterVersion: extension?.playwriterVersion || null,
      }
    }

    const response = await fetch(`${httpBaseUrl}/extension/status`, {
      signal: requestSignal(),
      headers,
    })
    if (!response.ok) {
      return notConnected
    }
    return (await response.json()) as ExtensionStatus
  } catch {
    return notConnected
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return sleep(ms)
  }
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Remote dials drop and retry; wait instead of showing the local-extension error. */
async function requireConnectedExtension(
  cdpConfig: CdpConfig,
  { timeout, signal }: { timeout?: number; signal?: AbortSignal } = {},
): Promise<ExtensionStatus> {
  signal?.throwIfAborted()
  let status = await checkExtensionStatus(cdpConfig, signal)
  signal?.throwIfAborted()
  const remote = isRemoteExtensionKey(cdpConfig.extensionId || '')
  if (!status.connected && remote) {
    const deadline = Date.now() + Math.min(8000, timeout ?? 8000)
    while (!status.connected && Date.now() < deadline) {
      signal?.throwIfAborted()
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        break
      }
      await sleepWithSignal(Math.min(200, remaining), signal)
      signal?.throwIfAborted()
      status = await checkExtensionStatus(cdpConfig, signal)
    }
  }
  signal?.throwIfAborted()
  if (!status.connected) {
    throw new Error(remote ? REMOTE_EXTENSION_NOT_CONNECTED_ERROR : EXTENSION_NOT_CONNECTED_ERROR)
  }
  return status
}

async function getOrLaunchHeadlessBrowser({
  timeout,
  signal,
}: {
  timeout?: number
  signal?: AbortSignal
} = {}): Promise<Browser> {
  signal?.throwIfAborted()
  if (sharedHeadlessBrowser?.isConnected()) {
    return sharedHeadlessBrowser
  }

  if (sharedHeadlessBrowserPromise) {
    const browser = await sharedHeadlessBrowserPromise
    signal?.throwIfAborted()
    return browser
  }

  const generation = headlessLaunchGeneration
  let launchPromise!: Promise<Browser>
  launchPromise = (async () => {
    const chromium = await getChromium()
    const { resolveBrowserExecutablePath } = await import('../browser-config.js')
    const executablePath = resolveBrowserExecutablePath()

    const browser = await chromium.launch({
      headless: true,
      // Playwright passes --no-sandbox unless chromiumSandbox is true.
      // Agents browse untrusted pages, so keep the Chromium sandbox on,
      // except as root on Linux (Docker), where Chromium cannot start sandboxed.
      chromiumSandbox: !(process.platform === 'linux' && process.getuid?.() === 0),
      executablePath,
      ...(timeout !== undefined ? { timeout } : {}),
    })

    if (generation !== headlessLaunchGeneration) {
      await browser.close().catch(() => {})
      throw new Error('Shared headless browser was closed during launch')
    }

    browser.on('disconnected', () => {
      if (sharedHeadlessBrowser !== browser) {
        return
      }
      sharedHeadlessBrowser = null
      if (sharedHeadlessBrowserPromise === launchPromise) {
        sharedHeadlessBrowserPromise = null
      }
      headlessOwners.clear()
    })

    sharedHeadlessBrowser = browser
    if (sharedHeadlessBrowserPromise === launchPromise) {
      sharedHeadlessBrowserPromise = null
    }
    return browser
  })()

  sharedHeadlessBrowserPromise = launchPromise
  try {
    const browser = await launchPromise
    signal?.throwIfAborted()
    return browser
  } catch (error) {
    if (sharedHeadlessBrowserPromise === launchPromise) {
      sharedHeadlessBrowserPromise = null
    }
    throw error
  }
}

export async function closeSharedHeadlessBrowser(): Promise<void> {
  headlessLaunchGeneration += 1
  const pendingLaunch = sharedHeadlessBrowserPromise
  sharedHeadlessBrowserPromise = null

  const browser = sharedHeadlessBrowser
  sharedHeadlessBrowser = null
  if (browser) {
    await browser.close().catch(() => {})
  }

  if (pendingLaunch) {
    const launchedBrowser = await pendingLaunch.catch(() => null)
    if (launchedBrowser && launchedBrowser !== browser) {
      await launchedBrowser.close().catch(() => {})
    }
    if (sharedHeadlessBrowser === launchedBrowser) {
      sharedHeadlessBrowser = null
    }
  }
}

/**
 * Launch a headless Chrome via chromium.launch(). No extension, no relay CDP routing.
 * Reuses an existing shared browser if one was already launched for headless mode.
 * Does NOT add per-session disconnect listeners to avoid accumulation on the shared
 * browser; instead, ensureConnection checks browser.isConnected() on each call.
 */
export async function connectHeadlessBrowser({
  owner,
  setupPageListeners,
  timeout,
  signal,
}: {
  owner: object
  setupPageListeners: (page: Page) => void
  timeout?: number
  signal?: AbortSignal
}): Promise<{ browser: Browser; context: BrowserContext }> {
  signal?.throwIfAborted()
  headlessPendingConnects += 1
  let context: BrowserContext | null = null
  try {
    const browser = await getOrLaunchHeadlessBrowser({ timeout, signal })
    signal?.throwIfAborted()

    context = await browser.newContext()
    signal?.throwIfAborted()
    context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
    context.setDefaultNavigationTimeout(10000)

    context.on('page', (page) => {
      setupPageListeners(page)
    })

    await setDeviceScaleFactorForMacOS(context)
    signal?.throwIfAborted()

    headlessOwners.add(owner)
    headlessPendingConnects -= 1
    return { browser, context }
  } catch (e) {
    headlessPendingConnects -= 1
    if (context) {
      await context.close().catch(() => {})
    }
    if (headlessOwners.size === 0 && headlessPendingConnects === 0) {
      await closeSharedHeadlessBrowser()
    }
    throw e
  }
}

export async function releaseHeadlessContext({
  owner,
  context,
  logger,
}: {
  owner: object
  context: BrowserContext | null
  logger: ExecutorLogger
}): Promise<void> {
  if (context) {
    await context.close().catch((e) => {
      logger.error('Error closing headless context:', e)
    })
  }

  const wasTracked = headlessOwners.delete(owner)
  if (wasTracked && headlessOwners.size === 0 && headlessPendingConnects === 0) {
    await closeSharedHeadlessBrowser()
  }
}

async function attachConnectedBrowser({
  browser,
  logger,
  setupPageListeners,
  onDisconnected,
  signal,
}: {
  browser: Browser
  logger: ExecutorLogger
  setupPageListeners: (page: Page) => void
  onDisconnected: () => void
  signal?: AbortSignal
}): Promise<{ browser: Browser; context: BrowserContext }> {
  if (signal?.aborted) {
    await browser.close().catch(() => {})
    signal.throwIfAborted()
  }

  browser.on('disconnected', () => {
    logger.log('Browser disconnected, clearing connection state')
    onDisconnected()
  })

  const contexts = browser.contexts()
  const context = contexts.length > 0 ? contexts[0] : await browser.newContext()
  if (signal?.aborted) {
    await browser.close().catch(() => {})
    signal.throwIfAborted()
  }

  // Action timeout (click, fill, hover, etc.) is longer to tolerate slower
  // SPA/Turbo navigations and post-click settling on real sites.
  // Navigation timeout (goto, reload) remains separate.
  context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
  context.setDefaultNavigationTimeout(10000)

  context.on('page', (page) => {
    setupPageListeners(page)
  })

  context.pages().forEach((p) => setupPageListeners(p))

  await setDeviceScaleFactorForMacOS(context)
  if (signal?.aborted) {
    await browser.close().catch(() => {})
    signal.throwIfAborted()
  }

  return { browser, context }
}

/**
 * Connect to Chrome and set up the context. Shared by ensureConnection and reset.
 * Never opens a tab: the sandbox has no default page, code creates or picks its own.
 * In headless mode, launches Chrome via chromium.launch().
 * In direct CDP mode, connects straight to Chrome's WebSocket.
 * In extension mode, checks extension status then connects via relay.
 */
export async function connectToBrowser({
  owner,
  cdpConfig,
  patchright,
  logger,
  setupPageListeners,
  onDisconnected,
  onExtensionVersion,
  timeout,
  signal,
}: ConnectToBrowserDeps): Promise<{ browser: Browser; context: BrowserContext }> {
  signal?.throwIfAborted()

  // Headless mode: launch Chrome directly via Playwright (no extension, no relay CDP routing)
  if (cdpConfig.headless) {
    return connectHeadlessBrowser({ owner, setupPageListeners, timeout, signal })
  }

  if (cdpConfig.directCdpUrl) {
    // Direct CDP: connect straight to Chrome, no relay or extension needed
    const chromium = await getChromium({ patchright })
    signal?.throwIfAborted()
    const browser =
      timeout !== undefined
        ? await chromium.connectOverCDP(cdpConfig.directCdpUrl, { timeout })
        : await chromium.connectOverCDP(cdpConfig.directCdpUrl)
    return attachConnectedBrowser({ browser, logger, setupPageListeners, onDisconnected, signal })
  }

  // Extension mode: check status first for better error messages
  const extensionStatus = await requireConnectedExtension(cdpConfig, { timeout, signal })
  signal?.throwIfAborted()
  onExtensionVersion(extensionStatus.playwriterVersion)

  const cdpUrl = getCdpUrl({ ...cdpConfig, patchright })
  const chromium = await getChromium({ patchright })
  signal?.throwIfAborted()
  const browser =
    timeout !== undefined
      ? await chromium.connectOverCDP(cdpUrl, { timeout })
      : await chromium.connectOverCDP(cdpUrl)
  return attachConnectedBrowser({ browser, logger, setupPageListeners, onDisconnected, signal })
}
