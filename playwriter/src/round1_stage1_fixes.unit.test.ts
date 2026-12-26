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
    DetachReason: {
      TARGET_CLOSED: 'target_closed',
      CANCELED_BY_USER: 'canceled_by_user',
    },
    attach: vi.fn(async (_target?: any, _version?: any) => {}),
    detach: vi.fn(async () => {}),
    getTargets: vi.fn(async () => [] as Array<{ tabId?: number; attached?: boolean }>),
    sendCommand: vi.fn(async (_source: any, method: string) => {
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: 0, entries: [{ url: 'https://example.com/' }] }
      }
      if (method === 'Target.getTargetInfo') {
        return {
          targetInfo: {
            targetId: 'target-default',
            type: 'page',
            title: 'Example',
            url: 'https://example.com/',
            attached: true,
          },
        }
      }
      return {}
    }),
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
  },
  action: {
    setIcon: vi.fn(async () => {}),
    setTitle: vi.fn(async () => {}),
    setBadgeText: vi.fn(async () => {}),
    setBadgeBackgroundColor: vi.fn(async () => {}),
  },
  contextMenus: {
    create: vi.fn(),
    update: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    removeAll: vi.fn(async () => {}),
  },
}

vi.stubGlobal('chrome', chromeMock)
vi.stubGlobal('__BETTER_PLAYWRITER_REMOTE_URL__', null)
vi.stubGlobal('__PLAYWRITER_VERSION__', '0.0.212')
vi.stubGlobal('__PLAYWRITER_OPEN_WELCOME_PAGE__', false)

let runtimeState: any
let debuggerSession: any
let relayConnection: any
let tabGroups: any
let toolbarBridge: any
let sessionReattach: any

async function importExtensionModule(name: string): Promise<any> {
  const href = new URL(`../../extension/src/${name}.ts`, import.meta.url).href
  return import(/* @vite-ignore */ href)
}

beforeAll(async () => {
  runtimeState = await importExtensionModule('runtime-state')
  debuggerSession = await importExtensionModule('debugger-session')
  relayConnection = await importExtensionModule('relay-connection')
  tabGroups = await importExtensionModule('tab-groups')
  toolbarBridge = await importExtensionModule('toolbar-bridge')
  sessionReattach = await importExtensionModule('session-reattach')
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
  tabGroups.popupSourceTabMap.clear()
  toolbarBridge.skillRecordings.clear()
  relayConnection.connectionManager.ws = null
  relayConnection.connectionManager.preserveTabsOnDetach = false
  chromeMock.debugger.getTargets.mockResolvedValue([])
  chromeMock.debugger.attach.mockResolvedValue(undefined)
  chromeMock.debugger.detach.mockResolvedValue(undefined)
  chromeMock.scripting.executeScript.mockResolvedValue([])
  chromeMock.debugger.sendCommand.mockImplementation(async (_source: any, method: string) => {
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: 0, entries: [{ url: 'https://example.com/' }] }
    }
    if (method === 'Target.getTargetInfo') {
      return {
        targetInfo: {
          targetId: 'target-default',
          type: 'page',
          title: 'Example',
          url: 'https://example.com/',
          attached: true,
        },
      }
    }
    return {}
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.stubGlobal('chrome', chromeMock)
  vi.stubGlobal('__BETTER_PLAYWRITER_REMOTE_URL__', null)
  vi.stubGlobal('__PLAYWRITER_VERSION__', '0.0.212')
  vi.stubGlobal('__PLAYWRITER_OPEN_WELCOME_PAGE__', false)
})

