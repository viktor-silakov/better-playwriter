import { EventEmitter } from 'node:events'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { createHumanInput } from './human-input.js'
import * as relayState from './relay-state.js'
import { DEFAULT_EXTENSION_TIMEOUTS } from './relay/constants.js'
import { createRelayExtensionSocket } from './relay/extension-socket.js'

const chromeMock = {
  runtime: {
    id: 'test-extension-id',
    getURL: vi.fn((path: string) => `chrome-extension://test-extension-id/${path}`),
  },
  identity: {
    getProfileUserInfo: vi.fn(async () => ({ email: '', id: '' })),
  },
  storage: {
    local: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
    },
    session: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
    },
    onChanged: {
      addListener: vi.fn(),
    },
  },
  debugger: {
    getTargets: vi.fn(async () => []),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({})),
  },
  tabs: {
    get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://example.test/' })),
    query: vi.fn(async () => []),
    remove: vi.fn(async () => {}),
    update: vi.fn(async () => ({})),
    create: vi.fn(async () => ({ id: 999 })),
  },
  tabGroups: {
    query: vi.fn(async () => []),
    update: vi.fn(async () => ({})),
  },
  action: {
    setIcon: vi.fn(async () => {}),
    setBadgeText: vi.fn(async () => {}),
    setBadgeBackgroundColor: vi.fn(async () => {}),
    setTitle: vi.fn(async () => {}),
  },
  contextMenus: {
    update: vi.fn(async () => {}),
    removeAll: vi.fn(async () => {}),
    create: vi.fn(),
  },
  alarms: {
    create: vi.fn(),
    clear: vi.fn(),
    onAlarm: { addListener: vi.fn() },
  },
}

vi.stubGlobal('chrome', chromeMock)
vi.stubGlobal('__PLAYWRITER_VERSION__', '0.0.213')

let runtimeState: any
let relayConnection: any

async function loadExtensionModule(name: string) {
  const href = new URL(`../../extension/src/${name}.ts`, import.meta.url).href
  return import(/* @vite-ignore */ href)
}

beforeAll(async () => {
  runtimeState = await loadExtensionModule('runtime-state')
  relayConnection = await loadExtensionModule('relay-connection')
})

