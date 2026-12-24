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
}

let sharedHeadlessBrowser: Browser | null = null
let sharedHeadlessBrowserPromise: Promise<Browser> | null = null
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

async function checkExtensionStatus(cdpConfig: CdpConfig): Promise<ExtensionStatus> {
  const { host = '127.0.0.1', port = getRelayPort(), extensionId, token } = cdpConfig
  const { httpBaseUrl } = parseRelayHost(host, port)
  const notConnected: ExtensionStatus = { connected: false, activeTargets: 0, playwriterVersion: null }
  const headers: Record<string, string> = {}
  const effectiveToken = token || readEnv('TOKEN')
  if (effectiveToken) {
    headers['Authorization'] = `Bearer ${effectiveToken}`
  }
  try {
    if (extensionId) {
      const response = await fetch(`${httpBaseUrl}/extensions/status`, {
        signal: AbortSignal.timeout(2000),
        headers,
      })
      if (!response.ok) {
        const fallback = await fetch(`${httpBaseUrl}/extension/status`, {
          signal: AbortSignal.timeout(2000),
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
      signal: AbortSignal.timeout(2000),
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

/** Remote dials drop and retry; wait instead of showing the local-extension error. */
async function requireConnectedExtension(cdpConfig: CdpConfig): Promise<ExtensionStatus> {
  let status = await checkExtensionStatus(cdpConfig)
  const remote = isRemoteExtensionKey(cdpConfig.extensionId || '')
  if (!status.connected && remote) {
    const deadline = Date.now() + 8000
    while (!status.connected && Date.now() < deadline) {
      await sleep(200)
      status = await checkExtensionStatus(cdpConfig)
    }
  }
  if (!status.connected) {
    throw new Error(remote ? REMOTE_EXTENSION_NOT_CONNECTED_ERROR : EXTENSION_NOT_CONNECTED_ERROR)
  }
  return status
}

async function getOrLaunchHeadlessBrowser(): Promise<Browser> {
  if (sharedHeadlessBrowser?.isConnected()) {
    return sharedHeadlessBrowser
  }

  if (sharedHeadlessBrowserPromise) {
    return sharedHeadlessBrowserPromise
  }

  const launchPromise = (async () => {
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
    })

    browser.on('disconnected', () => {
      if (sharedHeadlessBrowser !== browser) {
        return
      }
      sharedHeadlessBrowser = null
      sharedHeadlessBrowserPromise = null
      headlessOwners.clear()
    })

    sharedHeadlessBrowser = browser
    sharedHeadlessBrowserPromise = null
    return browser
  })()

  sharedHeadlessBrowserPromise = launchPromise
  try {
    return await launchPromise
  } catch (error) {
    sharedHeadlessBrowserPromise = null
    throw error
  }
}

export async function closeSharedHeadlessBrowser(): Promise<void> {
  const browser = sharedHeadlessBrowser
  if (browser) {
    sharedHeadlessBrowser = null
    sharedHeadlessBrowserPromise = null
    await browser.close().catch(() => {})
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
}: {
  owner: object
  setupPageListeners: (page: Page) => void
}): Promise<{ browser: Browser; context: BrowserContext }> {
  const browser = await getOrLaunchHeadlessBrowser()

  const context = await browser.newContext()
  try {
    context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
    context.setDefaultNavigationTimeout(10000)

    context.on('page', (page) => {
      setupPageListeners(page)
    })

    await setDeviceScaleFactorForMacOS(context)

    headlessOwners.add(owner)
    return { browser, context }
  } catch (e) {
    await context.close().catch(() => {})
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
  if (wasTracked && headlessOwners.size === 0) {
    await closeSharedHeadlessBrowser()
  }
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
}: ConnectToBrowserDeps): Promise<{ browser: Browser; context: BrowserContext }> {
  // Headless mode: launch Chrome directly via Playwright (no extension, no relay CDP routing)
  if (cdpConfig.headless) {
    return connectHeadlessBrowser({ owner, setupPageListeners })
  }

  if (cdpConfig.directCdpUrl) {
    // Direct CDP: connect straight to Chrome, no relay or extension needed
    const chromium = await getChromium({ patchright })
    const browser = await chromium.connectOverCDP(cdpConfig.directCdpUrl)

    browser.on('disconnected', () => {
      logger.log('Browser disconnected, clearing connection state')
      onDisconnected()
    })

    const contexts = browser.contexts()
    const context = contexts.length > 0 ? contexts[0] : await browser.newContext()

    context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
    context.setDefaultNavigationTimeout(10000)

    context.on('page', (page) => {
      setupPageListeners(page)
    })

    context.pages().forEach((p) => setupPageListeners(p))

    await setDeviceScaleFactorForMacOS(context)

    return { browser, context }
  }

  // Extension mode: check status first for better error messages
  const extensionStatus = await requireConnectedExtension(cdpConfig)
  onExtensionVersion(extensionStatus.playwriterVersion)

  const cdpUrl = getCdpUrl({ ...cdpConfig, patchright })
  const chromium = await getChromium({ patchright })
  const browser = await chromium.connectOverCDP(cdpUrl)

  browser.on('disconnected', () => {
    logger.log('Browser disconnected, clearing connection state')
    onDisconnected()
  })

  const contexts = browser.contexts()
  const context = contexts.length > 0 ? contexts[0] : await browser.newContext()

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

  return { browser, context }
}