describe('Round 1 Stage 1 Chrome Extension P1 fixes', () => {
  test('S1-P1-1: clears userApprovedExtensionPageTabs on CANCELED_BY_USER, dropTab, and main Target.detachedFromTarget', () => {
    const sentMessages: any[] = []
    debuggerSession.configureDebuggerSession({
      sendMessage: (msg) => sentMessages.push(msg),
      ensureLocalRelayConnection: async () => {},
      isLocalRelayOpen: () => true,
      isPreserveTabsOnDetach: () => false,
      getRemoteTunnel: () => null,
      attachForRemote: async ({ attach }) => attach(),
      forgetRemoteTab: () => {},
      stopRemoteControl: () => false,
      trackPendingGroupRemoval: () => {},
    })

    // 1. Main-tab Target.detachedFromTarget clears approval
    debuggerSession.addUserApprovedExtensionPageTab(101)
    runtimeState.store.setState({
      tabs: new Map([[101, { state: 'connected', sessionId: 'pw-101', targetId: 't-101', attachOrder: 1 }]]),
      connectionState: 'connected',
    })
    debuggerSession.onDebuggerEvent({ tabId: 101 }, 'Target.detachedFromTarget', { sessionId: 'pw-101' })
    expect(debuggerSession.isUserApprovedExtensionPageTab(101)).toBe(false)
    expect(runtimeState.store.getState().tabs.has(101)).toBe(false)

    // 2. dropTab() path in onDebuggerDetach clears approval
    debuggerSession.addUserApprovedExtensionPageTab(102)
    runtimeState.store.setState({
      tabs: new Map([[102, { state: 'connecting' }]]),
      connectionState: 'connected',
    })
    debuggerSession.onDebuggerDetach({ tabId: 102 }, 'target_closed')
    expect(debuggerSession.isUserApprovedExtensionPageTab(102)).toBe(false)
    expect(runtimeState.store.getState().tabs.has(102)).toBe(false)

    // 3. CANCELED_BY_USER clears approval for all tabs
    debuggerSession.addUserApprovedExtensionPageTab(103)
    debuggerSession.addUserApprovedExtensionPageTab(104)
    runtimeState.store.setState({
      tabs: new Map([[103, { state: 'connected', sessionId: 'pw-103', targetId: 't-103', attachOrder: 2 }]]),
      connectionState: 'connected',
    })
    debuggerSession.onDebuggerDetach({ tabId: 103 }, 'canceled_by_user')
    expect(debuggerSession.isUserApprovedExtensionPageTab(103)).toBe(false)
    expect(debuggerSession.isUserApprovedExtensionPageTab(104)).toBe(false)
    expect(sentMessages.some((m) => m.params?.method === 'Target.detachedFromTarget')).toBe(true)

    // 4. Direct helper clears only the requested tab
    debuggerSession.addUserApprovedExtensionPageTab(105)
    debuggerSession.addUserApprovedExtensionPageTab(106)
    debuggerSession.clearUserApprovedExtensionPageTab(105)
    expect(debuggerSession.isUserApprovedExtensionPageTab(105)).toBe(false)
    expect(debuggerSession.isUserApprovedExtensionPageTab(106)).toBe(true)
    debuggerSession.clearUserApprovedExtensionPageTab(106)
  })

  test('S1-P1-2: closeActiveSocket and reconnect tear down before stale.close so late 4001 onclose is a no-op', async () => {
    const detachAllTabDebuggers = vi.fn()
    relayConnection.configureRelayConnection({
      getRemoteTunnel: () => null,
      broadcastEventToRemoteRelays: () => {},
      detachAllTabDebuggers,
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
      awaitStartupReady: async () => {},
      getDebuggerCancellationSignal: () => new AbortController().signal,
      getCallStack: () => 'test-stack',
      checkMemory: () => {},
    })

    runtimeState.store.setState({
      tabs: new Map([[201, { state: 'connected', sessionId: 'pw-201', targetId: 't-201', attachOrder: 1 }]]),
      connectionState: 'connected',
    })
    toolbarBridge.skillRecordings.set('t-201', 'rec-1')

    const callOrder: string[] = []
    let closeObservedWs: unknown = 'unset'
    const staleSocket = {
      readyState: 1,
      onclose: null as ((event: any) => void) | null,
      close: vi.fn((code?: number, reason?: string) => {
        callOrder.push(`close:${code}:${reason}`)
        closeObservedWs = relayConnection.connectionManager.ws
      }),
    }
    // Simulate real socket.onclose guard: only tears down when manager.ws === socket
    staleSocket.onclose = (event: { code: number; reason: string }) => {
      if (relayConnection.connectionManager.ws === (staleSocket as any)) {
        runtimeState.store.setState({ tabs: new Map(), connectionState: 'extension-replaced', errorText: event.reason })
      }
    }

    relayConnection.connectionManager.ws = staleSocket as any
    const closed = relayConnection.connectionManager.closeActiveSocket('Heartbeat timeout', 1000)

    expect(closed).toBe(true)
    expect(closeObservedWs).toBeNull()
    expect(relayConnection.connectionManager.ws).toBeNull()
    expect(toolbarBridge.skillRecordings.size).toBe(0)
    expect(detachAllTabDebuggers).toHaveBeenCalledTimes(1)
    expect(staleSocket.close).toHaveBeenCalledWith(1000, 'Heartbeat timeout')
    expect(runtimeState.store.getState().connectionState).toBe('idle')
    expect(runtimeState.store.getState().tabs.get(201)?.state).toBe('connecting')

    // Late 4001 Extension Replaced on stale socket must not wipe tabs or flip state
    staleSocket.onclose?.({ code: 4001, reason: 'Extension Replaced' })
    expect(runtimeState.store.getState().connectionState).toBe('idle')
    expect(runtimeState.store.getState().tabs.has(201)).toBe(true)

    // reconnect() uses the same synchronous teardown path
    const secondSocket = {
      readyState: 1,
      close: vi.fn(),
    }
    relayConnection.connectionManager.ws = secondSocket as any
    toolbarBridge.skillRecordings.set('t-201', 'rec-2')
    await relayConnection.connectionManager.reconnect('Identity updated')
    expect(relayConnection.connectionManager.ws).toBeNull()
    expect(toolbarBridge.skillRecordings.size).toBe(0)
    expect(secondSocket.close).toHaveBeenCalledWith(1000, 'Identity updated')
  })

  test('S1-P1-3: attachTabDebugger and reattachTab do not resurrect tabs detached mid-attach', async () => {
    const sentMessages: any[] = []
    debuggerSession.configureDebuggerSession({
      sendMessage: (msg) => sentMessages.push(msg),
      ensureLocalRelayConnection: async () => {},
      isLocalRelayOpen: () => true,
      isPreserveTabsOnDetach: () => false,
      getRemoteTunnel: () => null,
      attachForRemote: async ({ attach }) => attach(),
      forgetRemoteTab: () => {},
      stopRemoteControl: () => false,
      trackPendingGroupRemoval: () => {},
    })

    // Case 1: tab detached while attachTabDebugger awaits post-attach CDP setup
    const targetInfoGate = createDeferred<any>()
    chromeMock.debugger.sendCommand.mockImplementation(async (_source: any, method: string) => {
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: 0, entries: [{ url: 'https://example.com/' }] }
      }
      if (method === 'Target.getTargetInfo') {
        return await targetInfoGate.promise
      }
      return {}
    })

    debuggerSession.setTabConnecting(301)
    const attachPromise = debuggerSession.attachTab(301)

    // Wait until chrome.debugger.attach has run and Target.getTargetInfo is pending
    await vi.waitFor(() => {
      expect(chromeMock.debugger.attach).toHaveBeenCalledWith({ tabId: 301 }, '1.3')
    })

    // Tab is removed while CDP setup is in flight
    runtimeState.store.setState({ tabs: new Map() })
    targetInfoGate.resolve({
      targetInfo: {
        targetId: 't-301',
        type: 'page',
        title: 'Example',
        url: 'https://example.com/',
        attached: true,
      },
    })

    await expect(attachPromise).rejects.toThrow('Tab detached during attach')
    expect(chromeMock.debugger.detach).toHaveBeenCalledWith({ tabId: 301 })
    expect(runtimeState.store.getState().tabs.has(301)).toBe(false)
    expect(sentMessages.some((m) => m.params?.method === 'Target.attachedToTarget')).toBe(false)

    // Case 2: tab detached during reattachTab before attachTab runs
    vi.clearAllMocks()
    sessionReattach.startTabSession(302)
    const tabGetGate = createDeferred<any>()
    chromeMock.tabs.get.mockImplementationOnce(() => tabGetGate.promise)
    const tabInfo = { state: 'connected' as const, sessionId: 'pw-302', targetId: 't-302', attachOrder: 1 }
    runtimeState.store.setState({ tabs: new Map([[302, tabInfo]]), connectionState: 'connected' })

    const reattachPromise = debuggerSession.reattachTab({ tabId: 302, tab: tabInfo })
    await vi.waitFor(() => {
      expect(chromeMock.tabs.get).toHaveBeenCalledWith(302)
    })
    runtimeState.store.setState({ tabs: new Map() })
    tabGetGate.resolve({ id: 302, url: 'https://example.com/', groupId: -1, windowId: 1 })

    expect(await reattachPromise).toBe(false)
    expect(chromeMock.debugger.attach).not.toHaveBeenCalled()
    expect(runtimeState.store.getState().tabs.has(302)).toBe(false)
  })

  test('S1-P1-4: resetDebugger tracks pendingDebuggerDetaches, blocks early attachTab, and gates relay ready handshake', async () => {
    debuggerSession.configureDebuggerSession({
      sendMessage: () => {},
      ensureLocalRelayConnection: async () => {},
      isLocalRelayOpen: () => true,
      isPreserveTabsOnDetach: () => false,
      getRemoteTunnel: () => null,
      attachForRemote: async ({ attach }) => attach(),
      forgetRemoteTab: () => {},
      stopRemoteControl: () => false,
      trackPendingGroupRemoval: () => {},
    })

    const detachGate = createDeferred<void>()
    chromeMock.debugger.getTargets.mockResolvedValueOnce([{ tabId: 401, attached: true }])
    chromeMock.debugger.detach.mockImplementationOnce(() => detachGate.promise)

    const order: string[] = []
    chromeMock.debugger.attach.mockImplementationOnce(async ({ tabId }: any) => {
      order.push(`attach:${tabId}`)
    })

    const resetPromise = debuggerSession.resetDebugger()
    await vi.waitFor(() => {
      expect(debuggerSession.pendingDebuggerDetaches.has(401)).toBe(true)
    })

    // Start attaching a new tab while resetDebugger is still detaching old target 401
    debuggerSession.setTabConnecting(402)
    const attachPromise = debuggerSession.attachTab(402)

    // Give microtasks a turn — attach MUST NOT fire before resetDebugger finishes
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual([])

    order.push('reset-done')
    detachGate.resolve()
    await Promise.all([resetPromise, attachPromise])
    expect(order).toEqual(['reset-done', 'attach:402'])
    expect(debuggerSession.pendingDebuggerDetaches.has(401)).toBe(false)

    // Local relay handshake waits for awaitStartupReady before sending `ready`
    const startupGate = createDeferred<void>()
    const sentFrames: any[] = []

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
      send(data: string) {
        sentFrames.push(JSON.parse(data))
      }
      close() {
        this.readyState = 3
      }
    }

    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    )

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
      announceConnectedTabs: async () => {
        sentFrames.push({ method: 'announced' })
      },
      detachDebuggerForReconnect: async () => {},
      awaitPendingDebuggerDetach: () => undefined,
      hasInFlightTabAttach: () => false,
      attachTab: async () => {
        throw new Error('unused')
      },
      awaitStartupReady: () => startupGate.promise,
      getDebuggerCancellationSignal: () => new AbortController().signal,
      getCallStack: () => '',
      checkMemory: () => {},
    })

    const connectPromise = relayConnection.connectionManager.ensureConnection()
    await new Promise((r) => setTimeout(r, 20))
    expect(sentFrames.some((f) => f.method === 'ready')).toBe(false)
    expect(sentFrames.some((f) => f.method === 'announced')).toBe(false)

    startupGate.resolve()
    await connectPromise
    expect(sentFrames.filter((f) => f.method !== 'hello').map((f) => f.method)).toEqual(['announced', 'ready'])
    relayConnection.connectionManager.ws = null

    // Stalled detach inside resetDebugger is bounded by 3000ms timeout and clears pendingDebuggerDetaches
    vi.useFakeTimers()
    chromeMock.debugger.getTargets.mockResolvedValueOnce([{ tabId: 403, attached: true }])
    chromeMock.debugger.detach.mockImplementationOnce(() => new Promise(() => {}))
    const stalledReset = debuggerSession.resetDebugger()
    await vi.advanceTimersByTimeAsync(10)
    expect(debuggerSession.pendingDebuggerDetaches.has(403)).toBe(true)
    await vi.advanceTimersByTimeAsync(3000)
    await stalledReset
    expect(debuggerSession.pendingDebuggerDetaches.has(403)).toBe(false)
  })

  test('S1-P1-5: handleTabGroupUpdated uses openerTabId fallback, checks pendingUrl, and wraps remote children in attachForRemote', async () => {
    const attachForRemote = vi.fn(async (_tabId: number, attach: () => Promise<any>) => attach())
    const connectTab = vi.fn(async () => {})

    tabGroups.configureTabGroups({
      isRemoteActive: () => true,
      isRemoteOwnedTab: (tabId) => tabId === 500,
      attachForRemote,
      connectTab,
      detachTab: () => {},
      disconnectTab: async () => {},
      getDebuggerCancellationSignal: () => new AbortController().signal,
      isAutomaticTab: () => false,
      pauseAutomaticTab: () => {},
    })

    runtimeState.store.setState({
      tabs: new Map([
        [
          500,
          {
            state: 'connected',
            sessionId: 'pw-500',
            targetId: 't-500',
            attachOrder: 1,
            groupTitle: 'RemoteWork',
            groupKey: 'remote:1',
            groupColor: 'blue',
          },
        ],
      ]),
      connectionState: 'connected',
    })

    chromeMock.tabGroups.query.mockResolvedValue([{ id: 77, title: 'RemoteWork', windowId: 1 }])

    // 1. Restricted pendingUrl is rejected even if tab.url is blank
    chromeMock.tabs.get.mockResolvedValueOnce({
      id: 501,
      url: '',
      pendingUrl: 'chrome://settings',
      groupId: 77,
      openerTabId: 500,
      windowId: 1,
    } as any)
    tabGroups.handleTabGroupUpdated(501, { groupId: 77 }, { id: 501, url: '', groupId: 77 } as any)
    await tabGroups.getTabGroupQueue()
    expect(connectTab).not.toHaveBeenCalled()
    expect(attachForRemote).not.toHaveBeenCalled()

    // 2. Non-restricted child tab without popupSourceTabMap entry falls back to currentTab.openerTabId
    //    and wraps connectTab in attachForRemote
    chromeMock.tabs.get.mockResolvedValueOnce({
      id: 502,
      url: 'https://example.com/popup',
      groupId: 77,
      openerTabId: 500,
      windowId: 1,
    } as any)
    tabGroups.handleTabGroupUpdated(502, { groupId: 77 }, { id: 502, url: '', groupId: 77 } as any)
    await tabGroups.getTabGroupQueue()
    expect(attachForRemote).toHaveBeenCalledTimes(1)
    expect(attachForRemote).toHaveBeenCalledWith(502, expect.any(Function))
    expect(connectTab).toHaveBeenCalledWith(502, {
      groupTitle: 'RemoteWork',
      groupKey: 'remote:1',
      groupColor: 'blue',
    })
  })

  test('S1-P1-6: attachTabDebugger preserves extension-replaced/idle when local relay closed; CANCELED_BY_USER keeps connected and cleans tab UI', async () => {
    let localRelayOpen = false
    debuggerSession.configureDebuggerSession({
      sendMessage: () => {},
      ensureLocalRelayConnection: async () => {},
      isLocalRelayOpen: () => localRelayOpen,
      isPreserveTabsOnDetach: () => false,
      getRemoteTunnel: () => null,
      attachForRemote: async ({ attach }) => attach(),
      forgetRemoteTab: () => {},
      stopRemoteControl: () => false,
      trackPendingGroupRemoval: () => {},
    })

    // 1. extension-replaced must NOT be clobbered to connected by attachTab
    runtimeState.store.setState({
      tabs: new Map([[601, { state: 'connecting' }]]),
      connectionState: 'extension-replaced',
      errorText: 'Another Better Playwriter extension took over the connection',
    })
    await debuggerSession.attachTab(601)
    expect(runtimeState.store.getState().tabs.get(601)?.state).toBe('connected')
    expect(runtimeState.store.getState().connectionState).toBe('extension-replaced')
    expect(runtimeState.store.getState().errorText).toBe('Another Better Playwriter extension took over the connection')

    // 2. idle + localRelayOpen=false (remote-only) must NOT flip connectionState to connected
    runtimeState.store.setState({
      tabs: new Map([[602, { state: 'connecting' }]]),
      connectionState: 'idle',
      errorText: undefined,
    })
    await debuggerSession.attachTab(602)
    expect(runtimeState.store.getState().tabs.get(602)?.state).toBe('connected')
    expect(runtimeState.store.getState().connectionState).toBe('idle')

    // 3. idle + localRelayOpen=true DOES transition connectionState to connected
    localRelayOpen = true
    runtimeState.store.setState({
      tabs: new Map([[603, { state: 'connecting' }]]),
      connectionState: 'idle',
      errorText: undefined,
    })
    await debuggerSession.attachTab(603)
    expect(runtimeState.store.getState().tabs.get(603)?.state).toBe('connected')
    expect(runtimeState.store.getState().connectionState).toBe('connected')

    // 4. CANCELED_BY_USER with local relay OPEN keeps connectionState='connected' and runs toolbar + ghost cursor cleanup
    chromeMock.scripting.executeScript.mockClear()
    runtimeState.store.setState({
      tabs: new Map([
        [603, { state: 'connected', sessionId: 'pw-603', targetId: 't-603', attachOrder: 1 }],
        [604, { state: 'connected', sessionId: 'pw-604', targetId: 't-604', attachOrder: 2 }],
      ]),
      connectionState: 'connected',
    })
    debuggerSession.onDebuggerDetach({ tabId: 603 }, 'canceled_by_user')
    expect(runtimeState.store.getState().tabs.size).toBe(0)
    expect(runtimeState.store.getState().connectionState).toBe('connected')

    const cleanupCalls = chromeMock.scripting.executeScript.mock.calls.map(([arg]: any[]) => ({
      tabId: arg?.target?.tabId,
      world: arg?.world,
      source: String(arg?.func),
    }))
    for (const tabId of [603, 604]) {
      expect(cleanupCalls.some((c) => c.tabId === tabId && c.source.includes('__playwriterToolbarDestroy'))).toBe(true)
      expect(cleanupCalls.some((c) => c.tabId === tabId && c.source.includes('__playwriter_ghost_cursor__'))).toBe(true)
    }

    // 5. CANCELED_BY_USER with local relay CLOSED transitions to 'idle'
    localRelayOpen = false
    runtimeState.store.setState({
      tabs: new Map([[605, { state: 'connected', sessionId: 'pw-605', targetId: 't-605', attachOrder: 3 }]]),
      connectionState: 'connected',
    })
    debuggerSession.onDebuggerDetach({ tabId: 605 }, 'canceled_by_user')
    expect(runtimeState.store.getState().tabs.size).toBe(0)
    expect(runtimeState.store.getState().connectionState).toBe('idle')
  })
})
