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
    sendCommand: vi.fn(async () => ({})),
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
let autoAttach: any
let background: any

async function importExtensionModule(name: string): Promise<any> {
  const href = new URL(`../../extension/src/${name}.ts`, import.meta.url).href
  return import(/* @vite-ignore */ href)
}

beforeAll(async () => {
  runtimeState = await importExtensionModule('runtime-state')
  debuggerSession = await importExtensionModule('debugger-session')
  relayConnection = await importExtensionModule('relay-connection')
  remoteControlManager = await importExtensionModule('remote-control-manager')
  autoAttach = await importExtensionModule('auto-attach')

  // Suppress top-level background.ts side effects (memory poll interval + startup maintainLoop)
  // so importing background.ts does not leak background loops into unit tests.
  const maintainLoopSpy = vi.spyOn(relayConnection.connectionManager, 'maintainLoop').mockResolvedValue(undefined)
  const originalSetInterval = globalThis.setInterval
  vi.stubGlobal(
    'setInterval',
    vi.fn(() => 0 as any),
  )
  try {
    background = await importExtensionModule('background')
    await vi.waitFor(() => {
      expect(maintainLoopSpy).toHaveBeenCalledTimes(1)
    })
  } finally {
    vi.stubGlobal('setInterval', originalSetInterval)
    maintainLoopSpy.mockRestore()
  }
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

describe('Round 2 Stage 1 Chrome Extension P1 fixes', () => {
  test('R2-S1-P1-1: restoreRemoteTunnelAfterRestart bounds storage.session.get (2s) and createDebuggerStartup bounds hung restore (8s) while awaiting resetDebugger', async () => {
    vi.useFakeTimers()

    // 1. Hung chrome.storage.session.get inside restoreRemoteTunnelAfterRestart resolves at 2000ms
    chromeMock.storage.session.get.mockImplementationOnce(() => new Promise(() => {}))
    let restoreSettled = false
    const restorePromise = remoteControlManager.restoreRemoteTunnelAfterRestart().then(() => {
      restoreSettled = true
    })

    await vi.advanceTimersByTimeAsync(1999)
    expect(restoreSettled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await restorePromise
    expect(restoreSettled).toBe(true)
    expect(chromeMock.storage.session.set).not.toHaveBeenCalled()

    // 2. Fast resetDebugger + hung remote restore resolves createDebuggerStartup at 8000ms
    const syncGroups = vi.fn(async () => {})
    let startupSettled = false
    const hungStartup = background
      .createDebuggerStartup({
        reset: async () => {},
        restoreRemote: () => new Promise<void>(() => {}),
        syncGroups,
      })
      .then(() => {
        startupSettled = true
      })

    await vi.advanceTimersByTimeAsync(7999)
    expect(startupSettled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await hungStartup
    expect(startupSettled).toBe(true)

    // 3. Slow resetDebugger (>8s) is STILL awaited before createDebuggerStartup resolves
    const slowReset = createDeferred<void>()
    let slowStartupSettled = false
    const slowResetStartup = background
      .createDebuggerStartup({
        reset: () => slowReset.promise,
        restoreRemote: () => new Promise<void>(() => {}),
        syncGroups,
      })
      .then(() => {
        slowStartupSettled = true
      })

    await vi.advanceTimersByTimeAsync(9000)
    expect(slowStartupSettled).toBe(false)

    slowReset.resolve()
    await slowResetStartup
    expect(slowStartupSettled).toBe(true)
  })

  test('R2-S1-P1-2: stopRemoteControl honors resumeAutoAttach=false and CANCELED_BY_USER pauses/clears auto-attach before stopping remote control', async () => {
    vi.stubGlobal('__BETTER_PLAYWRITER_REMOTE_URL__', 'https://remote.example.test')

    class FakeTunnelWebSocket {
      static OPEN = 1
      static CLOSED = 3
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((e: any) => void) | null = null
      onerror: ((e: any) => void) | null = null
      onclose: ((e: any) => void) | null = null
      send = vi.fn()
      close = vi.fn(() => {
        this.readyState = 3
      })
    }
    vi.stubGlobal('WebSocket', FakeTunnelWebSocket)

    const refreshAutomaticTabs = vi.fn(async () => {})
    remoteControlManager.configureRemoteControlManager({
      isLocalRelayOpen: () => true,
      detachAllTabDebuggers: () => {},
      markAllTabsConnecting: (tabs: Map<number, any>) => tabs,
      setTabConnecting: () => {},
      attachTab: async () => ({}),
      detachTab: (tabId: number) => {
        runtimeState.store.setState((state: any) => {
          const next = new Map(state.tabs)
          next.delete(tabId)
          return { tabs: next }
        })
      },
      announceConnectedTabs: async () => {},
      canRemoteControlAccessTab: () => true,
      canBroadcastEventToRemote: () => true,
      dispatchRelayMessage: async () => {},
      refreshAutomaticTabs,
    })

    // 1. Direct stopRemoteControl({ resumeAutoAttach: false }) skips refreshAutomaticTabs
    runtimeState.store.setState({
      tabs: new Map([[201, { state: 'connected', sessionId: 'pw-201', targetId: 't-201', attachOrder: 1 }]]),
      connectionState: 'connected',
    })
    await remoteControlManager.startRemoteControl(201)
    expect(remoteControlManager.stopRemoteControl({ resumeAutoAttach: false })).toBe(true)
    expect(refreshAutomaticTabs).not.toHaveBeenCalled()

    // 2. Default stopRemoteControl() still calls refreshAutomaticTabs
    await remoteControlManager.startRemoteControl(201)
    expect(remoteControlManager.stopRemoteControl()).toBe(true)
    expect(refreshAutomaticTabs).toHaveBeenCalledTimes(1)

    // 3. CANCELED_BY_USER pauses all tracked tabs and clears automaticTabs BEFORE stopRemoteControl({ resumeAutoAttach: false })
    refreshAutomaticTabs.mockClear()
    const observedDuringStop: Array<{
      options: any
      pausedSnapshot: number[]
      automaticSize: number
      aborted: boolean
    }> = []

    const autoAbort = new AbortController()
    autoAttach.automaticTabs.set(301, { abort: autoAbort, masks: ['https://example.com/*'] })
    runtimeState.store.setState({
      tabs: new Map([
        [301, { state: 'connected', sessionId: 'pw-301', targetId: 't-301', attachOrder: 1 }],
        [302, { state: 'connected', sessionId: 'pw-302', targetId: 't-302', attachOrder: 2 }],
      ]),
      connectionState: 'connected',
    })
    await remoteControlManager.startRemoteControl(301, { remoteTabIds: [302] })
    // Re-add an automatic tab entry to assert CANCELED_BY_USER clears automaticTabs before stopRemoteControl
    const extraAbort = new AbortController()
    autoAttach.automaticTabs.set(303, { abort: extraAbort, masks: ['https://example.com/*'] })

    debuggerSession.configureDebuggerSession({
      sendMessage: () => {},
      ensureLocalRelayConnection: async () => {},
      isLocalRelayOpen: () => true,
      isPreserveTabsOnDetach: () => false,
      getRemoteTunnel: () => remoteControlManager.getRemoteTunnel(),
      attachForRemote: async ({ attach }: any) => attach(),
      forgetRemoteTab: () => {},
      stopRemoteControl: (options?: { resumeAutoAttach?: boolean }) => {
        observedDuringStop.push({
          options,
          pausedSnapshot: [...autoAttach.pausedAutoAttachTabs].sort((a, b) => a - b),
          automaticSize: autoAttach.automaticTabs.size,
          aborted: extraAbort.signal.aborted,
        })
        return remoteControlManager.stopRemoteControl(options)
      },
      trackPendingGroupRemoval: () => {},
    })

    debuggerSession.onDebuggerDetach({ tabId: 301 }, 'canceled_by_user')

    expect(observedDuringStop).toEqual([
      {
        options: { resumeAutoAttach: false },
        pausedSnapshot: [301, 302, 303],
        automaticSize: 0,
        aborted: true,
      },
    ])
    expect(refreshAutomaticTabs).not.toHaveBeenCalled()
    expect(autoAttach.pausedAutoAttachTabs.has(301)).toBe(true)
    expect(autoAttach.pausedAutoAttachTabs.has(302)).toBe(true)
    expect(autoAttach.pausedAutoAttachTabs.has(303)).toBe(true)
    expect(autoAttach.automaticTabs.size).toBe(0)
    expect(runtimeState.store.getState().tabs.size).toBe(0)
  })

  test('R2-S1-P1-3: detachDebuggerForReconnect times out stalled detach after 10000ms and guards pendingDebuggerDetaches cleanup', async () => {
    vi.useFakeTimers()

    // 1. Stalled chrome.debugger.detach resolves at 10000ms and removes pending entry
    chromeMock.debugger.detach.mockImplementationOnce(() => new Promise(() => {}))
    let resolved = false
    const stalledDetach = debuggerSession.detachDebuggerForReconnect(401).then(() => {
      resolved = true
    })
    expect(debuggerSession.pendingDebuggerDetaches.has(401)).toBe(true)

    await vi.advanceTimersByTimeAsync(9999)
    expect(resolved).toBe(false)
    expect(debuggerSession.pendingDebuggerDetaches.has(401)).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    await stalledDetach
    expect(resolved).toBe(true)
    expect(debuggerSession.pendingDebuggerDetaches.has(401)).toBe(false)

    // 2. Stale detach finally does NOT delete a newer pendingDebuggerDetaches entry for the same tabId
    const firstDetachGate = createDeferred<void>()
    chromeMock.debugger.detach.mockImplementationOnce(() => firstDetachGate.promise)
    const firstDetach = debuggerSession.detachDebuggerForReconnect(402)
    expect(debuggerSession.pendingDebuggerDetaches.get(402)).toBe(firstDetach)

    const newerEntry = new Promise<void>(() => {})
    debuggerSession.pendingDebuggerDetaches.set(402, newerEntry)

    firstDetachGate.resolve()
    await firstDetach
    expect(debuggerSession.pendingDebuggerDetaches.get(402)).toBe(newerEntry)
    debuggerSession.pendingDebuggerDetaches.delete(402)
  })

  test('R2-S1-P1-4: maintainLoop does not clobber connectionState or preserveTabsOnDetach when reconnect() closes the socket mid-resolution', async () => {
    const handshakeGate = createDeferred<void>()

    class FakeWebSocket {
      static OPEN = 1
      static CLOSED = 3
      readyState = 1
      bufferedAmount = 0
      onopen: (() => void) | null = null
      onmessage: ((e: any) => void) | null = null
      onerror: ((e: any) => void) | null = null
      onclose: ((e: any) => void) | null = null
      constructor(_url: string) {
        queueMicrotask(() => {
          this.onopen?.()
        })
      }
      send(_data: string) {}
      close() {
        this.readyState = 3
      }
    }

    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    )

    let handshakeStarted = createDeferred<void>()
    relayConnection.configureRelayConnection({
      getRemoteTunnel: () => null,
      broadcastEventToRemoteRelays: () => {},
      detachAllTabDebuggers: () => {},
      markAllTabsConnecting: (tabs: Map<number, any>) =>
        new Map(Array.from(tabs.entries()).map(([id, tab]) => [id, { ...tab, state: 'connecting' as const }])),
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

    runtimeState.store.setState({
      tabs: new Map([[501, { state: 'connecting', sessionId: 'pw-501', targetId: 't-501', attachOrder: 1 }]]),
      connectionState: 'idle',
    })

    const originalEnsureConnection = relayConnection.connectionManager.ensureConnection.bind(
      relayConnection.connectionManager,
    )
    let callCount = 0
    const secondLoopSnapshot = createDeferred<{
      isConnected: boolean
      connectionState: string
      preserveTabsOnDetach: boolean
    }>()

    const ensureSpy = vi.spyOn(relayConnection.connectionManager, 'ensureConnection').mockImplementation(async () => {
      callCount += 1
      if (callCount === 1) {
        return originalEnsureConnection()
      }
      secondLoopSnapshot.resolve({
        isConnected: relayConnection.connectionManager.isConnected(),
        connectionState: runtimeState.store.getState().connectionState,
        preserveTabsOnDetach: relayConnection.connectionManager.preserveTabsOnDetach,
      })
      // Park the loop without scheduling timers so the test finishes cleanly.
      return new Promise<void>(() => {})
    })

    void relayConnection.connectionManager.maintainLoop()
    await handshakeStarted.promise

    // While ensureConnection() is in flight, reconnect() queues on connectionPromise.
    const reconnectPromise = relayConnection.connectionManager.reconnect('Identity updated')

    // Complete handshake: reconnect() closes the socket before maintainLoop() resumes.
    handshakeGate.resolve()
    await reconnectPromise

    const observed = await secondLoopSnapshot.promise
    expect(observed).toEqual({
      isConnected: false,
      connectionState: 'idle',
      preserveTabsOnDetach: true,
    })

    // Sanity check: when not interrupted by reconnect(), maintainLoop DOES mark connected & clear preserveTabsOnDetach
    ensureSpy.mockRestore()
    relayConnection.connectionManager.ws = null
    relayConnection.connectionManager.preserveTabsOnDetach = true
    runtimeState.store.setState({ connectionState: 'idle' })

    const normalHandshake = createDeferred<void>()
    handshakeStarted = createDeferred<void>()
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
        return normalHandshake.promise
      },
      getDebuggerCancellationSignal: () => new AbortController().signal,
      getCallStack: () => 'test-stack',
      checkMemory: () => {},
    })

    const sleepReached = createDeferred<{
      isConnected: boolean
      connectionState: string
      preserveTabsOnDetach: boolean
    }>()
    vi.spyOn(relayConnection.connectionManager as any, 'sleepInterruptible').mockImplementation(() => {
      sleepReached.resolve({
        isConnected: relayConnection.connectionManager.isConnected(),
        connectionState: runtimeState.store.getState().connectionState,
        preserveTabsOnDetach: relayConnection.connectionManager.preserveTabsOnDetach,
      })
      return new Promise<void>(() => {})
    })

    void relayConnection.connectionManager.maintainLoop()
    await handshakeStarted.promise
    normalHandshake.resolve()

    const normalObserved = await sleepReached.promise
    expect(normalObserved).toEqual({
      isConnected: true,
      connectionState: 'connected',
      preserveTabsOnDetach: false,
    })
  })
})