describe('reconnect handshake with frozen tab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runtimeState.store.setState({ tabs: new Map(), connectionState: 'idle', errorText: undefined })
    relayConnection.connectionManager.ws = null
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.stubGlobal('chrome', chromeMock)
    vi.stubGlobal('__PLAYWRITER_VERSION__', '0.0.213')
    relayConnection.connectionManager.ws = null
  })

  function installFakeWebSocket(sentFrames: any[], closeCalls: Array<{ code?: number; reason?: string }>) {
    class FakeWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = FakeWebSocket.OPEN
      bufferedAmount = 0
      onopen: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      onerror: ((ev: unknown) => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.())
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw))
      }
      close(code?: number, reason?: string) {
        closeCalls.push({ code, reason })
        this.readyState = FakeWebSocket.CLOSED
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    )
  }

  test('does not retry a tab that timed out on Page.enable and keeps healthy tabs connected', async () => {
    const sentFrames: any[] = []
    const closeCalls: Array<{ code?: number; reason?: string }> = []
    installFakeWebSocket(sentFrames, closeCalls)

    const attachCalls: number[] = []
    runtimeState.store.setState({
      tabs: new Map([
        [1, { sessionId: 'pw-tab-healthy', targetId: 't-healthy', state: 'connecting', attachOrder: 1 }],
        [2, { sessionId: 'pw-tab-frozen', targetId: 't-frozen', state: 'connecting', attachOrder: 2 }],
      ]),
    })

    relayConnection.configureRelayConnection({
      getRemoteTunnel: () => null,
      broadcastEventToRemoteRelays: () => {},
      detachAllTabDebuggers: () => {},
      markAllTabsConnecting: (tabs) => tabs,
      getTabByTargetId: () => undefined,
      createAttachedTab: async () => {
        throw new Error('unused')
      },
      handleCommand: async () => undefined,
      announceConnectedTabs: async () => {},
      detachDebuggerForReconnect: async () => {},
      awaitPendingDebuggerDetach: () => undefined,
      hasInFlightTabAttach: () => false,
      attachTab: async (tabId) => {
        attachCalls.push(tabId)
        if (tabId === 2) {
          throw new Error('CDP command timed out after 10000ms: Page.enable (tab may be frozen/hibernated)')
        }
        runtimeState.store.setState((state) => {
          const next = new Map(state.tabs)
          next.set(tabId, { sessionId: 'pw-tab-healthy', targetId: 't-healthy', state: 'connected', attachOrder: 1 })
          return { tabs: next }
        })
        return {
          sessionId: 'pw-tab-healthy',
          targetInfo: { targetId: 't-healthy', type: 'page', title: 'Healthy', url: 'https://example.test/ok', attached: true, canAccessOpener: false },
        }
      },
      awaitStartupReady: async () => {},
      getDebuggerCancellationSignal: () => new AbortController().signal,
      getCallStack: () => '',
      checkMemory: () => {},
    })

    await relayConnection.connectionManager.ensureConnection()

    expect(attachCalls.filter((id) => id === 2)).toHaveLength(1)
    expect(closeCalls).toEqual([])
    expect(sentFrames.some((f) => f.method === 'ready')).toBe(true)
    expect(runtimeState.store.getState().tabs.has(1)).toBe(true)
    expect(runtimeState.store.getState().tabs.get(1)?.state).toBe('connected')
    expect(runtimeState.store.getState().tabs.has(2)).toBe(false)
  })

  test('skips a hanging tab within handshake budget so socket never closes with code 4005', async () => {
    vi.useFakeTimers()
    const sentFrames: any[] = []
    const closeCalls: Array<{ code?: number; reason?: string }> = []
    installFakeWebSocket(sentFrames, closeCalls)

    runtimeState.store.setState({
      tabs: new Map([
        [10, { sessionId: 'pw-tab-ok', targetId: 't-ok', state: 'connecting', attachOrder: 1 }],
        [20, { sessionId: 'pw-tab-hang', targetId: 't-hang', state: 'connecting', attachOrder: 2 }],
      ]),
    })

    let frozenSignalAborted = false
    relayConnection.configureRelayConnection({
      getRemoteTunnel: () => null,
      broadcastEventToRemoteRelays: () => {},
      detachAllTabDebuggers: () => {},
      markAllTabsConnecting: (tabs) => tabs,
      getTabByTargetId: () => undefined,
      createAttachedTab: async () => {
        throw new Error('unused')
      },
      handleCommand: async () => undefined,
      announceConnectedTabs: async () => {},
      detachDebuggerForReconnect: async () => {},
      awaitPendingDebuggerDetach: () => undefined,
      hasInFlightTabAttach: () => false,
      attachTab: async (tabId, options) => {
        if (tabId === 20) {
          options?.signal?.addEventListener('abort', () => {
            frozenSignalAborted = true
          })
          return new Promise(() => {})
        }
        runtimeState.store.setState((state) => {
          const next = new Map(state.tabs)
          next.set(tabId, { sessionId: 'pw-tab-ok', targetId: 't-ok', state: 'connected', attachOrder: 1 })
          return { tabs: next }
        })
        return {
          sessionId: 'pw-tab-ok',
          targetInfo: { targetId: 't-ok', type: 'page', title: 'OK', url: 'https://example.test/ok', attached: true, canAccessOpener: false },
        }
      },
      awaitStartupReady: async () => {},
      getDebuggerCancellationSignal: () => new AbortController().signal,
      getCallStack: () => '',
      checkMemory: () => {},
    })

    const connectPromise = relayConnection.connectionManager.ensureConnection()
    await vi.advanceTimersByTimeAsync(8_500)
    await connectPromise

    expect(frozenSignalAborted).toBe(true)
    expect(closeCalls).toEqual([])
    expect(sentFrames.some((f) => f.method === 'ready')).toBe(true)
    expect(runtimeState.store.getState().tabs.has(10)).toBe(true)
    expect(runtimeState.store.getState().tabs.has(20)).toBe(false)
  })
})

