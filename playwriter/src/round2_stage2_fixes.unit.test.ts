import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { Hono } from 'hono'
import type { WSContext } from 'hono/ws'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { WebSocket as NodeWebSocket } from 'ws'
import { startPlayWriterCDPRelayServer, type RelayServer } from './cdp-relay.js'
import { createHumanInput } from './human-input.js'
import type { DiagnosticOutcome } from './local-diagnostics.js'
import * as relayState from './relay-state.js'
import { createCommandRouter } from './relay/command-router.js'
import { DEFAULT_EXTENSION_TIMEOUTS } from './relay/constants.js'
import { createRelayExtensionSocket } from './relay/extension-socket.js'
import {
  createAuthMiddleware,
  isLoopbackRemoteAddress,
  type RelayAppEnv,
} from './relay/http-security.js'
import { createRelayVirtualization } from './relay/virtualization.js'
import { EXTENSION_IDS } from './utils.js'

async function getFreePort(host = '127.0.0.1'): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, host, () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
    srv.on('error', reject)
  })
}

async function rawUpgradeStatus({
  host = '127.0.0.1',
  port,
  path,
  headers,
}: {
  host?: string
  port: number
  path: string
  headers: Record<string, string>
}): Promise<number> {
  return await new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port,
      path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
        ...headers,
      },
    })
    req.on('response', (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('upgrade', (_res, socket) => {
      socket.destroy()
      resolve(101)
    })
    req.on('error', reject)
    req.end()
  })
}

function createMockWs() {
  const sent: string[] = []
  const closed: Array<{ code?: number; reason?: string }> = []
  const ws = {
    send(data: string | ArrayBuffer | Uint8Array) {
      sent.push(typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString())
    },
    close(code?: number, reason?: string) {
      closed.push({ code, reason })
    },
    raw: {},
  } as unknown as WSContext
  return { ws, sent, closed }
}

