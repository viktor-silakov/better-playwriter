import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

type Deferred<T = void> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const chromeMock = {
  runtime: {
    id: 'test-extension-id',
    getURL: vi.fn((path: string) => `chrome-extension://test-extension-id/${path}`),
    onInstalled: { addListener: vi.fn() },
    onMessage: { addListener: vi.fn() },
  },
  identity: {
    getProfileUserInfo: vi.fn(async () => ({ email: '', id: '' })),
  },
  alarms: {
    create: vi.fn(async () => {}),
    onAlarm: { addListener: vi.fn() },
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
    DetachReason: {
      TARGET_CLOSED: 'target_closed',
      CANCELED_BY_USER: 'canceled_by_user',
    },
    attach: vi.fn(async (_target?: any, _version?: any) => {}),
    detach: vi.fn(async () => {}),
    getTargets: vi.fn(async () => [] as Array<{ tabId?: number; attached?: boolean }>),
    sendCommand: vi.fn(async (_target?: any, _method?: string, _params?: any) => ({})),
    onEvent: { addListener: vi.fn() },
    onDetach: { addListener: vi.fn() },
  },
  scripting: {
    executeScript: vi.fn(async () => []),
  },
  tabs: {
    get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://example.com/', groupId: -1, windowId: 1 })),
    query: vi.fn(async () => [] as Array<{ id: number; title?: string; windowId: number }>),
    group: vi.fn(async () => 1),
    ungroup: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    onRemoved: { addListener: vi.fn() },
    onActivated: { addListener: vi.fn() },
    onUpdated: { addListener: vi.fn() },
  },
  tabGroups: {
    TAB_GROUP_ID_NONE: -1,
    query: vi.fn(async () => [] as Array<{ id: number; title?: string; windowId: number }>),
    update: vi.fn(async () => {}),
    get: vi.fn(async () => undefined),
  },
  windows: {
    get: vi.fn(async () => ({ id: 1, type: 'normal' })),
    getAll: vi.fn(async () => [{ id: 1, type: 'normal' }]),
    getLastFocused: vi.fn(async () => ({ id: 1, type: 'normal' })),
    onCreated: { addListener: vi.fn() },
  },
  webNavigation: {
    onCreatedNavigationTarget: { addListener: vi.fn() },
    onCommitted: { addListener: vi.fn() },
    onDOMContentLoaded: { addListener: vi.fn() },
  },
  action: {
    setIcon: vi.fn(async () => {}),
    setTitle: vi.fn(async () => {}),
    setBadgeText: vi.fn(async () => {}),
    setBadgeBackgroundColor: vi.fn(async () => {}),
    onClicked: { addListener: vi.fn() },
  },
  contextMenus: {
    create: vi.fn(),
    update: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    removeAll: vi.fn(async () => {}),
    onClicked: { addListener: vi.fn() },
  },
}

vi.stubGlobal('chrome', chromeMock)
vi.stubGlobal('self', { addEventListener: vi.fn() })
vi.stubGlobal('__BETTER_PLAYWRITER_REMOTE_URL__', null)
vi.stubGlobal('__PLAYWRITER_VERSION__', '0.0.212')
vi.stubGlobal('__PLAYWRITER_OPEN_WELCOME_PAGE__', false)

let runtimeState: any
let debuggerSession: any
let relayConnection: any
let remoteControlManager: any
let remoteTunnelModule: any
let autoAttach: any

async function importExtensionModule(name: string): Promise<any> {
  const href = new URL(`../../extension/src/${name}.ts`, import.meta.url).href
  return import(/* @vite-ignore */ href)
}

beforeAll(async () => {
  runtimeState = await importExtensionModule('runtime-state')
  debuggerSession = await importExtensionModule('debugger-session')
  relayConnection = await importExtensionModule('relay-connection')
  remoteControlManager = await importExtensionModule('remote-control-manager')
  remoteTunnelModule = await importExtensionModule('remote-tunnel')
  autoAttach = await importExtensionModule('auto-attach')
})