describe('BackForwardCacheRestore lifecycle event synthesis', () => {
  function createMockWs(): relayState.ExtensionSocket {
    return {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
    } as unknown as relayState.ExtensionSocket
  }

  function makeHarness() {
    const store = relayState.createRelayStore()
    const forwarded: any[] = []
    const extSocket = createRelayExtensionSocket({
      store,
      emitter: new EventEmitter(),
      timeouts: DEFAULT_EXTENSION_TIMEOUTS,
      labels: new Map(),
      humanInput: createHumanInput(),
      isStopping: () => false,
      getExtensionConnection: (id) => (id ? store.getState().extensions.get(id) ?? null : null),
      canClientSeeTarget: () => true,
      sendToPlaywright: ({ message }) => {
        forwarded.push(message)
      },
      sendTargetInfoChanged: vi.fn(),
      logCdpJson: vi.fn(),
      logCdpMessage: vi.fn(),
      trackRuntimeEvent: vi.fn(),
      forgetExtensionRuntimes: vi.fn(),
      forgetTargetSessions: vi.fn(),
      extensionDownloadBehavior: new Map(),
      applyDownloadBehaviorToTargets: vi.fn(async () => {}),
      screencasts: new Map(),
      nativeRecordings: new Map(),
      getExecutorManager: vi.fn(async () => ({}) as any),
      notifyTabAssignments: vi.fn(),
      changeTabAssignment: vi.fn(),
      getExecutionRuns: () => ({ cancelForTarget: () => [] }) as any,
      publishExecutionBadge: vi.fn(),
    })
    const ws = createMockWs()
    const handlers = extSocket.createExtensionSocketHandlers({
      connectionId: 'ext-1',
      initialInfo: { browser: 'Chrome' },
    })
    handlers.onOpen(ws)
    return { handlers, ws, forwarded }
  }

  test('synthesizes DOMContentLoaded and load lifecycleEvent on BackForwardCacheRestore', async () => {
    const { handlers, ws, forwarded } = makeHarness()

    await handlers.onMessage(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          sessionId: 'pw-tab-1',
          method: 'Page.frameNavigated',
          params: {
            frame: {
              id: 'FRAME-1',
              loaderId: 'LOADER-1',
              url: 'https://example.test/list',
            },
            type: 'BackForwardCacheRestore',
          },
        },
      }),
      ws,
    )

    const lifecycleEvents = forwarded.filter((msg) => msg.method === 'Page.lifecycleEvent')
    expect(lifecycleEvents.map((e) => e.params.name)).toEqual(['DOMContentLoaded', 'load'])
    for (const evt of lifecycleEvents) {
      expect(evt.sessionId).toBe('pw-tab-1')
      expect(evt.params.frameId).toBe('FRAME-1')
      expect(evt.params.loaderId).toBe('LOADER-1')
      expect(typeof evt.params.timestamp).toBe('number')
    }
  })

  test('does not synthesize lifecycleEvent on regular Navigation', async () => {
    const { handlers, ws, forwarded } = makeHarness()

    await handlers.onMessage(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          sessionId: 'pw-tab-1',
          method: 'Page.frameNavigated',
          params: {
            frame: {
              id: 'FRAME-1',
              loaderId: 'LOADER-2',
              url: 'https://example.test/item',
            },
            type: 'Navigation',
          },
        },
      }),
      ws,
    )

    expect(forwarded.some((msg) => msg.method === 'Page.lifecycleEvent')).toBe(false)
    expect(forwarded.some((msg) => msg.method === 'Page.frameNavigated')).toBe(true)
  })
})