describe('Round 2 Stage 2 fixes', () => {
  const servers: RelayServer[] = []
  const sockets: NodeWebSocket[] = []

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.terminate()
      } catch {}
    }
    for (const server of servers.splice(0)) {
      await server.close()
    }
  })

  // -------------------------------------------------------------------------
  // R2-S2-P1-1: /cdp/:clientId? onClose teardown after extension disconnect
  //             + forgetExtensionRuntimes clears focus & screenshot maps
  // -------------------------------------------------------------------------
  describe('R2-S2-P1-1: client onClose teardown after extension disconnect & full extension virtualization purge', () => {
    function setupCdpRouteHarness() {
      const store = relayState.createRelayStore()
      const extWs = createMockWs().ws as unknown as relayState.ExtensionSocket
      store.setState((s) =>
        relayState.addExtension(s, {
          id: 'ext-1',
          info: { browser: 'chrome', installId: 'install-1' },
          stableKey: 'install:chrome:1',
          ws: extWs,
        }),
      )

      const scopedRecorderClients = new Map<string, { extensionKey: string; targetId: string }>()
      const persistentFocus = new Map<string, Set<string>>()
      const releaseClientRecordings = vi.fn()
      const releaseClientScreencasts = vi.fn()
      const releaseClientRuntimes = vi.fn()

      const router = createCommandRouter({
        store,
        emitter: new EventEmitter(),
        timeouts: DEFAULT_EXTENSION_TIMEOUTS,
        isTokenEqual: () => true,
        humanInput: createHumanInput(),
        humanInputBySession: new Map(),
        sharedTabSessionIds: new Set(),
        scopedRecorderClients,
        ownershipKey: (sid) => `relay:${sid}`,
        getExtensionConnection: () => store.getState().extensions.values().next().value ?? null,
        canClientSeeTarget: () => true,
        sendToPlaywright: vi.fn(),
        sendToExtension: vi.fn(async () => ({})),
        logCdpJson: vi.fn(),
        logCdpMessage: vi.fn(),
        executionRuns: { current: () => undefined } as any,
        setExecutionTarget: vi.fn(),
        extensionDownloadBehavior: new Map(),
        applyDownloadBehaviorToTargets: vi.fn(async () => {}),
        screencasts: new Map(),
        nativeRecordings: new Map(),
        runtimes: new Map(),
        persistentFocus,
        executingSessions: new Map(),
        screenshotQueues: new Map(),
        applyScreencast: vi.fn(async () => {}),
        releaseClientRecordings,
        releaseClientScreencasts,
        releaseClientRuntimes,
        focusTab: vi.fn(async () => {}),
        enableRuntime: vi.fn(async () => ({})),
      })

      let wsFactory: ((c: any) => any) | undefined
      const fakeApp = {
        get: (_path: string, _mw: any, handler: any) => {
          wsFactory = handler
        },
      } as any
      router.registerCdpRoute(fakeApp, (factory: any) => factory)

      const makeCtx = (clientId: string) => ({
        req: {
          param: () => clientId,
          url: `http://127.0.0.1:19989/cdp/${clientId}`,
        },
      })

      return {
        store,
        scopedRecorderClients,
        persistentFocus,
        releaseClientRecordings,
        releaseClientScreencasts,
        releaseClientRuntimes,
        wsFactory: wsFactory!,
        makeCtx,
      }
    }

    test('onClose still tears down client resources after extension disconnect removed client from store', async () => {
      const {
        store,
        scopedRecorderClients,
        persistentFocus,
        releaseClientRecordings,
        releaseClientScreencasts,
        releaseClientRuntimes,
        wsFactory,
        makeCtx,
      } = setupCdpRouteHarness()

      const client = createMockWs()
      const handlers = wsFactory(makeCtx('client-a'))
      await handlers.onOpen({}, client.ws)
      expect(store.getState().playwrightClients.get('client-a')?.ws).toBe(client.ws)

      scopedRecorderClients.set('client-a', { extensionKey: 'install:chrome:1', targetId: 't-1' })
      persistentFocus.set('ext-1\0tab-1', new Set(['client-a']))
      persistentFocus.set('ext-2\0tab-2', new Set(['client-a', 'client-other']))

      // Simulate extension disconnect: removeExtension removes the extension and its bound clients atomically
      // BEFORE client.ws fires onClose asynchronously.
      store.setState((s) => relayState.removeExtension(s, { extensionId: 'ext-1' }))
      expect(store.getState().playwrightClients.has('client-a')).toBe(false)

      // Now client socket onClose fires: all per-client resources MUST still be released.
      handlers.onClose()

      expect(scopedRecorderClients.has('client-a')).toBe(false)
      expect(persistentFocus.has('ext-1\0tab-1')).toBe(false)
      expect(persistentFocus.get('ext-2\0tab-2')).toEqual(new Set(['client-other']))
      expect(releaseClientScreencasts).toHaveBeenCalledWith('client-a')
      expect(releaseClientRecordings).toHaveBeenCalledWith('client-a')
      expect(releaseClientRuntimes).toHaveBeenCalledWith('client-a')
    })

    test('duplicate 4004 rejection and superseded socket onClose do not evict or clean up a live replacement client', async () => {
      const {
        store,
        scopedRecorderClients,
        persistentFocus,
        releaseClientRecordings,
        releaseClientScreencasts,
        releaseClientRuntimes,
        wsFactory,
        makeCtx,
      } = setupCdpRouteHarness()

      // Connect original client
      const first = createMockWs()
      const firstHandlers = wsFactory(makeCtx('client-b'))
      await firstHandlers.onOpen({}, first.ws)

      // Duplicate 4004 while live -> onClose must be a no-op
      const dup = createMockWs()
      const dupHandlers = wsFactory(makeCtx('client-b'))
      await dupHandlers.onOpen({}, dup.ws)
      expect(dup.closed).toEqual([{ code: 4004, reason: 'Duplicate Playwright clientId' }])

      scopedRecorderClients.set('client-b', { extensionKey: 'install:chrome:1', targetId: 't-1' })
      persistentFocus.set('ext-1\0tab-1', new Set(['client-b']))

      dupHandlers.onClose()
      expect(store.getState().playwrightClients.get('client-b')?.ws).toBe(first.ws)
      expect(scopedRecorderClients.has('client-b')).toBe(true)
      expect(persistentFocus.get('ext-1\0tab-1')?.has('client-b')).toBe(true)
      expect(releaseClientScreencasts).not.toHaveBeenCalled()
      expect(releaseClientRecordings).not.toHaveBeenCalled()
      expect(releaseClientRuntimes).not.toHaveBeenCalled()

      // Extension disconnects, removing first client from store, then new extension + replacement client-b connects
      // BEFORE first socket's onClose fires.
      store.setState((s) => relayState.removeExtension(s, { extensionId: 'ext-1' }))
      store.setState((s) =>
        relayState.addExtension(s, {
          id: 'ext-2',
          info: { browser: 'chrome', installId: 'install-1' },
          stableKey: 'install:chrome:1',
          ws: createMockWs().ws as unknown as relayState.ExtensionSocket,
        }),
      )

      const replacement = createMockWs()
      const replacementHandlers = wsFactory(makeCtx('client-b'))
      await replacementHandlers.onOpen({}, replacement.ws)
      expect(store.getState().playwrightClients.get('client-b')?.ws).toBe(replacement.ws)

      // Late onClose from first socket must NOT touch replacement client's store entry or resources
      firstHandlers.onClose()
      expect(store.getState().playwrightClients.get('client-b')?.ws).toBe(replacement.ws)
      expect(scopedRecorderClients.has('client-b')).toBe(true)
      expect(persistentFocus.get('ext-1\0tab-1')?.has('client-b')).toBe(true)
      expect(releaseClientScreencasts).not.toHaveBeenCalled()
      expect(releaseClientRecordings).not.toHaveBeenCalled()
      expect(releaseClientRuntimes).not.toHaveBeenCalled()
    })

    test('forgetExtensionRuntimes purges runtimes, persistentFocus, focusedTabs, focusUpdates, and screenshotQueues for that extension only', () => {
      const virtualization = createRelayVirtualization({
        sendToExtension: vi.fn(async () => ({})),
        getPageTargetSessionIds: () => [],
        emitter: new EventEmitter(),
      })

      virtualization.runtimes.set('ext-1\0tab-1', {
        enabled: Promise.resolve(),
        contexts: new Map(),
        holders: new Set(['c1']),
      })
      virtualization.runtimes.set('ext-2\0tab-1', {
        enabled: Promise.resolve(),
        contexts: new Map(),
        holders: new Set(['c2']),
      })

      virtualization.persistentFocus.set('ext-1\0tab-1', new Set(['c1']))
      virtualization.persistentFocus.set('ext-2\0tab-1', new Set(['c2']))

      virtualization.focusedTabs.set('ext-1\0tab-1', new Set(['session-1']))
      virtualization.focusedTabs.set('ext-2\0tab-1', new Set(['session-2']))

      virtualization.focusUpdates.set('ext-1\0tab-1', Promise.resolve())
      virtualization.focusUpdates.set('ext-2\0tab-1', Promise.resolve())

      virtualization.screenshotQueues.set('ext-1\0tab-1', Promise.resolve())
      virtualization.screenshotQueues.set('ext-2\0tab-1', Promise.resolve())

      // Also ensure extension-socket onClose invokes forgetExtensionRuntimes
      const store = relayState.createRelayStore()
      const extSocket = createRelayExtensionSocket({
        store,
        emitter: new EventEmitter(),
        timeouts: DEFAULT_EXTENSION_TIMEOUTS,
        labels: new Map(),
        humanInput: createHumanInput(),
        isStopping: () => false,
        getExtensionConnection: (id) => (id ? store.getState().extensions.get(id) ?? null : null),
        canClientSeeTarget: () => true,
        sendToPlaywright: vi.fn(),
        sendTargetInfoChanged: vi.fn(),
        logCdpJson: vi.fn(),
        logCdpMessage: vi.fn(),
        trackRuntimeEvent: vi.fn(),
        forgetExtensionRuntimes: virtualization.forgetExtensionRuntimes,
        forgetTargetSessions: virtualization.forgetTargetSessions,
        extensionDownloadBehavior: virtualization.extensionDownloadBehavior,
        applyDownloadBehaviorToTargets: vi.fn(async () => {}),
        screencasts: virtualization.screencasts,
        nativeRecordings: virtualization.nativeRecordings,
        getExecutorManager: vi.fn(async () => ({}) as any),
        notifyTabAssignments: vi.fn(),
        changeTabAssignment: vi.fn(),
        getExecutionRuns: () => ({ cancelForTarget: () => [] }) as any,
        publishExecutionBadge: vi.fn(),
      })

      const extHandlers = extSocket.createExtensionSocketHandlers({
        connectionId: 'ext-1',
        initialInfo: { browser: 'chrome', installId: 'inst-1' },
      })
      extHandlers.onOpen(createMockWs().ws as unknown as relayState.ExtensionSocket)
      extHandlers.onClose({ code: 1006, reason: 'Abnormal Closure' })

      expect(virtualization.runtimes.has('ext-1\0tab-1')).toBe(false)
      expect(virtualization.persistentFocus.has('ext-1\0tab-1')).toBe(false)
      expect(virtualization.focusedTabs.has('ext-1\0tab-1')).toBe(false)
      expect(virtualization.focusUpdates.has('ext-1\0tab-1')).toBe(false)
      expect(virtualization.screenshotQueues.has('ext-1\0tab-1')).toBe(false)

      // Unrelated extension entries stay intact
      expect(virtualization.runtimes.has('ext-2\0tab-1')).toBe(true)
      expect(virtualization.persistentFocus.has('ext-2\0tab-1')).toBe(true)
      expect(virtualization.focusedTabs.has('ext-2\0tab-1')).toBe(true)
      expect(virtualization.focusUpdates.has('ext-2\0tab-1')).toBe(true)
      expect(virtualization.screenshotQueues.has('ext-2\0tab-1')).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // R2-S2-P1-2: IPv4-mapped IPv6 loopback ::ffff:127.0.0.1 acceptance
  // -------------------------------------------------------------------------
  describe('R2-S2-P1-2: isLoopbackRemoteAddress accepts ::ffff:127.0.0.1 on /extension and legacy /recorder/tab/*', () => {
    test('isLoopbackRemoteAddress accepts IPv4, IPv6, and IPv4-mapped IPv6 loopback only', () => {
      expect(isLoopbackRemoteAddress('127.0.0.1')).toBe(true)
      expect(isLoopbackRemoteAddress('::1')).toBe(true)
      expect(isLoopbackRemoteAddress('::ffff:127.0.0.1')).toBe(true)

      expect(isLoopbackRemoteAddress(undefined)).toBe(false)
      expect(isLoopbackRemoteAddress('')).toBe(false)
      expect(isLoopbackRemoteAddress('127.0.0.2')).toBe(false)
      expect(isLoopbackRemoteAddress('::ffff:127.0.0.2')).toBe(false)
      expect(isLoopbackRemoteAddress('192.168.1.1')).toBe(false)
      expect(isLoopbackRemoteAddress('::ffff:192.168.1.1')).toBe(false)
      expect(isLoopbackRemoteAddress('::ffff:10.0.0.1')).toBe(false)
      expect(isLoopbackRemoteAddress('203.0.113.5')).toBe(false)
      expect(isLoopbackRemoteAddress('::')).toBe(false)
    })

    test('/extension accepts IPv4 client (::ffff:127.0.0.1) on dual-stack :: listener while enforcing forwarding/Host/Origin checks', async () => {
      let port: number
      try {
        port = await getFreePort('::')
      } catch {
        // Skip only if IPv6 dual-stack sockets are unavailable in the environment
        return
      }
      const server = await startPlayWriterCDPRelayServer({ port, host: '::' })
      servers.push(server)
      const validOrigin = `chrome-extension://${EXTENSION_IDS[0]}`

      // IPv4 connection to :: dual-stack listener arrives with remote.address === '::ffff:127.0.0.1'
      const okStatus = await rawUpgradeStatus({
        host: '127.0.0.1',
        port,
        path: '/extension?browser=chrome&installId=dual-stack-test',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: validOrigin,
        },
      })
      expect(okStatus).toBe(101)

      // Forwarding headers, bad Host, and bad Origin remain blocked
      expect(
        await rawUpgradeStatus({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: validOrigin,
            'X-Forwarded-For': '203.0.113.5',
          },
        }),
      ).toBe(403)

      expect(
        await rawUpgradeStatus({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: {
            Host: `evil.example.com:${port}`,
            Origin: validOrigin,
          },
        }),
      ).toBe(403)

      expect(
        await rawUpgradeStatus({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: 'https://evil.example.com',
          },
        }),
      ).toBe(403)
    })

    test('legacy /recorder/tab/start accepts ::ffff:127.0.0.1 and rejects non-loopback or forwarded requests', async () => {
      const store = relayState.createRelayStore()
      store.setState((s) =>
        relayState.addExtension(s, {
          id: 'legacy-ext',
          info: { browser: 'chrome', installId: 'legacy-install' },
          stableKey: 'install:chrome:legacy-install',
          ws: createMockWs().ws as unknown as relayState.ExtensionSocket,
        }),
      )

      const makeAppWithRemote = (remoteAddress: string) => {
        const app = new Hono<RelayAppEnv>()
        const { privilegedRouteMiddleware } = createAuthMiddleware({
          token: 'relay-secret',
          extensionRecorderToken: 'ext-recorder-secret',
          store,
          getConnInfo: (() => ({ remote: { address: remoteAddress } })) as any,
        })
        app.use('/recorder/*', privilegedRouteMiddleware)
        app.post('/recorder/tab/start', (c) => c.json({ ok: true }))
        return app
      }

      const validOrigin = `chrome-extension://${EXTENSION_IDS[0]}`
      const makeRequest = (extraHeaders: Record<string, string> = {}) =>
        new Request('http://127.0.0.1:19989/recorder/tab/start', {
          method: 'POST',
          headers: {
            Host: '127.0.0.1:19989',
            Origin: validOrigin,
            'Sec-Fetch-Site': 'cross-site',
            'Content-Type': 'application/json',
            ...extraHeaders,
          },
          body: JSON.stringify({ installId: 'legacy-install' }),
        })

      // ::ffff:127.0.0.1 allowed for legacy extension without RECORDER_AUTH_CAPABILITY
      const mappedRes = await makeAppWithRemote('::ffff:127.0.0.1').fetch(makeRequest())
      expect(mappedRes.status).toBe(200)

      // Non-loopback IPv4-mapped IPv6 address rejected
      const remoteRes = await makeAppWithRemote('::ffff:192.168.1.10').fetch(makeRequest())
      expect(remoteRes.status).toBe(401)

      // Forwarding header rejected even from ::ffff:127.0.0.1
      const forwardedRes = await makeAppWithRemote('::ffff:127.0.0.1').fetch(
        makeRequest({ 'X-Forwarded-For': '203.0.113.5' }),
      )
      expect(forwardedRes.status).toBe(401)
    })
  })

  // -------------------------------------------------------------------------
  // R2-S2-P1-3: relayServer.close() rejects pendingRequests & clears timers
  // -------------------------------------------------------------------------
  describe('R2-S2-P1-3: relayServer.close() immediately rejects in-flight pendingRequests and clears timers', () => {
    test('rejects pending extension command with Server stopped and prevents timeout timer from firing', async () => {
      const port = await getFreePort()
      const diagnosticEvents: Array<{ name: string; outcome: DiagnosticOutcome }> = []
      const errorLogs: unknown[][] = []

      const server = await startPlayWriterCDPRelayServer({
        port,
        extensionTimeouts: { command: 250 },
        diagnostics: (name, outcome) => {
          diagnosticEvents.push({ name, outcome })
        },
        logger: {
          log: () => {},
          error: (...args: unknown[]) => {
            errorLogs.push(args)
          },
        },
      })
      servers.push(server)

      const extWs = new NodeWebSocket(`ws://127.0.0.1:${port}/extension?browser=chrome&installId=close-timer-test`, {
        headers: { Origin: `chrome-extension://${EXTENSION_IDS[0]}` },
      })
      sockets.push(extWs)
      await new Promise<void>((resolve, reject) => {
        extWs.once('open', () => resolve())
        extWs.once('error', reject)
      })

      const cdpWs = new NodeWebSocket(`ws://127.0.0.1:${port}/cdp/client-close-timer`)
      sockets.push(cdpWs)
      await new Promise<void>((resolve, reject) => {
        cdpWs.once('open', () => resolve())
        cdpWs.once('error', reject)
      })

      // Announce a page target so Page.reload forwards to extension
      extWs.send(
        JSON.stringify({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'page-s1',
              targetInfo: {
                targetId: 'page-t1',
                type: 'page',
                title: 'Test',
                url: 'https://example.test',
                attached: true,
                canAccessOpener: false,
              },
              waitingForDebugger: false,
            },
          },
        }),
      )
      await new Promise((r) => setTimeout(r, 30))

      // Wait until extension receives the forwarded command (confirming it is in ext.pendingRequests with an active timer)
      const receivedByExtension = new Promise<void>((resolve) => {
        extWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString())
          if (msg.method === 'forwardCDPCommand' && msg.params?.method === 'Page.reload') {
            resolve()
          }
        })
      })

      cdpWs.send(
        JSON.stringify({
          id: 1,
          sessionId: 'page-s1',
          method: 'Page.reload',
          params: {},
        }),
      )
      await receivedByExtension

      // Extension deliberately does NOT respond. Now close the relay server.
      const closedAt = Date.now()
      await server.close()
      servers.pop()
      const closeDurationMs = Date.now() - closedAt

      expect(closeDurationMs).toBeLessThan(200)
      // Pending request was rejected immediately with 'disconnected'
      expect(diagnosticEvents).toContainEqual({ name: 'extension.command', outcome: 'disconnected' })

      // Allow microtasks to flush so command-router catch handler logs the rejection error
      await new Promise((r) => setTimeout(r, 10))
      const hasServerStoppedError = errorLogs.some((args) =>
        args.some((arg) => arg instanceof Error && arg.message === 'Server stopped'),
      )
      expect(hasServerStoppedError).toBe(true)

      // Wait longer than the 250ms command timeout: if the timeout timer had been stranded,
      // it would fire and emit an ('extension.command', 'timeout') diagnostic.
      await new Promise((r) => setTimeout(r, 350))
      expect(diagnosticEvents).not.toContainEqual({ name: 'extension.command', outcome: 'timeout' })
    })
  })
})
