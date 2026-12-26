import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { Hono } from 'hono'
import type { WSContext } from 'hono/ws'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { WebSocket as NodeWebSocket } from 'ws'
import { startPlayWriterCDPRelayServer, type RelayServer } from './cdp-relay.js'
import { createHumanInput } from './human-input.js'
import * as relayState from './relay-state.js'
import {
  isBlockedRemoteIpAddress,
  parseRemoteControlUrl,
} from './remote-control.js'
import { createCliRoutes } from './relay/cli-routes.js'
import { createCommandRouter } from './relay/command-router.js'
import { DEFAULT_EXTENSION_TIMEOUTS } from './relay/constants.js'
import { createRelayExtensionSocket } from './relay/extension-socket.js'
import type { RelayAppEnv } from './relay/http-security.js'
import { createRemoteDialLookup } from './relay/remote-dialer.js'
import { createRelaySessionStore } from './relay/session-store.js'
import { createRelayVirtualization } from './relay/virtualization.js'
import { EXTENSION_IDS } from './utils.js'

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
    srv.on('error', reject)
  })
}

async function rawUpgradeStatus({
  port,
  path,
  headers,
}: {
  port: number
  path: string
  headers: Record<string, string>
}): Promise<number> {
  return await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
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

describe('Round 1 Stage 2 fixes', () => {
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
  // S2-P0-1: SSRF and plaintext outbound dialing in Remote Control
  // -------------------------------------------------------------------------
  describe('S2-P0-1: remote control URL and DNS SSRF protection', () => {
    test('rejects plaintext http/ws unless origin matches explicit baseUrl', () => {
      expect(() => parseRemoteControlUrl('http://playwriter.dev/remote-control#abc123')).toThrow(
        'Invalid remote control URL protocol: http: (expected https:// or wss://)',
      )
      expect(() => parseRemoteControlUrl('ws://playwriter.dev/tunnel/abc123/extension')).toThrow(
        'Invalid remote control URL protocol: ws: (expected https:// or wss://)',
      )
      expect(() =>
        parseRemoteControlUrl('http://127.0.0.1:9999/remote-control#abc123', { baseUrl: 'http://127.0.0.1:8787' }),
      ).toThrow('Invalid remote control URL protocol: http: (expected https:// or wss://)')

      expect(
        parseRemoteControlUrl('http://127.0.0.1:8787/remote-control#abc123', { baseUrl: 'http://127.0.0.1:8787' }),
      ).toEqual({
        wsUrl: 'ws://127.0.0.1:8787/tunnel/abc123/extension',
        host: '127.0.0.1:8787',
      })
      expect(
        parseRemoteControlUrl('ws://127.0.0.1:8787/tunnel/abc123/extension', { baseUrl: 'http://127.0.0.1:8787' }),
      ).toEqual({
        wsUrl: 'ws://127.0.0.1:8787/tunnel/abc123/extension',
        host: '127.0.0.1:8787',
      })
      expect(parseRemoteControlUrl('abc123', { baseUrl: 'http://localhost:8787' })).toEqual({
        wsUrl: 'ws://localhost:8787/tunnel/abc123/extension',
        host: 'localhost:8787',
      })
    })

    test('rejects literal loopback, private, link-local, unspecified, CGNAT, and localhost hosts', () => {
      const blockedUrls = [
        'https://localhost/extension',
        'wss://sub.localhost/extension',
        'https://localhost./extension',
        'https://127.0.0.1/extension',
        'wss://127.0.0.1:19989/extension',
        'https://0.0.0.0/extension',
        'https://10.0.0.1/extension',
        'https://172.16.0.1/extension',
        'https://172.31.255.254/extension',
        'https://192.168.1.1/extension',
        'https://169.254.169.254/latest/meta-data/',
        'https://100.64.0.1/extension',
        'https://100.127.255.254/extension',
        'wss://[::1]:19989/extension',
        'wss://[::]/extension',
        'wss://[fe80::1]/extension',
        'wss://[fc00::1]/extension',
        'wss://[fd12:3456::1]/extension',
        'wss://[::ffff:127.0.0.1]/extension',
        'wss://[::ffff:169.254.169.254]/extension',
        'wss://[::ffff:10.0.0.1]/extension',
        'wss://[::ffff:172.16.0.1]/extension',
        'wss://[::ffff:192.168.1.1]/extension',
        'wss://[::ffff:100.64.0.1]/extension',
      ]
      for (const candidate of blockedUrls) {
        expect(() => parseRemoteControlUrl(candidate), candidate).toThrow('Remote control host is not allowed')
      }

      // Public IPs and domains remain allowed over TLS
      expect(parseRemoteControlUrl('wss://1.1.1.1/extension').wsUrl).toBe('wss://1.1.1.1/extension')
      expect(parseRemoteControlUrl('wss://172.15.255.254/extension').wsUrl).toBe('wss://172.15.255.254/extension')
      expect(parseRemoteControlUrl('wss://172.32.0.1/extension').wsUrl).toBe('wss://172.32.0.1/extension')
      expect(parseRemoteControlUrl('wss://100.63.255.254/extension').wsUrl).toBe('wss://100.63.255.254/extension')
      expect(parseRemoteControlUrl('wss://100.128.0.1/extension').wsUrl).toBe('wss://100.128.0.1/extension')
      expect(parseRemoteControlUrl('wss://[2606:4700:4700::1111]/extension').wsUrl).toBe(
        'wss://[2606:4700:4700::1111]/extension',
      )
    })

    test('createRemoteDialLookup blocks private/reserved DNS resolutions (both single and all:true) unless origin matches allowedBaseUrl', () => {
      const blockedIps = [
        '127.0.0.1',
        '0.0.0.0',
        '169.254.169.254',
        '10.1.2.3',
        '172.16.5.6',
        '192.168.0.10',
        '100.64.0.1',
        '::1',
        '::',
        'fe80::1',
        'fc00::1',
        'fd00::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:10.0.0.1',
        '::ffff:172.16.0.1',
        '::ffff:192.168.1.1',
        '::ffff:100.64.0.1',
      ]
      for (const ip of blockedIps) {
        expect(isBlockedRemoteIpAddress(ip), ip).toBe(true)

        const lookupSingle = createRemoteDialLookup({
          wsUrl: 'wss://rebind.example.com/extension',
          allowedBaseUrl: null,
          dnsLookup: ((_host: string, _opts: any, cb: any) => cb(null, ip, ip.includes(':') ? 6 : 4)) as any,
        })!
        const singleCb = vi.fn()
        lookupSingle('rebind.example.com', {}, singleCb as any)
        expect(singleCb).toHaveBeenCalledTimes(1)
        expect(singleCb.mock.calls[0][0]).toBeInstanceOf(Error)
        expect(singleCb.mock.calls[0][0].code).toBe('ERR_REMOTE_DIAL_BLOCKED_IP')

        const lookupAll = createRemoteDialLookup({
          wsUrl: 'wss://rebind.example.com/extension',
          allowedBaseUrl: null,
          dnsLookup: ((_host: string, _opts: any, cb: any) =>
            cb(null, [
              { address: '1.1.1.1', family: 4 },
              { address: ip, family: ip.includes(':') ? 6 : 4 },
            ])) as any,
        })!
        const allCb = vi.fn()
        lookupAll('rebind.example.com', { all: true }, allCb as any)
        expect(allCb).toHaveBeenCalledTimes(1)
        expect(allCb.mock.calls[0][0]).toBeInstanceOf(Error)
      }

      // Public resolution passes
      const lookupPublic = createRemoteDialLookup({
        wsUrl: 'wss://public.example.com/extension',
        allowedBaseUrl: null,
        dnsLookup: ((_host: string, _opts: any, cb: any) => cb(null, '93.184.216.34', 4)) as any,
      })!
      const publicCb = vi.fn()
      lookupPublic('public.example.com', {}, publicCb as any)
      expect(publicCb).toHaveBeenCalledWith(null, '93.184.216.34', 4)

      // Matching allowedBaseUrl permits loopback for local test servers
      const lookupLocalAllowed = createRemoteDialLookup({
        wsUrl: 'ws://127.0.0.1:8787/tunnel/abc/extension',
        allowedBaseUrl: 'http://127.0.0.1:8787',
        dnsLookup: ((_host: string, _opts: any, cb: any) => cb(null, '127.0.0.1', 4)) as any,
      })!
      const localCb = vi.fn()
      lookupLocalAllowed('127.0.0.1', {}, localCb as any)
      expect(localCb).toHaveBeenCalledWith(null, '127.0.0.1', 4)
    })
  })

  // -------------------------------------------------------------------------
  // S2-P0-2: Session-owned tab isolation bypass in routeCdpCommand
  // -------------------------------------------------------------------------
  describe('S2-P0-2: routeCdpCommand checks all three target references independently', () => {
    function setupRouter() {
      const store = relayState.createRelayStore()
      const extWs = createMockWs().ws as unknown as relayState.ExtensionSocket
      const clientWs = createMockWs().ws
      store.setState((s) => {
        let next = relayState.addExtension(s, {
          id: 'ext-1',
          info: { browser: 'chrome' },
          stableKey: 'install:chrome:1',
          ws: extWs,
        })
        next = relayState.addTarget(next, {
          extensionId: 'ext-1',
          sessionId: 'own-sid',
          targetId: 'own-tid',
          targetInfo: { targetId: 'own-tid', type: 'page', title: 'Own', url: 'https://own.test', attached: true, canAccessOpener: false },
          ownerKey: 'relay:1',
        })
        next = relayState.addTarget(next, {
          extensionId: 'ext-1',
          sessionId: 'victim-sid',
          targetId: 'victim-tid',
          targetInfo: { targetId: 'victim-tid', type: 'page', title: 'Victim', url: 'https://victim.test', attached: true, canAccessOpener: false },
          ownerKey: 'relay:2',
        })
        next = relayState.addPlaywrightClient(next, {
          id: 'client-1',
          extensionId: 'ext-1',
          ws: clientWs,
          sessionId: '1',
        })
        return next
      })
      const sendToExtension = vi.fn(async () => ({ ok: true }))
      const router = createCommandRouter({
        store,
        emitter: new EventEmitter(),
        timeouts: DEFAULT_EXTENSION_TIMEOUTS,
        isTokenEqual: () => true,
        humanInput: createHumanInput(),
        humanInputBySession: new Map(),
        sharedTabSessionIds: new Set(),
        scopedRecorderClients: new Map(),
        ownershipKey: (sid) => `relay:${sid}`,
        getExtensionConnection: (id) => (id ? store.getState().extensions.get(id) ?? null : null),
        canClientSeeTarget: ({ client, target }) => !target.ownerKey || target.ownerKey === `relay:${client.sessionId}`,
        sendToPlaywright: vi.fn(),
        sendToExtension,
        logCdpJson: vi.fn(),
        logCdpMessage: vi.fn(),
        executionRuns: { current: () => undefined } as any,
        setExecutionTarget: vi.fn(),
        extensionDownloadBehavior: new Map(),
        applyDownloadBehaviorToTargets: vi.fn(async () => {}),
        screencasts: new Map(),
        nativeRecordings: new Map(),
        runtimes: new Map(),
        persistentFocus: new Map(),
        executingSessions: new Map(),
        screenshotQueues: new Map(),
        applyScreencast: vi.fn(async () => {}),
        releaseClientRecordings: vi.fn(),
        releaseClientScreencasts: vi.fn(),
        releaseClientRuntimes: vi.fn(),
        focusTab: vi.fn(async () => {}),
        enableRuntime: vi.fn(async () => ({})),
      })
      return { router, sendToExtension }
    }

    test('blocks Bypass A: own/fake outer sessionId + victim params.targetId', async () => {
      const { router, sendToExtension } = setupRouter()
      await expect(
        router.routeCdpCommand({
          extensionId: 'ext-1',
          clientId: 'client-1',
          method: 'Target.closeTarget',
          sessionId: 'own-sid',
          params: { targetId: 'victim-tid' },
        }),
      ).rejects.toThrow('Tab victim-tid belongs to another Better Playwriter session')

      await expect(
        router.routeCdpCommand({
          extensionId: 'ext-1',
          clientId: 'client-1',
          method: 'Target.activateTarget',
          sessionId: 'nonexistent-sid',
          params: { targetId: 'victim-tid' },
        }),
      ).rejects.toThrow('Tab victim-tid belongs to another Better Playwriter session')
      expect(sendToExtension).not.toHaveBeenCalled()
    })

    test('blocks Bypass B: victim outer sessionId + own/fake params.sessionId', async () => {
      const { router, sendToExtension } = setupRouter()
      await expect(
        router.routeCdpCommand({
          extensionId: 'ext-1',
          clientId: 'client-1',
          method: 'Runtime.evaluate',
          sessionId: 'victim-sid',
          params: { sessionId: 'own-sid', expression: 'document.cookie' } as any,
        }),
      ).rejects.toThrow('Tab victim-tid belongs to another Better Playwriter session')

      await expect(
        router.routeCdpCommand({
          extensionId: 'ext-1',
          clientId: 'client-1',
          method: 'Runtime.evaluate',
          sessionId: 'victim-sid',
          params: { sessionId: 'nonexistent-sid', expression: '1+1' } as any,
        }),
      ).rejects.toThrow('Tab victim-tid belongs to another Better Playwriter session')
      expect(sendToExtension).not.toHaveBeenCalled()
    })

    test('blocks victim params.sessionId and allows own target', async () => {
      const { router, sendToExtension } = setupRouter()
      await expect(
        router.routeCdpCommand({
          extensionId: 'ext-1',
          clientId: 'client-1',
          method: 'Target.sendMessageToTarget',
          params: { sessionId: 'victim-sid', message: '{}' } as any,
        }),
      ).rejects.toThrow('Tab victim-tid belongs to another Better Playwriter session')
      expect(sendToExtension).not.toHaveBeenCalled()

      await expect(
        router.routeCdpCommand({
          extensionId: 'ext-1',
          clientId: 'client-1',
          method: 'Page.reload',
          sessionId: 'own-sid',
          params: {},
        }),
      ).resolves.toEqual({ ok: true })
      expect(sendToExtension).toHaveBeenCalledTimes(1)
    })
  })

  // -------------------------------------------------------------------------
  // S2-P0-3: /extension WebSocket proxy-forwarding-header and Host checks
  // -------------------------------------------------------------------------
  describe('S2-P0-3: /extension rejects proxy forwarding headers and non-local Host', () => {
    test('rejects forwarding headers and invalid Host even with a valid token', async () => {
      const port = await getFreePort()
      const token = 'secret-relay-token'
      const server = await startPlayWriterCDPRelayServer({ port, token })
      servers.push(server)
      const validOrigin = `chrome-extension://${EXTENSION_IDS[0]}`

      for (const [headerName, headerValue] of [
        ['X-Forwarded-For', '203.0.113.5'],
        ['X-Forwarded-Host', 'relay.example.com'],
        ['Forwarded', 'for=203.0.113.5'],
        ['CF-Connecting-IP', '203.0.113.5'],
      ]) {
        const status = await rawUpgradeStatus({
          port,
          path: `/extension?token=${token}`,
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: validOrigin,
            [headerName]: headerValue,
          },
        })
        expect(status, headerName).toBe(403)
      }

      // Non-localhost Host must be rejected on /extension even when a valid token passes global host middleware
      const badHostStatus = await rawUpgradeStatus({
        port,
        path: `/extension?token=${token}`,
        headers: {
          Host: `evil.example.com:${port}`,
          Origin: validOrigin,
        },
      })
      expect(badHostStatus).toBe(403)

      // Legitimate local extension upgrade succeeds
      const okStatus = await rawUpgradeStatus({
        port,
        path: `/extension?browser=chrome&installId=test-1`,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: validOrigin,
        },
      })
      expect(okStatus).toBe(101)
    })
  })

  // -------------------------------------------------------------------------
  // S2-P1-1: Duplicate /cdp/:clientId? 4004 rejection does not tear down live client
  // -------------------------------------------------------------------------
  describe('S2-P1-1: duplicate /cdp clientId 4004 rejection leaves live client intact', () => {
    test('duplicate onClose does not remove live client or release its resources', async () => {
      const store = relayState.createRelayStore()
      const extWs = createMockWs().ws as unknown as relayState.ExtensionSocket
      store.setState((s) =>
        relayState.addExtension(s, {
          id: 'ext-1',
          info: { browser: 'chrome' },
          stableKey: 'install:chrome:1',
          ws: extWs,
        }),
      )

      const scopedRecorderClients = new Map([['dup-client', { extensionKey: 'install:chrome:1', targetId: 't1' }]])
      const persistentFocus = new Map([['ext-1\0tab-1', new Set(['dup-client'])]])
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
        getExtensionConnection: () => store.getState().extensions.get('ext-1') ?? null,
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

      const makeCtx = () => ({
        req: {
          param: () => 'dup-client',
          url: 'http://127.0.0.1:19989/cdp/dup-client',
        },
      })

      const live = createMockWs()
      const liveHandlers = wsFactory!(makeCtx())
      await liveHandlers.onOpen({}, live.ws)
      expect(store.getState().playwrightClients.get('dup-client')?.ws).toBe(live.ws)

      const duplicate = createMockWs()
      const dupHandlers = wsFactory!(makeCtx())
      await dupHandlers.onOpen({}, duplicate.ws)
      expect(duplicate.closed).toEqual([{ code: 4004, reason: 'Duplicate Playwright clientId' }])

      // Duplicate socket closes: MUST NOT evict or clean up live client
      dupHandlers.onClose()
      expect(store.getState().playwrightClients.get('dup-client')?.ws).toBe(live.ws)
      expect(scopedRecorderClients.has('dup-client')).toBe(true)
      expect(persistentFocus.get('ext-1\0tab-1')?.has('dup-client')).toBe(true)
      expect(releaseClientRecordings).not.toHaveBeenCalled()
      expect(releaseClientScreencasts).not.toHaveBeenCalled()
      expect(releaseClientRuntimes).not.toHaveBeenCalled()

      // When live client closes, cleanup runs normally
      liveHandlers.onClose()
      expect(store.getState().playwrightClients.has('dup-client')).toBe(false)
      expect(scopedRecorderClients.has('dup-client')).toBe(false)
      expect(persistentFocus.has('ext-1\0tab-1')).toBe(false)
      expect(releaseClientRecordings).toHaveBeenCalledWith('dup-client')
      expect(releaseClientScreencasts).toHaveBeenCalledWith('dup-client')
      expect(releaseClientRuntimes).toHaveBeenCalledWith('dup-client')
    })
  })

  // -------------------------------------------------------------------------
  // S2-P1-2: assignLocalTab releases virtualization state & clears announcedSessions children
  // -------------------------------------------------------------------------
  describe('S2-P1-2: tab reassignment cleans up virtualization state and announcedSessions children', () => {
    test('announceTabAssignment releases runtimes, screencasts, recordings, and persistentFocus for parent and child targets', async () => {
      const store = relayState.createRelayStore()
      const extWs = createMockWs().ws as unknown as relayState.ExtensionSocket
      const evictedWs = createMockWs().ws
      const winnerWs = createMockWs().ws
      store.setState((s) => {
        let next = relayState.addExtension(s, {
          id: 'ext-1',
          info: { browser: 'chrome' },
          stableKey: 'install:chrome:1',
          ws: extWs,
        })
        next = relayState.addTarget(next, {
          extensionId: 'ext-1',
          sessionId: 'page-sid',
          targetId: 'page-tid',
          targetInfo: { targetId: 'page-tid', type: 'page', title: 'Page', url: 'https://a.test', attached: true, canAccessOpener: false },
        })
        next = relayState.addTarget(next, {
          extensionId: 'ext-1',
          sessionId: 'iframe-sid',
          targetId: 'iframe-tid',
          parentSessionId: 'page-sid',
          targetInfo: { targetId: 'iframe-tid', type: 'iframe', title: 'Frame', url: 'https://b.test', attached: true, canAccessOpener: false },
        })
        next = relayState.addPlaywrightClient(next, {
          id: 'client-evicted',
          extensionId: 'ext-1',
          ws: evictedWs,
          sessionId: '1',
        })
        next = relayState.addPlaywrightClient(next, {
          id: 'client-winner',
          extensionId: 'ext-1',
          ws: winnerWs,
          sessionId: '2',
        })
        return next
      })

      const forwarded: Array<{ sessionId?: string; method?: string; params?: any }> = []
      const sendToExtension = vi.fn(async ({ params }: any) => {
        forwarded.push(params)
        return {}
      })
      const virtualization = createRelayVirtualization({
        sendToExtension,
        getPageTargetSessionIds: () => ['page-sid'],
        emitter: new EventEmitter(),
      })

      // Populate virtualization state for parent and child targets
      virtualization.runtimes.set('ext-1\0page-sid', {
        enabled: Promise.resolve(),
        contexts: new Map(),
        holders: new Set(['client-evicted']), // last holder -> should send Runtime.disable
      })
      virtualization.runtimes.set('ext-1\0iframe-sid', {
        enabled: Promise.resolve(),
        contexts: new Map(),
        holders: new Set(['client-evicted', 'client-winner']), // shared holder -> keep alive
      })
      virtualization.screencasts.set('ext-1\0page-sid', {
        extensionId: 'ext-1',
        sessionId: 'page-sid',
        clients: new Map([['client-evicted', { format: 'jpeg' }]]),
      })
      virtualization.nativeRecordings.set('ext-1\0page-sid', {
        extensionId: 'ext-1',
        sessionId: 'page-sid',
        clientId: 'client-evicted',
        stream: 'stream-1',
      })
      virtualization.persistentFocus.set('ext-1\0page-sid', new Set(['client-evicted']))
      virtualization.persistentFocus.set('ext-1\0iframe-sid', new Set(['client-evicted']))

      const sendToPlaywright = vi.fn()
      const sessionStore = createRelaySessionStore({
        relayInstanceId: 'relay-1',
        port: 19989,
        store,
        getExtensionConnection: () => store.getState().extensions.get('ext-1') ?? null,
        scopedRecorderClients: new Map(),
        sendToPlaywright,
        releaseClientTargets: virtualization.releaseClientTargets,
      })

      const ext = store.getState().extensions.get('ext-1')!
      const pageTarget = ext.connectedTargets.get('page-sid')!
      // Assign previously shared tab exclusively to session '2' -> evicts 'client-evicted' (session '1')
      sessionStore.announceTabAssignment(ext, pageTarget, undefined, '2')

      await new Promise((r) => setTimeout(r, 20))

      expect(virtualization.runtimes.has('ext-1\0page-sid')).toBe(false)
      expect(virtualization.runtimes.get('ext-1\0iframe-sid')?.holders.has('client-evicted')).toBe(false)
      expect(virtualization.runtimes.get('ext-1\0iframe-sid')?.holders.has('client-winner')).toBe(true)
      expect(virtualization.screencasts.has('ext-1\0page-sid')).toBe(false)
      expect(virtualization.nativeRecordings.has('ext-1\0page-sid')).toBe(false)
      expect(virtualization.persistentFocus.has('ext-1\0page-sid')).toBe(false)
      expect(virtualization.persistentFocus.has('ext-1\0iframe-sid')).toBe(false)

      expect(forwarded).toContainEqual({ sessionId: 'page-sid', method: 'Runtime.disable', params: {} })
      expect(forwarded).not.toContainEqual({ sessionId: 'iframe-sid', method: 'Runtime.disable', params: {} })
      expect(forwarded).toContainEqual({ sessionId: 'page-sid', method: 'Page.stopScreencast', params: {}, source: undefined })
      expect(forwarded).toContainEqual({ sessionId: 'page-sid', method: 'Page.stopScreenRecording', params: {} })
      expect(forwarded).toContainEqual({ sessionId: 'page-sid', method: 'IO.close', params: { handle: 'stream-1' } })
    })

    test('safeSend clears transitive child sessionIds from announcedSessions on Target.detachedFromTarget', async () => {
      const port = await getFreePort()
      const server = await startPlayWriterCDPRelayServer({ port })
      servers.push(server)

      const extWs = new NodeWebSocket(`ws://127.0.0.1:${port}/extension?browser=chrome&installId=child-test`, {
        headers: { Origin: `chrome-extension://${EXTENSION_IDS[0]}` },
      })
      sockets.push(extWs)
      await new Promise<void>((resolve, reject) => {
        extWs.once('open', () => resolve())
        extWs.once('error', reject)
      })

      const cdpWs = new NodeWebSocket(`ws://127.0.0.1:${port}/cdp/client-child-test`)
      sockets.push(cdpWs)
      const received: any[] = []
      cdpWs.on('message', (raw) => received.push(JSON.parse(raw.toString())))
      await new Promise<void>((resolve, reject) => {
        cdpWs.once('open', () => resolve())
        cdpWs.once('error', reject)
      })

      const attachPage = () =>
        extWs.send(
          JSON.stringify({
            method: 'forwardCDPEvent',
            params: {
              method: 'Target.attachedToTarget',
              params: {
                sessionId: 'page-s1',
                targetInfo: { targetId: 'page-t1', type: 'page', title: 'P', url: 'https://p.test', attached: true, canAccessOpener: false },
                waitingForDebugger: false,
              },
            },
          }),
        )
      const attachChild = () =>
        extWs.send(
          JSON.stringify({
            method: 'forwardCDPEvent',
            params: {
              method: 'Target.attachedToTarget',
              sessionId: 'page-s1',
              params: {
                sessionId: 'iframe-s1',
                targetInfo: { targetId: 'iframe-t1', type: 'iframe', title: 'I', url: 'https://i.test', attached: true, canAccessOpener: false },
                waitingForDebugger: false,
              },
            },
          }),
        )

      attachPage()
      attachChild()
      await vi.waitFor(() => {
        expect(received.filter((m) => m.method === 'Target.attachedToTarget' && m.params?.sessionId === 'iframe-s1')).toHaveLength(1)
      })

      // Detach only the parent page: relay must clear both page-s1 AND iframe-s1 from announcedSessions
      extWs.send(
        JSON.stringify({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.detachedFromTarget',
            params: { sessionId: 'page-s1', targetId: 'page-t1' },
          },
        }),
      )
      await vi.waitFor(() => {
        expect(received.filter((m) => m.method === 'Target.detachedFromTarget' && m.params?.sessionId === 'page-s1')).toHaveLength(1)
      })

      // Re-attach the same page and child sessionIds: both must be delivered again (not dropped as duplicates)
      attachPage()
      attachChild()
      await vi.waitFor(() => {
        expect(received.filter((m) => m.method === 'Target.attachedToTarget' && m.params?.sessionId === 'page-s1')).toHaveLength(2)
        expect(received.filter((m) => m.method === 'Target.attachedToTarget' && m.params?.sessionId === 'iframe-s1')).toHaveLength(2)
      })
    })
  })

  // -------------------------------------------------------------------------
  // S2-P1-3: Remote session ownerKey `remote:` prefix stripping
  // -------------------------------------------------------------------------
  describe('S2-P1-3: remote extension strips remote: prefix from target ownerKey', () => {
    function makeExtensionSocketHarness() {
      const store = relayState.createRelayStore()
      const extensionDownloadBehavior = new Map()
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
        forgetExtensionRuntimes: vi.fn(),
        forgetTargetSessions: vi.fn(),
        extensionDownloadBehavior,
        applyDownloadBehaviorToTargets: vi.fn(async () => {}),
        screencasts: new Map(),
        nativeRecordings: new Map(),
        getExecutorManager: vi.fn(async () => ({}) as any),
        notifyTabAssignments: vi.fn(),
        changeTabAssignment: vi.fn(),
        getExecutionRuns: () => ({ cancelForTarget: () => [] }) as any,
        publishExecutionBadge: vi.fn(),
      })
      return { store, extSocket, extensionDownloadBehavior }
    }

    test('strips remote: prefix only for remote extensions, preserving other relays and local keys', async () => {
      const { store, extSocket } = makeExtensionSocketHarness()
      const remoteWs = createMockWs().ws as unknown as relayState.ExtensionSocket
      const remoteHandlers = extSocket.createExtensionSocketHandlers({
        connectionId: 'remote-conn-1',
        initialInfo: { browser: 'Remote browser' },
        stableKeyOverride: 'remote:hash123',
      })
      remoteHandlers.onOpen(remoteWs)

      await remoteHandlers.onMessage(
        JSON.stringify({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.attachedToTarget',
            ownerKey: 'remote:relay-A:1',
            params: {
              sessionId: 'r-tab-1',
              targetInfo: { targetId: 'rt-1', type: 'page', title: 'R1', url: 'https://r1.test', attached: true, canAccessOpener: false },
            },
          },
        }),
        remoteWs,
      )
      await remoteHandlers.onMessage(
        JSON.stringify({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.attachedToTarget',
            ownerKey: 'remote:relay-B:1',
            params: {
              sessionId: 'r-tab-2',
              targetInfo: { targetId: 'rt-2', type: 'page', title: 'R2', url: 'https://r2.test', attached: true, canAccessOpener: false },
            },
          },
        }),
        remoteWs,
      )
      await remoteHandlers.onMessage(
        JSON.stringify({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'r-tab-old',
              targetInfo: { targetId: 'rt-old', type: 'page', title: 'Old', url: 'https://old.test', attached: true, canAccessOpener: false },
            },
          },
        }),
        remoteWs,
      )

      const remoteExt = store.getState().extensions.get('remote-conn-1')!
      expect(remoteExt.connectedTargets.get('r-tab-1')?.ownerKey).toBe('relay-A:1')
      expect(remoteExt.connectedTargets.get('r-tab-2')?.ownerKey).toBe('relay-B:1')
      expect(remoteExt.connectedTargets.get('r-tab-old')?.ownerKey).toBeUndefined()

      // Local extension keeps ownerKey untouched
      const localWs = createMockWs().ws as unknown as relayState.ExtensionSocket
      const localHandlers = extSocket.createExtensionSocketHandlers({
        connectionId: 'local-conn-1',
        initialInfo: { browser: 'chrome', installId: 'local-1' },
      })
      localHandlers.onOpen(localWs)
      await localHandlers.onMessage(
        JSON.stringify({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.attachedToTarget',
            ownerKey: 'remote:relay-A:1',
            params: {
              sessionId: 'l-tab-1',
              targetInfo: { targetId: 'lt-1', type: 'page', title: 'L1', url: 'https://l1.test', attached: true, canAccessOpener: false },
            },
          },
        }),
        localWs,
      )
      expect(store.getState().extensions.get('local-conn-1')?.connectedTargets.get('l-tab-1')?.ownerKey).toBe(
        'remote:relay-A:1',
      )
    })

    // -----------------------------------------------------------------------
    // S2-P1-4: Immediate client rebinding & download behavior migration on replace
    // -----------------------------------------------------------------------
    test('S2-P1-4: rebinds clients and migrates extensionDownloadBehavior immediately in onOpen before old onClose', () => {
      const { store, extSocket, extensionDownloadBehavior } = makeExtensionSocketHarness()
      const ws1 = createMockWs()
      const ws2 = createMockWs()
      const clientWs = createMockWs().ws

      const h1 = extSocket.createExtensionSocketHandlers({
        connectionId: 'ext-old',
        initialInfo: { browser: 'chrome', installId: 'same-install' },
      })
      h1.onOpen(ws1.ws as unknown as relayState.ExtensionSocket)
      extensionDownloadBehavior.set('ext-old', { behavior: 'allow', downloadPath: '/tmp/downloads' })
      store.setState((s) =>
        relayState.addPlaywrightClient(s, {
          id: 'pw-1',
          extensionId: 'ext-old',
          ws: clientWs,
          sessionId: '1',
        }),
      )

      const h2 = extSocket.createExtensionSocketHandlers({
        connectionId: 'ext-new',
        initialInfo: { browser: 'chrome', installId: 'same-install' },
      })
      // Open replacement WITHOUT firing h1.onClose yet (simulating half-open old socket)
      h2.onOpen(ws2.ws as unknown as relayState.ExtensionSocket)

      expect(store.getState().playwrightClients.get('pw-1')?.extensionId).toBe('ext-new')
      expect(extensionDownloadBehavior.get('ext-new')).toEqual({ behavior: 'allow', downloadPath: '/tmp/downloads' })
      expect(ws1.closed).toEqual([{ code: 4001, reason: 'Extension Replaced' }])

      // When old socket eventually closes, migrated download behavior and client binding remain intact
      h1.onClose({ code: 4001, reason: 'Extension Replaced' })
      expect(store.getState().extensions.has('ext-old')).toBe(false)
      expect(store.getState().playwrightClients.get('pw-1')?.extensionId).toBe('ext-new')
      expect(extensionDownloadBehavior.has('ext-old')).toBe(false)
      expect(extensionDownloadBehavior.get('ext-new')).toEqual({ behavior: 'allow', downloadPath: '/tmp/downloads' })
    })
  })

  // -------------------------------------------------------------------------
  // S2-P1-5: activeExecutes does not leak if outgoing HTTP response is already closed
  // -------------------------------------------------------------------------
  describe('S2-P1-5: activeExecutes idempotent cleanup when outgoing response is already closed', () => {
    function makeCliApp() {
      const store = relayState.createRelayStore()
      const cliRoutes = createCliRoutes({
        relayInstanceId: 'relay-1',
        store,
        labels: new Map(),
        closeRelayServer: vi.fn(),
        getExtensionConnection: () => null,
        sendToExtension: vi.fn(async () => ({})),
        connectRemoteExtension: vi.fn(async () => ({}) as any),
        wakeRemoteDialForSession: vi.fn(),
        releaseRemoteDialForSession: vi.fn(),
        startSessionExecute: vi.fn(),
        endSessionExecute: vi.fn(),
        executingSessions: new Map(),
        savedSessions: new Map(),
        humanInputBySession: new Map(),
        sharedTabSessionIds: new Set(),
        deletingSessions: new Set(),
        getNextSessionNumber: () => 2,
        allocateSessionId: () => '1',
        ownershipKey: (sid) => `relay-1:${sid}`,
        getExecutorManager: vi.fn(async () => ({ getSession: () => undefined }) as any),
        assignedTabSession: () => undefined,
        notifyTabAssignments: vi.fn(),
        releaseSessionAssignments: vi.fn(),
        saveSessionRecord: vi.fn(),
        removeSavedSessionOnDisk: vi.fn(),
        forgetSavedSession: vi.fn(),
        takeRestoredSessionNotice: () => undefined,
        rememberEndedSession: vi.fn(),
        sessionNotFoundMessage: (sid) => `Session ${sid} not found`,
        getActionRecordingManagerPromise: () => null,
      })
      const app = new Hono<RelayAppEnv>()
      cliRoutes.registerCliRoutes(app)
      return { app, cliRoutes }
    }

    test('decrements activeExecutes when outgoing is already closed', async () => {
      const { app, cliRoutes } = makeCliApp()
      const closedOutgoing = Object.assign(new EventEmitter(), { closed: true })

      const res = await app.fetch(
        new Request('http://127.0.0.1/cli/execute', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: '1', code: '1+1' }),
        }),
        { outgoing: closedOutgoing } as any,
      )
      expect(res.status).toBe(404)
      expect(cliRoutes.getActiveExecutes()).toBe(0)
    })

    test('decrements activeExecutes exactly once when outgoing closes mid-request or after response', async () => {
      const { app, cliRoutes } = makeCliApp()

      // Case 1: outgoing open during request, closes after response
      const openOutgoing = Object.assign(new EventEmitter(), { closed: false })
      const res1 = await app.fetch(
        new Request('http://127.0.0.1/cli/execute', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: '1', code: '1+1' }),
        }),
        { outgoing: openOutgoing } as any,
      )
      expect(res1.status).toBe(404)
      expect(cliRoutes.getActiveExecutes()).toBe(1)
      openOutgoing.closed = true
      openOutgoing.emit('close')
      expect(cliRoutes.getActiveExecutes()).toBe(0)

      // Case 2: outgoing closes mid-request AND closed=true when finally runs (must not double-decrement)
      const midCloseOutgoing = Object.assign(new EventEmitter(), { closed: false })
      const req = new Request('http://127.0.0.1/cli/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: '1', code: '1+1' }),
      })
      // Emit close as soon as listener is attached (simulating mid-request disconnect)
      const origOnce = midCloseOutgoing.once.bind(midCloseOutgoing)
      midCloseOutgoing.once = ((event: string, listener: (...args: any[]) => void) => {
        origOnce(event, listener)
        if (event === 'close') {
          midCloseOutgoing.closed = true
          midCloseOutgoing.emit('close')
        }
        return midCloseOutgoing
      }) as any
      await app.fetch(req, { outgoing: midCloseOutgoing } as any)
      expect(cliRoutes.getActiveExecutes()).toBe(0)
    })
  })
})