beforeEach(() => {
  vi.resetAllMocks()
  chromeMock.runtime.getURL.mockImplementation((path: string) => `chrome-extension://test-extension-id/${path}`)
  chromeMock.identity.getProfileUserInfo.mockResolvedValue({ email: '', id: '' })
  chromeMock.storage.local.get.mockResolvedValue({})
  chromeMock.storage.local.set.mockResolvedValue(undefined)
  chromeMock.storage.session.get.mockResolvedValue({})
  chromeMock.storage.session.set.mockResolvedValue(undefined)
  chromeMock.tabs.get.mockImplementation(async (tabId: number) => ({
    id: tabId,
    url: 'https://example.com/',
    groupId: -1,
    windowId: 1,
  }))
  chromeMock.tabs.query.mockResolvedValue([])
  chromeMock.tabs.group.mockResolvedValue(1)
  chromeMock.tabs.ungroup.mockResolvedValue(undefined)
  chromeMock.tabs.remove.mockResolvedValue(undefined)
  chromeMock.tabGroups.query.mockResolvedValue([])
  chromeMock.tabGroups.update.mockResolvedValue(undefined)
  chromeMock.tabGroups.get.mockResolvedValue(undefined)
  chromeMock.windows.get.mockResolvedValue({ id: 1, type: 'normal' })
  chromeMock.windows.getAll.mockResolvedValue([{ id: 1, type: 'normal' }])
  chromeMock.windows.getLastFocused.mockResolvedValue({ id: 1, type: 'normal' })
  chromeMock.action.setIcon.mockResolvedValue(undefined)
  chromeMock.action.setTitle.mockResolvedValue(undefined)
  chromeMock.action.setBadgeText.mockResolvedValue(undefined)
  chromeMock.action.setBadgeBackgroundColor.mockResolvedValue(undefined)
  chromeMock.contextMenus.update.mockResolvedValue(undefined)
  chromeMock.contextMenus.remove.mockResolvedValue(undefined)
  chromeMock.contextMenus.removeAll.mockResolvedValue(undefined)
  chromeMock.debugger.getTargets.mockResolvedValue([])
  chromeMock.debugger.attach.mockResolvedValue(undefined)
  chromeMock.debugger.detach.mockResolvedValue(undefined)
  chromeMock.debugger.sendCommand.mockResolvedValue({})
  chromeMock.scripting.executeScript.mockResolvedValue([])

  remoteControlManager.stopRemoteControl({ resumeAutoAttach: false })
  remoteControlManager.remoteRelayConnections.clear()
  runtimeState.store.setState({
    tabs: new Map(),
    connectionState: 'idle',
    currentTabId: undefined,
    preferredWindowId: undefined,
    errorText: undefined,
  })
  debuggerSession.childSessions.clear()
  debuggerSession.pendingDebuggerDetaches.clear()
  debuggerSession.inFlightTabAttaches.clear()
  autoAttach.pausedAutoAttachTabs.clear()
  autoAttach.automaticTabs.clear()
  autoAttach.pendingAutoAttachMasks.clear()
  relayConnection.connectionManager.ws = null
  relayConnection.connectionManager.preserveTabsOnDetach = false
})

afterEach(() => {
  remoteControlManager.stopRemoteControl({ resumeAutoAttach: false })
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.stubGlobal('chrome', chromeMock)
  vi.stubGlobal('self', { addEventListener: vi.fn() })
  vi.stubGlobal('__BETTER_PLAYWRITER_REMOTE_URL__', null)
  vi.stubGlobal('__PLAYWRITER_VERSION__', '0.0.212')
  vi.stubGlobal('__PLAYWRITER_OPEN_WELCOME_PAGE__', false)
})

