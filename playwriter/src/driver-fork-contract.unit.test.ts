import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import util from 'node:util'
import { describe, expect, it } from 'vitest'
import { getChromium, type BrowserType } from './playwright-import.js'

const require = createRequire(import.meta.url)

type DriverCase = {
  label: string
  packageName: '@xmorse/playwright-core' | '@playwriter/patchright-core'
  patchright: boolean
}

const DRIVERS: DriverCase[] = [
  { label: 'playwright', packageName: '@xmorse/playwright-core', patchright: false },
  { label: 'patchright', packageName: '@playwriter/patchright-core', patchright: true },
]

interface InternalChannelOwner {
  _connection: InternalConnection
  _objects: Map<string, unknown>
}

interface InternalConnection {
  _objects: Map<string, unknown>
  _objectFactories: Map<
    string,
    (parent: unknown, type: string, guid: string, initializer: Record<string, unknown>) => unknown
  >
}

interface ClientPrototypes {
  browserContextProto: Record<string, unknown>
  pageProto: Record<string, unknown>
  frameProto: Record<string, unknown> & { evaluate: (...args: unknown[]) => unknown }
  locatorProto: Record<string, unknown> & { evaluate: (...args: unknown[]) => unknown }
  channelOwnerProto: Record<string | symbol, unknown>
}

/**
 * Extracts client prototypes from the loaded driver's Connection object factories without launching a browser.
 * Playwright 1.64+ bundles client classes into `lib/coreBundle.js`, so reading them via the connection's
 * registered factories works regardless of whether the package is bundled or split into `lib/client/*.js`.
 */
function getClientPrototypes(chromium: BrowserType, tag: string): ClientPrototypes {
  const owner = chromium as unknown as InternalChannelOwner
  const conn = owner._connection
  const frameFactory = conn._objectFactories.get('Frame')
  const pageFactory = conn._objectFactories.get('Page')
  const contextFactory = conn._objectFactories.get('BrowserContext')
  if (!frameFactory || !pageFactory || !contextFactory) {
    throw new Error(`Missing internal client object factories for ${tag}`)
  }

  const frameGuid = `contract-frame-${tag}`
  const ctxGuid = `contract-ctx-${tag}`
  const pageGuid = `contract-page-${tag}`
  const noopChannel = { _object: {} }

  try {
    const frame = frameFactory(owner, 'Frame', frameGuid, {
      name: '',
      url: '',
      loadStates: [],
      frameId: 'contract-frame-id',
    }) as { _channel: unknown; locator: (selector: string) => unknown }

    const locator = frame.locator('body')
    const ctx = contextFactory(owner, 'BrowserContext', ctxGuid, {
      options: {},
      debugger: noopChannel,
      tracing: noopChannel,
      requestContext: noopChannel,
    }) as { _objects?: Map<string, unknown> }

    const page = pageFactory(ctx, 'Page', pageGuid, {
      mainFrame: frame._channel,
      isClosed: false,
    })

    return {
      browserContextProto: Object.getPrototypeOf(ctx) as Record<string, unknown>,
      pageProto: Object.getPrototypeOf(page) as Record<string, unknown>,
      frameProto: Object.getPrototypeOf(frame) as ClientPrototypes['frameProto'],
      locatorProto: Object.getPrototypeOf(locator) as ClientPrototypes['locatorProto'],
      channelOwnerProto: Object.getPrototypeOf(Object.getPrototypeOf(chromium)) as Record<string | symbol, unknown>,
    }
  } finally {
    conn._objects.delete(pageGuid)
    conn._objects.delete(ctxGuid)
    conn._objects.delete(frameGuid)
    owner._objects.delete(ctxGuid)
    owner._objects.delete(frameGuid)
  }
}

/**
 * Resolves the compiled server file that contains `CRSession` (`lib/server/chromium/crConnection.js` if
 * unbundled, otherwise `lib/coreBundle.js` in Playwright 1.64+ bundled packages).
 */
function readCompiledServerCRConnection(packageName: DriverCase['packageName']): string {
  const pkgDir = path.dirname(require.resolve(`${packageName}/package.json`))
  const unbundledPath = path.join(pkgDir, 'lib', 'server', 'chromium', 'crConnection.js')
  const targetPath = fs.existsSync(unbundledPath) ? unbundledPath : path.join(pkgDir, 'lib', 'coreBundle.js')
  return fs.readFileSync(targetPath, 'utf8')
}

describe('driver fork compatibility contract', () => {
  it.each(DRIVERS)('$label exposes BrowserType parity and working runWithAbortSignal', async ({ patchright }) => {
    const chromium = await getChromium({ patchright })

    expect(typeof chromium.connectOverCDP).toBe('function')
    expect(typeof chromium.launch).toBe('function')
    expect(typeof chromium.runWithAbortSignal).toBe('function')

    const freshController = new AbortController()
    const asyncResult = await chromium.runWithAbortSignal(freshController.signal, async () => {
      return 'abort-zone-ok'
    })
    expect(asyncResult).toBe('abort-zone-ok')

    const abortedController = new AbortController()
    abortedController.abort(new Error('test-abort'))
    const abortedResult = await chromium.runWithAbortSignal(abortedController.signal, async () => {
      return 'registered-without-throwing'
    })
    expect(abortedResult).toBe('registered-without-throwing')
  })

  it.each(DRIVERS)('$label preserves required client prototype fork extensions', async ({ label, patchright }) => {
    const chromium = await getChromium({ patchright })
    const protos = getClientPrototypes(chromium, label)

    expect(typeof protos.browserContextProto.getExistingCDPSession).toBe('function')
    expect(typeof protos.browserContextProto._startRecording).toBe('function')
    expect(typeof protos.browserContextProto._stopRecording).toBe('function')

    expect(typeof protos.pageProto.targetId).toBe('function')
    expect(typeof protos.pageProto.sessionId).toBe('function')
    expect(typeof protos.pageProto.evaluate).toBe('function')

    expect(typeof protos.frameProto.frameId).toBe('function')
    expect(typeof protos.frameProto.evaluate).toBe('function')

    expect(typeof protos.locatorProto.selector).toBe('function')
    expect(typeof protos.locatorProto.evaluate).toBe('function')

    expect(typeof protos.channelOwnerProto[util.inspect.custom]).toBe('function')
  })

  it('patchright evaluate methods accept the 4th isolatedContext parameter', async () => {
    const chromium = await getChromium({ patchright: true })
    const protos = getClientPrototypes(chromium, 'patchright-isolated')

    expect(String(protos.pageProto.evaluate)).toMatch(/isolatedContext/)
    expect(String(protos.frameProto.evaluate)).toMatch(/isolatedContext/)
    expect(String(protos.locatorProto.evaluate)).toMatch(/isolatedContext/)
  })

  it.each(DRIVERS)('$label includes downstream borrowed-cdp-lifetime.patch in compiled server code', ({ packageName }) => {
    const source = readCompiledServerCRConnection(packageName)
    const match = /this\._borrowed\s*=\s*true;[\s\S]{0,200}ConnectionEvents\.Disconnected/.exec(source)
    expect(match).not.toBeNull()
  })
})