describe('Round 3 Stage 1 Chrome Extension P1 fixes', () => {
  test('R3-S1-P1-1: maintainLoop catch preserves extension-replaced when close code 4001 arrives during handshake', async () => {
    vi.useFakeTimers()

    const handshakeGate = createDeferred<void>()
    const handshakeStarted = createDeferred<void>()
    const slotPollStarted = createDeferred<{ connectionState: string; errorText?: string }>()
    let activeSocket: any = null

    class FakeRelayWebSocket {
      static OPEN = 1
      static CLOSED = 3
      readyState = 1
      bufferedAmount = 0
      onopen: (() => void) | null = null
      onmessage: ((e: any) => void) | null = null
      onerror: ((e: any) => void) | null = null
      onclose: ((e: any) => void) | null = null
      constructor(_url: string) {
        activeSocket = this
        queueMicrotask(() => {
          this.onopen?.()
        })
      }
      send(_data: string) {}
      close() {
        this.readyState = 3
      }
    }

    vi.stubGlobal('WebSocket', FakeRelayWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/extension/slot')) {
          slotPollStarted.resolve({
            connectionState: runtimeState.store.getState().connectionState,
            errorText: runtimeState.store.getState().errorText,
          })
          // Park the maintainLoop cleanly without scheduling more timers.
          return new Promise(() => {})
        }
        return { ok: true }
      }),
    )

    relayConnection.configureRelayConnection({
      getRemoteTunnel: () => null,
      broadcastEventToRemoteRelays: () => {},
      detachAllTabDebuggers: () => {},
      markAllTabsConnecting: (tabs: Map<number, any>) => tabs,
      getTabByTargetId: () => undefined,
      createAttachedTab: async () => {
        throw new Error('unused')
      },
      handleCommand: async () => undefined,
      announceConnectedTabs: async () => {},
      detachDebuggerForReconnect: async () => {},
      awaitPendingDebuggerDetach: () => undefined,
      hasInFlightTabAttach: () => false,
      attachTab: async () => {
        throw new Error('unused')
      },
      awaitStartupReady: () => {
        handshakeStarted.resolve()
        return handshakeGate.promise
      },
      getDebuggerCancellationSignal: () => new AbortController().signal,
      getCallStack: () => 'test-stack',
      checkMemory: () => {},
    })

    void relayConnection.connectionManager.maintainLoop()
    await handshakeStarted.promise
    expect(activeSocket).not.toBeNull()

    // Relay closes the socket with 4001 ("Extension Replaced") while handshake is still in flight.
    activeSocket.readyState = FakeRelayWebSocket.CLOSED
    activeSocket.onclose?.({ code: 4001, reason: 'Extension Replaced' })

    // Allow catch block in maintainLoop() to run and verify it did not clobber 'extension-replaced'.
    await Promise.resolve()
    await Promise.resolve()
    expect(runtimeState.store.getState().connectionState).toBe('extension-replaced')
    expect(runtimeState.store.getState().errorText).toBe(
      'Another Better Playwriter extension took over the connection',
    )

    // Advance past the 3000ms retry sleep: next iteration must enter extension-replaced slot polling.
    await vi.advanceTimersByTimeAsync(3000)
    const polledState = await slotPollStarted.promise
    expect(polledState).toEqual({
      connectionState: 'extension-replaced',
      errorText: 'Another Better Playwriter extension took over the connection',
    })
  })

  test('R3-S1-P1-2a: revoked RemoteTunnel drops late socket.onmessage frames (ws_open/ws_frame/upstream_accepted) without starting ping or executing CDP, and manager callbacks reject stale runtime', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('__BETTER_PLAYWRITER_REMOTE_URL__', 'https://remote.example.test')

    const createdSockets: FakeTunnelWebSocket[] = []
    class FakeTunnelWebSocket {
      static OPEN = 1
      static CLOSED = 3
      readyState = 1
      bufferedAmount = 0
      onopen: (() => void) | null = null
      onmessage: ((e: any) => void) | null = null
      onerror: ((e: any) => void) | null = null
      onclose: ((e: any) => void) | null = null
      send = vi.fn()
      close = vi.fn(() => {
        this.readyState = 3
      })
      constructor(_url: string) {
        createdSockets.push(this)
      }
    }
    vi.stubGlobal('WebSocket', FakeTunnelWebSocket)

    const dispatchRelayMessage = vi.fn(async () => {})
    const announceConnectedTabs = vi.fn(async () => {})

    remoteControlManager.configureRemoteControlManager({
      isLocalRelayOpen: () => true,
      detachAllTabDebuggers: () => {},
      markAllTabsConnecting: (tabs: Map<number, any>) => tabs,
      setTabConnecting: () => {},
      attachTab: async () => ({}),
      detachTab: () => {},
      announceConnectedTabs,
      canRemoteControlAccessTab: () => true,
      canBroadcastEventToRemote: () => true,
      dispatchRelayMessage,
      refreshAutomaticTabs: async () => {},
    })

    runtimeState.store.setState({
      tabs: new Map([[201, { state: 'connected', sessionId: 'pw-201', targetId: 't-201', attachOrder: 1 }]]),
      connectionState: 'connected',
    })

    await remoteControlManager.startRemoteControl(201, { tunnelId: 'test-tunnel-1' })
    const runtime = remoteControlManager.getRemoteTunnel()
    expect(runtime).not.toBeNull()
    expect(createdSockets).toHaveLength(1)
    const socket = createdSockets[0]!

    // Open a virtual connection while active and verify hello/targets and a valid frame dispatch.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'ws_open', connId: 'conn-1', path: '/extension' }),
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(announceConnectedTabs).toHaveBeenCalledTimes(1)
    const activeHandlers = (runtime.tunnel as any).connections.get('conn-1')
    expect(activeHandlers).toBeDefined()

    socket.onmessage?.({
      data: JSON.stringify({
        type: 'ws_frame',
        connId: 'conn-1',
        binary: false,
        data: JSON.stringify({ id: 1, method: 'forwardCDPCommand', params: { method: 'Page.reload' } }),
      }),
    })
    expect(dispatchRelayMessage).toHaveBeenCalledTimes(1)

    // Stop remote control, then simulate queued/in-flight frames arriving on the old socket.
    expect(remoteControlManager.stopRemoteControl({ resumeAutoAttach: false })).toBe(true)
    dispatchRelayMessage.mockClear()
    announceConnectedTabs.mockClear()
    socket.send.mockClear()

    // 1. Late upstream_accepted must not mark online or start the 20s ping interval.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'upstream_accepted' }),
    })
    expect(runtime.status).not.toBe('online')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socket.send).not.toHaveBeenCalled()

    // 2. Late ws_open and ws_frame must be dropped by RemoteTunnel.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'ws_open', connId: 'conn-2', path: '/extension' }),
    })
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'ws_frame',
        connId: 'conn-1',
        binary: false,
        data: JSON.stringify({ id: 2, method: 'forwardCDPCommand', params: { method: 'Page.reload' } }),
      }),
    })
    expect(dispatchRelayMessage).not.toHaveBeenCalled()
    expect(announceConnectedTabs).not.toHaveBeenCalled()
    expect(remoteControlManager.remoteRelayConnections.size).toBe(0)
    expect(socket.send).not.toHaveBeenCalled()

    // 3. Defense-in-depth: remote-control-manager callbacks also reject stale runtime directly.
    const lateOpenResult = (runtime.tunnel as any).options.onConnectionOpen({
      id: 'conn-3',
      send: vi.fn(),
      canSendScreencastFrame: () => true,
      close: vi.fn(),
    })
    expect(lateOpenResult).toBeNull()
    expect(remoteControlManager.remoteRelayConnections.size).toBe(0)

    activeHandlers.onMessage(
      JSON.stringify({ id: 3, method: 'forwardCDPCommand', params: { method: 'Page.reload' } }),
    )
    expect(dispatchRelayMessage).not.toHaveBeenCalled()

    // 4. Stale superseded socket (this.ws !== socket) also drops messages.
    const onStatusChange = vi.fn()
    const onConnectionOpen = vi.fn(() => null)
    const directTunnel = new remoteTunnelModule.RemoteTunnel({
      tunnelId: 'test-tunnel-2',
      baseDomain: 'remote.example.test',
      logger: { debug: () => {}, error: () => {} },
      onConnectionOpen,
      onStatusChange,
    })
    directTunnel.start()
    const firstSocket = createdSockets[createdSockets.length - 1]!
    firstSocket.onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(3000)
    const secondSocket = createdSockets[createdSockets.length - 1]!
    expect(secondSocket).not.toBe(firstSocket)

    onStatusChange.mockClear()
    firstSocket.onmessage?.({ data: JSON.stringify({ type: 'upstream_accepted' }) })
    firstSocket.onmessage?.({ data: JSON.stringify({ type: 'ws_open', connId: 'stale-conn', path: '/extension' }) })
    expect(onStatusChange).not.toHaveBeenCalled()
    expect(onConnectionOpen).not.toHaveBeenCalled()
    directTunnel.close()
  })

  test('R3-S1-P1-2b: handleCommand rejects revoked remoteRuntime both immediately and after awaiting tabReattaches', async () => {
    const staleRuntime = {
      tunnel: { close: vi.fn(), url: 'https://remote.example.test/t/1' },
      tunnelId: 'tunnel-revoke-test',
      anchorTabId: 301,
      remoteTabIds: new Set<number>(),
      status: 'online',
    }
    let currentRemoteTunnel: any = staleRuntime

    debuggerSession.configureDebuggerSession({
      sendMessage: () => {},
      ensureLocalRelayConnection: async () => {},
      isLocalRelayOpen: () => true,
      isPreserveTabsOnDetach: () => false,
      getRemoteTunnel: () => currentRemoteTunnel,
      attachForRemote: async ({ attach }: any) => attach(),
      forgetRemoteTab: () => {},
      stopRemoteControl: () => {
        currentRemoteTunnel = null
        return true
      },
      trackPendingGroupRemoval: () => {},
    })

    runtimeState.store.setState({
      tabs: new Map([[301, { state: 'connected', sessionId: 'pw-301', targetId: 't-301', attachOrder: 1 }]]),
      connectionState: 'connected',
    })

    // 1. Immediate rejection when remote control is already stopped.
    currentRemoteTunnel = null
    await expect(
      debuggerSession.handleCommand(
        {
          id: 10,
          method: 'forwardCDPCommand',
          params: { sessionId: 'pw-301', method: 'Page.reload' },
        },
        { remoteRuntime: staleRuntime },
      ),
    ).rejects.toThrow('Remote control was stopped by the user.')
    expect(chromeMock.debugger.sendCommand).not.toHaveBeenCalled()

    // 2. Command enters handleCommand while active, blocks on tabReattaches, and remote control stops before reattach finishes.
    currentRemoteTunnel = staleRuntime
    const reattachGate = createDeferred<{ id: number; url: string; groupId: number; windowId: number }>()
    chromeMock.tabs.get.mockImplementationOnce(() => reattachGate.promise)
    chromeMock.debugger.sendCommand.mockImplementation(async (_target: any, method?: string) => {
      if (method === 'Target.getTargetInfo') {
        return { targetInfo: { targetId: 't-301', type: 'page', title: 'Test', url: 'https://example.com/' } }
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'frame-1', url: 'https://example.com/' } } }
      }
      return {}
    })

    // Trigger unexpected TARGET_CLOSED detach so tabReattaches holds tab 301.
    debuggerSession.onDebuggerDetach({ tabId: 301 }, 'target_closed')

    const queuedCommand = debuggerSession.handleCommand(
      {
        id: 11,
        method: 'forwardCDPCommand',
        params: { sessionId: 'pw-301', method: 'Page.reload' },
      },
      { remoteRuntime: staleRuntime },
    )

    // Let handleCommand advance up to `await tabReattaches.get(301)`.
    await Promise.resolve()
    await Promise.resolve()
    expect(
      chromeMock.debugger.sendCommand.mock.calls.some(([, method]) => method === 'Page.reload'),
    ).toBe(false)

    // User stops Remote control while tab 301 is still reattaching.
    currentRemoteTunnel = null

    // Complete reattachTab so handleCommand resumes past `await tabReattaches.get(301)`.
    reattachGate.resolve({ id: 301, url: 'https://example.com/', groupId: -1, windowId: 1 })

    await expect(queuedCommand).rejects.toThrow('Remote control was stopped by the user.')
    expect(
      chromeMock.debugger.sendCommand.mock.calls.some(([, method]) => method === 'Page.reload'),
    ).toBe(false)
  })
})
