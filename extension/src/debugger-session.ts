import type { TabInfo } from './types'
import type { Protocol } from 'better-playwriter/src/cdp-types'
import {
  DEFAULT_TAB_GROUP_TITLE,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
  type ExtensionCommandMessage,
} from 'better-playwriter/src/protocol'
import { matchesAutoAttachMask } from 'better-playwriter/src/auto-attach-rules'
import {
  getRemoteCdpCommandRejection,
  isRemoteTabGroupKey,
  isTabVisibleToRemoteControl,
} from 'better-playwriter/src/remote-control'
import {
  canReattach,
  recordInitScript,
  recordSetupCommand,
  replaySetup,
  resolveSetupParams,
  startTabSession,
  takeRemovedFrameIds,
  trackFrameEvent,
} from './session-reattach'
import {
  automaticTabs,
  clearAutomaticTab,
  pausedAutoAttachTabs,
  rememberManuallyAttachedTab,
  saveAutoAttachPauses,
} from './auto-attach'
import { tabAssignments } from './context-menus'
import { injectToolbar } from './toolbar-bridge'
import {
  FAST_CDP_COMMAND_TIMEOUT_MS,
  OUR_EXTENSION_IDS,
  getBlockedNavigationError,
  isRestrictedUrl,
  logger,
  sendCommandWithTimeout,
  sleep,
  store,
  tabSessionScope,
  withTimeout,
} from './runtime-state'
import { resolveTabGroupKey } from './tab-groups'
import type { RemoteTunnelRuntime } from './remote-control-manager'

export type AttachTabResult = {
  targetInfo: Protocol.Target.TargetInfo
  sessionId: string
}

export type AttachTabOptions = {
  skipAttachedEvent?: boolean
  signal?: AbortSignal
  // Reuse the Playwright sessionId of a tab Chrome detached unexpectedly (see reattachTab).
  sessionId?: string
}

export type DebuggerSessionDeps = {
  sendMessage: (message: any) => void
  ensureLocalRelayConnection: () => Promise<void>
  isLocalRelayOpen: () => boolean
  isPreserveTabsOnDetach: () => boolean
  getRemoteTunnel: () => RemoteTunnelRuntime | null
  attachForRemote: <T>(args: { runtime: RemoteTunnelRuntime; tabId: number; attach: () => Promise<T> }) => Promise<T>
  forgetRemoteTab: (tabId: number) => void
  stopRemoteControl: (options?: { resumeAutoAttach?: boolean }) => boolean
  trackPendingGroupRemoval: (tabId: number) => void
}

let deps: DebuggerSessionDeps = {
  sendMessage: () => {},
  ensureLocalRelayConnection: async () => {},
  isLocalRelayOpen: () => false,
  isPreserveTabsOnDetach: () => false,
  getRemoteTunnel: () => null,
  attachForRemote: async ({ attach }) => attach(),
  forgetRemoteTab: () => {},
  stopRemoteControl: () => false,
  trackPendingGroupRemoval: () => {},
}

export function configureDebuggerSession(nextDeps: DebuggerSessionDeps): void {
  deps = nextDeps
}

export const childSessions: Map<string, { tabId: number; targetId?: string }> = new Map()
let nextSessionId = 1
// Cache Target.setAutoAttach params so existing and future tabs enable OOPIF target events.
// This ensures Playwright can build the iframe frame tree when connecting over CDP.
let autoAttachParams: Protocol.Target.SetAutoAttachRequest | null = null

export const pendingDebuggerDetaches = new Map<number, Promise<void>>()
// Concurrent attaches of one tab share one promise. The relay handshake
// re-attaches 'connecting' tabs while connectTab can attach the same tab; a
// second chrome.debugger.attach fails with "Another debugger is already attached".
export const inFlightTabAttaches = new Map<number, Promise<AttachTabResult>>()
// Chrome detached the tab because another extension injected its iframe (see session-reattach.ts).
// Reattach with the same sessionId and restore the session so the Playwright page stays valid.
const tabReattaches = new Map<number, Promise<boolean>>()

let debuggerCancellation = new AbortController()
let startupResetPromise: Promise<void> = Promise.resolve()

// Tabs the user attached with an icon click while on one of our extension pages. A CDP client
// there runs with this extension's privileges, so only the user can grant it, never an agent
// (getBlockedNavigationError), and Remote control peers cannot send commands to it (handleCommand).
const userApprovedExtensionPageTabs = new Set<number>()

export function getDebuggerCancellationSignal(): AbortSignal {
  return debuggerCancellation.signal
}

export function getStartupResetPromise(): Promise<void> {
  return startupResetPromise
}

export function isUserApprovedExtensionPageTab(tabId: number): boolean {
  return userApprovedExtensionPageTabs.has(tabId)
}

export function addUserApprovedExtensionPageTab(tabId: number): void {
  userApprovedExtensionPageTabs.add(tabId)
}

export function clearUserApprovedExtensionPageTab(tabId: number): void {
  userApprovedExtensionPageTabs.delete(tabId)
}

/**
 * Checks whether a tab is visible to Remote Control peers. Local CLI/MCP session-owned tabs,
 * locally assigned tabs, and user-approved extension pages remain strictly local.
 */
export function canRemoteControlAccessTab({
  tabId,
  tab,
  runtime = deps.getRemoteTunnel(),
}: {
  tabId: number
  tab?: TabInfo
  runtime?: RemoteTunnelRuntime | null
}): boolean {
  return isTabVisibleToRemoteControl({
    tabId,
    groupKey: tab?.groupKey,
    anchorTabId: runtime?.anchorTabId,
    remoteTabIds: runtime?.remoteTabIds,
    isExtensionPage: isUserApprovedExtensionPageTab(tabId),
    isAssignedToLocalSession: Boolean(tab?.targetId && tabAssignments.has(tab.targetId)),
  })
}

function resolveTabForRemoteEvent(
  eventSessionId?: string,
  eventTargetId?: string,
): { tabId: number; tab: TabInfo } | undefined {
  if (eventSessionId) {
    const found = getTabBySessionId(eventSessionId)
    if (found) {
      return found
    }
    const child = childSessions.get(eventSessionId)
    if (child) {
      const tab = store.getState().tabs.get(child.tabId)
      if (tab) {
        return { tabId: child.tabId, tab }
      }
    }
  }
  if (eventTargetId) {
    return getTabByTargetId(eventTargetId)
  }
  return undefined
}

/**
 * Determines whether a relay-bound message is a CDP event for a tab that Remote Control may access.
 * Fails closed when an event references an unknown or already-removed session/target id.
 */
export function canBroadcastEventToRemote(message: any): boolean {
  if (message?.method !== 'forwardCDPEvent') {
    return false
  }
  const eventSessionId =
    typeof message.params?.sessionId === 'string'
      ? message.params.sessionId
      : typeof message.params?.params?.sessionId === 'string'
        ? message.params.params.sessionId
        : undefined
  const eventTargetId =
    typeof message.params?.params?.targetInfo?.targetId === 'string'
      ? message.params.params.targetInfo.targetId
      : typeof message.params?.params?.targetId === 'string'
        ? message.params.params.targetId
        : undefined

  const owner = resolveTabForRemoteEvent(eventSessionId, eventTargetId)
  if (owner) {
    return canRemoteControlAccessTab({ tabId: owner.tabId, tab: owner.tab, runtime: deps.getRemoteTunnel() })
  }
  if (message.params?.ownerKey && !isRemoteTabGroupKey(message.params.ownerKey)) {
    return false
  }
  if (eventSessionId || eventTargetId) {
    return false
  }
  return true
}

export function getCallStack(): string {
  const stack = new Error().stack || ''
  return stack.split('\n').slice(2, 6).join(' <- ').replace(/\s+/g, ' ')
}

export function detachDebuggerForReconnect(tabId: number): Promise<void> {
  const pending = pendingDebuggerDetaches.get(tabId)
  if (pending) return pending
  // Bound stalled Chrome detaches below the 15s handshake timeout while giving
  // legitimate detaches and relay-restart windows ample time to finish.
  const detach = withTimeout(
    chrome.debugger.detach({ tabId }).catch((err) => {
      logger.debug('Error detaching from tab:', tabId, err?.message ?? String(err))
    }),
    10_000,
    undefined,
  ).finally(() => {
    if (pendingDebuggerDetaches.get(tabId) === detach) {
      pendingDebuggerDetaches.delete(tabId)
    }
  })
  pendingDebuggerDetaches.set(tabId, detach)
  return detach
}

// No relay consumes the tabs anymore: drop debuggers so a later reconnect re-attaches fresh.
export function detachAllTabDebuggers(): void {
  for (const tabId of store.getState().tabs.keys()) {
    void detachDebuggerForReconnect(tabId)
  }
  childSessions.clear()
}

export function markAllTabsConnecting(tabs: Map<number, TabInfo>): Map<number, TabInfo> {
  return new Map(
    Array.from(tabs.entries()).map(([tabId, tab]) => {
      return [tabId, { ...tab, state: 'connecting' as const }]
    }),
  )
}

export function getTabBySessionId(sessionId: string): { tabId: number; tab: TabInfo } | undefined {
  for (const [tabId, tab] of store.getState().tabs) {
    if (tab.sessionId === sessionId) {
      return { tabId, tab }
    }
  }
  return undefined
}

export function getTabByTargetId(targetId: string): { tabId: number; tab: TabInfo } | undefined {
  for (const [tabId, tab] of store.getState().tabs) {
    if (tab.targetId === targetId) {
      return { tabId, tab }
    }
  }
  return undefined
}

function emitChildDetachesForTab(tabId: number): void {
  const childEntries = Array.from(childSessions.entries()).filter(([_, parentTab]) => parentTab.tabId === tabId)

  childEntries.forEach(([childSessionId, parentTab]) => {
    const childDetachParams: Protocol.Target.DetachedFromTargetEvent = parentTab.targetId
      ? { sessionId: childSessionId, targetId: parentTab.targetId }
      : { sessionId: childSessionId }
    deps.sendMessage({
      method: 'forwardCDPEvent',
      params: {
        method: 'Target.detachedFromTarget',
        params: childDetachParams,
      },
    })
    logger.debug('Cleaning up child session:', childSessionId, 'for tab:', tabId)
    childSessions.delete(childSessionId)
  })
}

// Resolve which tab a CDP command targets by checking sessionId sources in priority order:
// 1. Top-level sessionId (the CDP session the command was sent on)
// 2. params.sessionId (e.g. Target.detachFromTarget on the root session, see #40)
// 3. params.targetId (e.g. Target.closeTarget)
function getTabForCommand(msg: ExtensionCommandMessage): { tabId: number; tab: TabInfo } | undefined {
  const sessionId = msg.params.sessionId
  if (sessionId) {
    const found = getTabBySessionId(sessionId)
    if (found) {
      return found
    }
    const child = childSessions.get(sessionId)
    if (child) {
      const tab = store.getState().tabs.get(child.tabId)
      if (tab) {
        return { tabId: child.tabId, tab }
      }
    }
  }

  const paramsSessionId =
    msg.params.params && 'sessionId' in msg.params.params && typeof msg.params.params.sessionId === 'string'
      ? msg.params.params.sessionId
      : undefined
  if (paramsSessionId) {
    const found = getTabBySessionId(paramsSessionId)
    if (found) {
      return found
    }
    const child = childSessions.get(paramsSessionId)
    if (child) {
      const tab = store.getState().tabs.get(child.tabId)
      if (tab) {
        return { tabId: child.tabId, tab }
      }
    }
  }

  const targetId =
    msg.params.params && 'targetId' in msg.params.params && typeof msg.params.params.targetId === 'string'
      ? msg.params.params.targetId
      : undefined
  if (targetId) {
    return getTabByTargetId(targetId)
  }

  return undefined
}

async function isNormalWindow(windowId: number | undefined): Promise<boolean> {
  if (windowId === undefined) return false
  const win = await chrome.windows.get(windowId).catch(() => undefined)
  return win?.type === 'normal'
}

async function getPreferredWindowId(
  options: { groupKey?: string; groupTitle?: string } = {},
): Promise<number | undefined> {
  const { preferredWindowId, currentTabId, tabs } = store.getState()

  const hasSessionAffinity = Boolean(
    options.groupKey || (options.groupTitle && options.groupTitle !== DEFAULT_TAB_GROUP_TITLE),
  )
  if (hasSessionAffinity) {
    const matches = Array.from(tabs.entries()).filter(([_, info]) =>
      options.groupKey ? info.groupKey === options.groupKey : info.groupTitle === options.groupTitle,
    )
    matches.sort((a, b) => {
      const rank = (state: TabInfo['state']) => (state === 'connected' ? 0 : state === 'connecting' ? 1 : 2)
      return rank(a[1].state) - rank(b[1].state)
    })
    for (const [existingTabId] of matches) {
      const existingTab = await chrome.tabs.get(existingTabId).catch(() => undefined)
      if (await isNormalWindow(existingTab?.windowId)) {
        return existingTab!.windowId
      }
    }
  }

  if (preferredWindowId !== undefined) {
    if (await isNormalWindow(preferredWindowId)) {
      return preferredWindowId
    }
    store.setState({ preferredWindowId: undefined })
  }

  if (currentTabId !== undefined) {
    const tab = await chrome.tabs.get(currentTabId).catch(() => undefined)
    if (await isNormalWindow(tab?.windowId)) {
      return tab!.windowId
    }
  }

  try {
    const focusedWindow = await chrome.windows.getLastFocused({ populate: false, windowTypes: ['normal'] })
    if (focusedWindow?.type === 'normal' && focusedWindow.id !== undefined) {
      return focusedWindow.id
    }
  } catch {}

  try {
    const [firstNormal] = await chrome.windows.getAll({ populate: false, windowTypes: ['normal'] })
    return firstNormal?.id
  } catch {
    return undefined
  }
}

async function createTabInPreferredWindow(options: {
  url: string
  active: boolean
  groupKey?: string
  groupTitle?: string
}): Promise<chrome.tabs.Tab> {
  const windowId = await getPreferredWindowId({
    groupKey: options.groupKey,
    groupTitle: options.groupTitle,
  })
  const createProperties: chrome.tabs.CreateProperties = {
    url: options.url,
    active: options.active,
    ...(windowId !== undefined ? { windowId } : {}),
  }

  try {
    return await chrome.tabs.create(createProperties)
  } catch (error) {
    logger.debug('Could not create tab in preferred window, falling back:', (error as Error).message)
    return await chrome.tabs.create({ url: options.url, active: options.active })
  }
}

// Serialize concurrent Target.createTarget flows (tab creation -> debugger attach ->
// tab-group update) so two parallel clients never interleave chrome.tabs.create,
// chrome.debugger.attach, and chrome.tabs.group in the same CrBrowserMain tick.
let createAttachedTabQueue: Promise<void> = Promise.resolve()

function enqueueCreateAttachedTab<T>(op: () => Promise<T>): Promise<T> {
  const result = createAttachedTabQueue.then(op)
  createAttachedTabQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export function createAttachedTab({
  url,
  groupTitle,
  groupKey,
  groupColor,
  remoteRuntime,
  skipAttachedEvent,
}: {
  url: string
  groupTitle?: string
  groupKey?: string
  groupColor?: chrome.tabGroups.ColorEnum
  remoteRuntime?: RemoteTunnelRuntime
  skipAttachedEvent?: boolean
}): Promise<AttachTabResult & { tabId: number }> {
  return enqueueCreateAttachedTab(async () => {
    const signal = debuggerCancellation.signal
    const { id: tabId } = await createTabInPreferredWindow({ url, active: false, groupKey, groupTitle })
    if (tabId === undefined) throw new Error('Failed to create tab - no tab ID returned')

    try {
      signal.throwIfAborted()
      setTabConnecting(tabId, { groupTitle, groupKey, groupColor })
      if (!skipAttachedEvent) await sleep(100)
      signal.throwIfAborted()
      const attach = () => attachTab(tabId, { skipAttachedEvent, signal })
      const result = remoteRuntime ? await deps.attachForRemote({ runtime: remoteRuntime, tabId, attach }) : await attach()
      return { ...result, tabId }
    } catch (error) {
      if (store.getState().tabs.get(tabId)?.state === 'connecting') detachTab(tabId, false)
      // The caller never got the tab. Preserve active tabs and tabs that changed URL.
      const tab = await chrome.tabs.get(tabId).catch(() => undefined)
      if (tab && !tab.active && (tab.pendingUrl || tab.url) === url) {
        await chrome.tabs.remove(tabId).catch(() => {})
      }
      throw error
    }
  })
}

export async function handleCommand(
  msg: ExtensionCommandMessage,
  { remoteRuntime }: { remoteRuntime?: RemoteTunnelRuntime },
): Promise<any> {
  if (msg.method !== 'forwardCDPCommand') return

  if (remoteRuntime && deps.getRemoteTunnel() !== remoteRuntime) {
    throw new Error('Remote control was stopped by the user.')
  }

  // Tunneled relays: reject whole-profile destructive commands before routing.
  if (remoteRuntime) {
    const rejection = getRemoteCdpCommandRejection(msg.params.method)
    if (rejection) {
      throw new Error(rejection)
    }
  }

  if (msg.params.method === 'Target.createTarget' || msg.params.method === 'Page.navigate') {
    const navigationError = getBlockedNavigationError(msg.params.params?.url || 'about:blank')
    if (navigationError) {
      throw new Error(navigationError)
    }
  }

  const resolved = getTabForCommand(msg)
  let targetTabId = resolved?.tabId
  let targetTab = resolved?.tab
  if (remoteRuntime && targetTabId !== undefined) {
    if (userApprovedExtensionPageTabs.has(targetTabId)) {
      throw new Error('Remote control cannot use Better Playwriter extension pages.')
    }
    if (!canRemoteControlAccessTab({ tabId: targetTabId, tab: targetTab, runtime: remoteRuntime })) {
      throw new Error('Tab belongs to a local Better Playwriter session and is not shared over Remote control.')
    }
  }
  // Hold commands while reattachTab restores the session (same sessionId), Chrome would reject them.
  if (targetTabId) {
    await tabReattaches.get(targetTabId)
    if (remoteRuntime && deps.getRemoteTunnel() !== remoteRuntime) {
      throw new Error('Remote control was stopped by the user.')
    }
  }

  const debuggee = targetTabId ? { tabId: targetTabId } : undefined

  // Root-level Target.setAutoAttach must apply to all connected tabs since
  // CDP auto-attach is per-debugger-session. Without this, OOPIF targets never attach.
  if (msg.params.method === 'Target.setAutoAttach' && !msg.params.sessionId) {
    const params = msg.params.params
    if (!params) {
      return {}
    }

    if (remoteRuntime) {
      autoAttachParams ??= params
    } else {
      autoAttachParams = params
    }
    const connectedTabIds = Array.from(store.getState().tabs.entries())
      .filter(([tabId, info]) => {
        if (info.state !== 'connected') {
          return false
        }
        return !remoteRuntime || canRemoteControlAccessTab({ tabId, tab: info, runtime: remoteRuntime })
      })
      .map(([tabId]) => tabId)

    await Promise.all(
      connectedTabIds.map(async (tabId) => {
        try {
          await sendCommandWithTimeout({ tabId }, 'Target.setAutoAttach', params, 10000)
        } catch (error) {
          logger.debug('Failed to set auto-attach for tab:', tabId, error)
        }
      }),
    )

    return {}
  }

  // TODO disable network things?
  // if (msg.params.method === 'Network.enable' && msg.params.source !== 'playwriter') {
  //   logger.debug('Skipping Network.enable from non-playwriter CDP client:', msg.params.sessionId)
  //   return {}
  // }

  switch (msg.params.method) {
    case 'Runtime.enable': {
      if (!debuggee) {
        throw new Error(`No debuggee found for Runtime.enable (sessionId: ${msg.params.sessionId})`)
      }
      // Keep Runtime.enable bound to the incoming child sessionId for OOPIF iframes.
      // If we send Runtime.enable on the tab root session, child iframe targets never
      // emit Runtime.executionContextCreated and frame locators can hang.
      const runtimeSession: chrome.debugger.DebuggerSession = {
        ...debuggee,
        sessionId: msg.params.sessionId !== targetTab?.sessionId ? msg.params.sessionId : undefined,
      }
      // When multiple Playwright clients connect to the same tab, each calls Runtime.enable.
      // If Runtime is already enabled, the enable call succeeds but Chrome doesn't re-send
      // Runtime.executionContextCreated events - those were already sent to the first client.
      // By disabling first, we force Chrome to re-send all execution context events when we
      // re-enable, ensuring the new client receives them. The relay server waits for the
      // executionContextCreated events before returning. See cdp-timing.md for details.
      try {
        await sendCommandWithTimeout(runtimeSession, 'Runtime.disable', undefined, 10000)
        await sleep(50)
      } catch (e) {
        logger.debug('Error disabling Runtime (ignoring):', e)
      }
      const result = await sendCommandWithTimeout(runtimeSession, 'Runtime.enable', msg.params.params, 10000)
      if (!runtimeSession.sessionId) {
        recordSetupCommand({ tabId: debuggee.tabId, method: 'Runtime.enable', params: msg.params.params })
      }
      return result
    }

    case 'Target.createTarget': {
      const url = msg.params.params?.url || 'about:blank'
      // The session's tab group title + owning session key travel on the
      // forwarded command (relay fills them from the client connection).
      const groupTitle = normalizeTabGroupTitle(msg.params.tabGroup) || undefined
      const groupKey = resolveTabGroupKey({ key: msg.params.tabGroupKey, remote: Boolean(remoteRuntime) })
      const groupColor = normalizeTabGroupColor(msg.params.tabGroupColor) || undefined
      logger.debug('Creating new tab with URL:', url, 'group:', groupTitle || DEFAULT_TAB_GROUP_TITLE)
      const { targetInfo } = await createAttachedTab({ url, groupTitle, groupKey, groupColor, remoteRuntime })
      return { targetId: targetInfo.targetId } satisfies Protocol.Target.CreateTargetResponse
    }

    case 'Target.closeTarget': {
      if (!targetTabId) {
        logger.log(`Target not found: ${msg.params.params?.targetId}`)
        return { success: false } satisfies Protocol.Target.CloseTargetResponse
      }
      await chrome.tabs.remove(targetTabId)
      return { success: true } satisfies Protocol.Target.CloseTargetResponse
    }
  }

  if (!debuggee || !targetTab) {
    // Target.detachFromTarget is best-effort — no-op if the session is already gone (#40).
    if (msg.params.method === 'Target.detachFromTarget') {
      return {}
    }

    throw new Error(
      `No tab found for method ${msg.params.method} sessionId: ${msg.params.sessionId} params: ${JSON.stringify(msg.params.params || null)}`,
    )
  }

  const debuggerSession: chrome.debugger.DebuggerSession = {
    ...debuggee,
    sessionId: msg.params.sessionId !== targetTab.sessionId ? msg.params.sessionId : undefined,
  }

  const method = msg.params.method
  const isRootSession = !debuggerSession.sessionId
  const params = isRootSession
    ? resolveSetupParams({ tabId: debuggee.tabId, method, params: msg.params.params })
    : msg.params.params
  const timeout = FAST_CDP_COMMAND_TIMEOUT_MS.get(method)
  const result = timeout
    ? await sendCommandWithTimeout(debuggerSession, method, params, timeout)
    : await chrome.debugger.sendCommand(debuggerSession, method, params)
  if (!isRootSession) {
    return result
  }
  if (method === 'Page.addScriptToEvaluateOnNewDocument') {
    return recordInitScript({
      tabId: debuggee.tabId,
      params: msg.params.params,
      result: result as Protocol.Page.AddScriptToEvaluateOnNewDocumentResponse,
    })
  }
  recordSetupCommand({ tabId: debuggee.tabId, method, params: msg.params.params })
  return result
}

// CDP events dropped before sending over WebSocket to the relay.
// Only events no Playwright API depends on. The relay also filters these server-side
// for backwards compatibility with old extensions.
// NOTE: *ExtraInfo events feed Playwright's ResponseExtraInfoTracker (request/response.allHeaders()).
// webSocketFrame* events feed page.on('websocket'). Both must be forwarded.
// See: https://github.com/remorses/playwriter/issues/96
const DROPPED_CDP_EVENTS = new Set(['Network.dataReceived', 'Network.resourceChangedPriority'])

export function onDebuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params: any): void {
  if (DROPPED_CDP_EVENTS.has(method)) {
    return
  }

  const tab = source.tabId ? store.getState().tabs.get(source.tabId) : undefined
  if (!tab || (!source.sessionId && !tab.sessionId)) return

  if (method === 'Page.screencastFrame' && typeof params?.sessionId === 'number') {
    // Central ACK ownership lets slow tunnel viewers drop frames without stalling Chrome.
    void chrome.debugger.sendCommand(source, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  }

  // No debug log per event: each log is a second WebSocket message, which doubled the traffic and
  // starved screenshot and Target.createTarget on busy pages. The relay already records every
  // event and command in cdp.jsonl.

  if (!source.sessionId && source.tabId) {
    trackFrameEvent({ tabId: source.tabId, method, params })
  }

  if (method === 'Target.attachedToTarget' && params?.sessionId) {
    const targetUrl = params.targetInfo?.url as string | undefined
    // Filter out restricted child targets (other extensions' chrome-extension:// iframes,
    // chrome:// pages, devtools://, etc). Without this, Chrome's debugger API throws
    // "Cannot access a chrome-extension:// URL of a different extension" when the relay
    // tries to send commands (e.g. Runtime.runIfWaitingForDebugger) to these targets,
    // crashing the entire debugger session. See: https://github.com/remorses/playwriter/issues/18
    if (isRestrictedUrl(targetUrl)) {
      logger.debug(
        'Ignoring restricted child target:',
        targetUrl,
        'sessionId:',
        params.sessionId,
        'for tab:',
        source.tabId,
      )
      // Detach from the restricted child target to clean up. This command is sent on
      // the parent tab's debugger session (not the child), so it won't trigger the
      // restricted URL error.
      if (source.tabId) {
        chrome.debugger
          .sendCommand({ tabId: source.tabId }, 'Target.detachFromTarget', { sessionId: params.sessionId })
          .catch((e) => {
            logger.debug('Failed to detach restricted child target (expected):', e)
          })
      }
      return
    }

    logger.debug('Child target attached:', params.sessionId, 'for tab:', source.tabId)
    const targetId = params.targetInfo?.targetId as string | undefined
    childSessions.set(params.sessionId, { tabId: source.tabId!, targetId })
  }

  // Broadcast while store and childSessions still contain the target so
  // remote event filtering can resolve the owning tab and its groupKey.
  deps.sendMessage({
    method: 'forwardCDPEvent',
    params: {
      sessionId: source.sessionId || tab.sessionId,
      method,
      params,
    },
  })

  if (method === 'Target.detachedFromTarget' && params?.sessionId) {
    const mainTab = getTabBySessionId(params.sessionId)
    if (mainTab) {
      logger.debug('Main tab detached via CDP event:', mainTab.tabId, 'sessionId:', params.sessionId)
      clearUserApprovedExtensionPageTab(mainTab.tabId)
      emitChildDetachesForTab(mainTab.tabId)
      store.setState((state) => {
        const newTabs = new Map(state.tabs)
        newTabs.delete(mainTab.tabId)
        return { tabs: newTabs }
      })
    } else {
      logger.debug('Child target detached:', params.sessionId)
      childSessions.delete(params.sessionId)
    }
  }
}

export function onDebuggerDetach(
  source: chrome.debugger.Debuggee,
  reason: `${chrome.debugger.DetachReason}`,
): void {
  const tabId = source.tabId
  if (!tabId) {
    logger.debug('Ignoring debugger detach event without a tab id')
    return
  }
  if (!store.getState().tabs.has(tabId)) {
    logger.debug('Ignoring debugger detach event for untracked tab:', tabId)
    return
  }

  logger.warn(`DISCONNECT: onDebuggerDetach tabId=${tabId} reason=${reason}`)

  const detachTabFromPlaywright = (detachedTabId: number, tab: TabInfo) => {
    if (tab.sessionId && tab.targetId) {
      deps.sendMessage({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.detachedFromTarget',
          params: { sessionId: tab.sessionId, targetId: tab.targetId },
        },
      })
    }
    emitChildDetachesForTab(detachedTabId)
  }

  if (reason === chrome.debugger.DetachReason.CANCELED_BY_USER) {
    // Chrome's debugger info bar cancellation detaches every debugger session
    // in this extension process. Clear every tracked tab so Playwright does not
    // keep sending commands to tabs Chrome already detached from.
    debuggerCancellation.abort(
      new Error(
        'Chrome canceled debugging. To resume, open a tab in the selected Chrome profile and click the Better Playwriter extension icon.',
      ),
    )
    debuggerCancellation = new AbortController()
    for (const detachedTabId of store.getState().tabs.keys()) {
      pausedAutoAttachTabs.add(detachedTabId)
      clearAutomaticTab(detachedTabId)
    }
    for (const autoTabId of Array.from(automaticTabs.keys())) {
      pausedAutoAttachTabs.add(autoTabId)
      clearAutomaticTab(autoTabId)
    }
    deps.stopRemoteControl({ resumeAutoAttach: false })
    for (const [detachedTabId, tab] of store.getState().tabs.entries()) {
      clearUserApprovedExtensionPageTab(detachedTabId)
      pausedAutoAttachTabs.add(detachedTabId)
      clearAutomaticTab(detachedTabId)
      cleanupDetachedTabUi(detachedTabId)
      detachTabFromPlaywright(detachedTabId, tab)
    }
    userApprovedExtensionPageTabs.clear()

    saveAutoAttachPauses()
    store.setState((state) => {
      if (deps.isLocalRelayOpen()) {
        return { tabs: new Map(), connectionState: 'connected', errorText: undefined }
      }
      if (state.connectionState === 'extension-replaced') {
        return { tabs: new Map() }
      }
      return { tabs: new Map(), connectionState: 'idle', errorText: undefined }
    })
    return
  }

  const tab = store.getState().tabs.get(tabId)
  if (
    pendingDebuggerDetaches.has(tabId) ||
    (deps.isPreserveTabsOnDetach() && deps.getRemoteTunnel() === null && tab?.state === 'connecting')
  ) {
    logger.debug('Ignoring debugger detach during relay reconnect:', tabId, reason)
    return
  }

  const dropTab = () => {
    clearUserApprovedExtensionPageTab(tabId)
    const currentTab = store.getState().tabs.get(tabId)
    if (currentTab) {
      detachTabFromPlaywright(tabId, currentTab)
    }
    store.setState((state) => {
      const newTabs = new Map(state.tabs)
      newTabs.delete(tabId)
      return { tabs: newTabs }
    })
    deps.forgetRemoteTab(tabId)
  }

  if (reason === chrome.debugger.DetachReason.TARGET_CLOSED && tab?.state === 'connected') {
    if (tabReattaches.has(tabId)) {
      logger.debug('Reattach already in progress for tab:', tabId)
      return
    }
    const reattach = reattachTab({ tabId, tab })
      .then((reattached) => {
        if (!reattached) {
          dropTab()
        }
        return reattached
      })
      .finally(() => {
        tabReattaches.delete(tabId)
      })
    tabReattaches.set(tabId, reattach)
    return
  }

  dropTab()
}

export async function reattachTab({ tabId, tab }: { tabId: number; tab: TabInfo }): Promise<boolean> {
  const signal = debuggerCancellation.signal
  const { sessionId, targetId } = tab
  if (!sessionId || !targetId) {
    return false
  }
  if (!canReattach(tabId)) {
    logger.warn(`Not reattaching tab ${tabId}: too many reattaches in a short time`)
    return false
  }

  // Remote objects (like Playwright's cached utility script) died with the old session.
  // Clearing contexts makes new evaluates wait for the contexts replayed by Runtime.enable.
  // Runs before the first await so it reaches Playwright before any later command.
  deps.sendMessage({
    method: 'forwardCDPEvent',
    params: { sessionId, method: 'Runtime.executionContextsCleared', params: {} },
  })
  // Chrome dropped the OOPIF child sessions too. The replayed Target.setAutoAttach reports them again.
  emitChildDetachesForTab(tabId)

  logger.warn(`Reattaching debugger to tab ${tabId} after unexpected detach`)
  try {
    await chrome.tabs.get(tabId)
    await removeRestrictedIframes(tabId)
    signal.throwIfAborted()
    if (!store.getState().tabs.has(tabId)) {
      throw new Error('Tab detached during attach')
    }
    const { targetInfo } = await attachTab(tabId, { skipAttachedEvent: true, sessionId, signal })
    if (targetInfo.targetId !== targetId) {
      throw new Error(`targetId changed after reattach: ${targetId} -> ${targetInfo.targetId}`)
    }

    const { frameTree } = (await sendCommandWithTimeout(
      { tabId },
      'Page.getFrameTree',
      undefined,
      10000,
    )) as Protocol.Page.GetFrameTreeResponse
    takeRemovedFrameIds({ tabId, frameTree }).forEach((frameId) => {
      deps.sendMessage({
        method: 'forwardCDPEvent',
        params: { sessionId, method: 'Page.frameDetached', params: { frameId, reason: 'remove' } },
      })
    })

    const failures = await replaySetup({
      tabId,
      send: (method, params) => {
        return sendCommandWithTimeout({ tabId }, method, params, 10000)
      },
    })
    failures.forEach(({ method, error }) => {
      logger.warn('Failed to replay CDP command after reattach:', method, 'tab:', tabId, error)
    })
    logger.warn(`Reattached debugger to tab ${tabId}`)
    return true
  } catch (error) {
    logger.warn('Failed to reattach debugger to tab:', tabId, error)
    await detachDebuggerForReconnect(tabId)
    return false
  }
}

// Remove chrome-extension:// iframes from the page DOM before attaching the debugger.
// Chrome's chrome.debugger.attach API refuses to attach to tabs that contain frames from
// other extensions ("Cannot access a chrome-extension:// URL of different extension").
// Extensions like LastPass, SurfingKeys, etc. inject chrome-extension:// iframes into every
// page, breaking debugger attachment. This function temporarily removes them so the debugger
// can attach. The iframes stay removed while the debugger is active — they're typically
// re-injected by the owning extension on next page load. Iframes injected after attach make
// Chrome detach the debugger instead, see reattachTab.
// Chromium marked this Won't Fix (Intended Behavior): https://issues.chromium.org/issues/498987209
// See: https://github.com/remorses/playwriter/issues/18
async function removeRestrictedIframes(tabId: number): Promise<number> {
  try {
    const results = await chrome.scripting.executeScript({
      // allFrames: true ensures we also scan same-origin subframes, not just the top document.
      target: { tabId, allFrames: true },
      // Runs before every attach: never wait for a loading page to reach document_idle
      injectImmediately: true,
      func: (ownExtIds: string[]) => {
        // Returns the extension ids of removed iframes. Extensions like 1Password put their
        // iframes in closed shadow roots, only reachable via chrome.dom from an isolated world.
        const removeFrom = (root: Document | ShadowRoot): string[] => {
          const removed = Array.from(root.querySelectorAll('iframe')).flatMap((iframe) => {
            const src = iframe.src || iframe.getAttribute('src') || ''
            if (!src.startsWith('chrome-extension://')) {
              return []
            }
            const extId = src.replace('chrome-extension://', '').split('/')[0]
            if (ownExtIds.includes(extId)) {
              return []
            }
            iframe.remove()
            return [extId]
          })
          const nested = Array.from(root.querySelectorAll('*')).flatMap((el) => {
            const shadow = el instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(el) : null
            return shadow ? removeFrom(shadow) : []
          })
          return [...removed, ...nested]
        }
        return removeFrom(document)
      },
      args: [OUR_EXTENSION_IDS],
    })
    const removedExtIds = results.flatMap((r) => r.result ?? [])
    if (removedExtIds.length > 0) {
      logger.warn(
        `Removed ${removedExtIds.length} chrome-extension:// iframe(s) from tab ${tabId}, injected by:`,
        [...new Set(removedExtIds)].join(', '),
      )
    }
    return removedExtIds.length
  } catch (e) {
    // Scripting may fail on restricted pages (chrome://, about:, etc.) — that's fine,
    // those pages won't have extension iframes anyway.
    logger.debug('Could not remove restricted iframes (expected on some pages):', (e as Error).message)
    return 0
  }
}

// getBlockedNavigationError stops clients from adding our extension pages to history, but a tab
// can already hold one (the welcome tab the user kept browsing in). history.back() would then
// load it with client init scripts and extension privileges, so clear such entries before any
// client sees the tab. Throws if the tab is on an extension page right now, unless the user
// attached it with an icon click (userApprovedExtensionPageTabs).
async function removeExtensionPagesFromHistory(debuggee: chrome.debugger.Debuggee): Promise<void> {
  if (debuggee.tabId !== undefined && userApprovedExtensionPageTabs.has(debuggee.tabId)) {
    return
  }
  const { currentIndex, entries } = (await sendCommandWithTimeout(
    debuggee,
    'Page.getNavigationHistory',
    undefined,
    10000,
  )) as Protocol.Page.GetNavigationHistoryResponse
  const isExtensionPage = (entry: Protocol.Page.NavigationEntry) => {
    return entry.url.startsWith('chrome-extension://')
  }
  const current = entries[currentIndex]
  if (current && isExtensionPage(current)) {
    throw new Error('Cannot attach to an extension page')
  }
  if (entries.some(isExtensionPage)) {
    logger.warn('Clearing tab history that contains an extension page:', debuggee.tabId)
    await sendCommandWithTimeout(debuggee, 'Page.resetNavigationHistory', undefined, 10000)
  }
}

export function attachTab(tabId: number, options: AttachTabOptions = {}): Promise<AttachTabResult> {
  const inFlight = inFlightTabAttaches.get(tabId)
  if (inFlight) {
    return inFlight
  }
  const attach = attachTabDebugger(tabId, options).finally(() => {
    inFlightTabAttaches.delete(tabId)
  })
  inFlightTabAttaches.set(tabId, attach)
  return attach
}

async function attachTabDebugger(
  tabId: number,
  { skipAttachedEvent = false, sessionId: reusedSessionId, signal = debuggerCancellation.signal }: AttachTabOptions = {},
): Promise<AttachTabResult> {
  const automatic = automaticTabs.get(tabId)
  if (automatic) signal = AbortSignal.any([signal, automatic.abort.signal])
  const debuggee = { tabId }
  let debuggerAttached = false

  try {
    logger.debug('Attaching debugger to tab:', tabId)
    await startupResetPromise
    signal.throwIfAborted()
    await pendingDebuggerDetaches.get(tabId)
    signal.throwIfAborted()
    if (!store.getState().tabs.has(tabId)) {
      throw new Error('Tab detached during attach')
    }

    // chrome.debugger.attach fails if the tab contains chrome-extension:// iframes from other
    // extensions, and an iframe still loading during attach fails the next commands when it
    // commits. So remove them before every attempt. Aggressive extensions can re-inject between
    // cleanup and attach, so we allow up to 3 attempts.
    const maxAttachAttempts = 3
    for (let attempt = 1; attempt <= maxAttachAttempts; attempt++) {
      signal.throwIfAborted()
      await removeRestrictedIframes(tabId)
      signal.throwIfAborted()
      try {
        await chrome.debugger.attach(debuggee, '1.3')
        break
      } catch (attachError: any) {
        const msg = attachError?.message ?? ''
        const isRestrictedIframeError = msg.includes('chrome-extension://') || msg.includes('different extension')
        const isPendingDetachError =
          msg.includes('Another debugger is already attached') && pendingDebuggerDetaches.has(tabId)
        if (isPendingDetachError && attempt < maxAttachAttempts) {
          logger.debug(
            `Debugger attach blocked by pending detach (attempt ${attempt}/${maxAttachAttempts}), waiting:`,
            tabId,
          )
          await pendingDebuggerDetaches.get(tabId)
          signal.throwIfAborted()
          continue
        }
        if (!isRestrictedIframeError || attempt === maxAttachAttempts) {
          throw attachError
        }
        logger.debug(
          `Debugger attach blocked by chrome-extension:// iframe (attempt ${attempt}/${maxAttachAttempts}), retrying:`,
          tabId,
        )
        await sleep(50)
      }
    }

    debuggerAttached = true
    signal.throwIfAborted()
    logger.debug('Debugger attached successfully to tab:', tabId)

    // Run independent post-attach CDP setup commands in parallel; keep history cleanup after Page.enable.
    const [, result] = await Promise.all([
      sendCommandWithTimeout(debuggee, 'Page.enable', undefined, 10000).then(() =>
        removeExtensionPagesFromHistory(debuggee),
      ),
      sendCommandWithTimeout(debuggee, 'Target.getTargetInfo', undefined, 10000) as Promise<Protocol.Target.GetTargetInfoResponse>,
    ])
    signal.throwIfAborted()

    const targetInfo = result.targetInfo
    if (deps.getRemoteTunnel() && tabAssignments.has(targetInfo.targetId)) {
      throw new Error('Release this tab from its local session before sharing it.')
    }
    if (automatic && !matchesAutoAttachMask(targetInfo.url, automatic.masks)) {
      throw new Error('Tab navigated outside its auto-connect masks')
    }

    // Log error if URL is empty - this causes Playwright to create broken pages
    if (!targetInfo.url || targetInfo.url === '' || targetInfo.url === ':') {
      logger.error(
        'WARNING: Target.attachedToTarget will be sent with empty URL! tabId:',
        tabId,
        'targetInfo:',
        JSON.stringify(targetInfo),
      )
    }

    if (!store.getState().tabs.has(tabId)) {
      throw new Error('Tab detached during attach')
    }

    const previousTab = store.getState().tabs.get(tabId)
    const reusedTab = reusedSessionId && previousTab?.sessionId === reusedSessionId ? previousTab : undefined
    const attachOrder = reusedTab ? reusedTab.attachOrder : nextSessionId
    const sessionId = reusedTab?.sessionId ?? `pw-tab-${tabSessionScope}-${nextSessionId++}`
    if (!reusedTab) {
      startTabSession(tabId)
    }

    store.setState((state) => {
      const newTabs = new Map(state.tabs)
      newTabs.set(tabId, {
        sessionId,
        targetId: targetInfo.targetId,
        state: 'connected',
        attachOrder,
        // Preserve the tab group assigned by setTabConnecting/createTarget
        groupTitle: state.tabs.get(tabId)?.groupTitle,
        groupKey: state.tabs.get(tabId)?.groupKey,
        groupColor: state.tabs.get(tabId)?.groupColor,
        skipGroup: state.tabs.get(tabId)?.skipGroup,
      })
      if (state.connectionState !== 'extension-replaced' && deps.isLocalRelayOpen()) {
        return { tabs: newTabs, connectionState: 'connected', errorText: undefined }
      }
      return { tabs: newTabs }
    })

    if (!skipAttachedEvent) {
      deps.sendMessage({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId,
            targetInfo: { ...targetInfo, attached: true },
            waitingForDebugger: false,
          },
          ownerKey: store.getState().tabs.get(tabId)?.groupKey,
        },
      })
    }

    const connectedTab = store.getState().tabs.get(tabId)
    if (
      autoAttachParams &&
      !signal.aborted &&
      connectedTab?.state === 'connected' &&
      connectedTab.sessionId === sessionId
    ) {
      await sendCommandWithTimeout(debuggee, 'Target.setAutoAttach', autoAttachParams, 10000).catch((error) => {
        logger.debug('Failed to apply auto-attach for tab:', tabId, error)
      })
    }

    logger.debug(
      'Tab attached successfully:',
      tabId,
      'sessionId:',
      sessionId,
      'targetId:',
      targetInfo.targetId,
      'url:',
      targetInfo.url,
      'skipAttachedEvent:',
      skipAttachedEvent,
    )

    rememberManuallyAttachedTab(tabId, targetInfo.url)
    injectToolbar(tabId)

    return { targetInfo, sessionId }
  } catch (error) {
    // Clean up debugger if we attached but failed later
    if (debuggerAttached) {
      logger.debug('Cleaning up debugger after partial attach failure:', tabId)
      await detachDebuggerForReconnect(tabId)
    }
    signal.throwIfAborted()
    throw error
  }
}

function cleanupDetachedTabUi(tabId: number): void {
  // Destroy the in-page toolbar (best-effort: tab may already be closing or navigating)
  try {
    void chrome.scripting
      ?.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          window.__playwriterToolbarDestroy?.()
        },
      })
      ?.catch(() => {})
  } catch {}

  // The ghost cursor runs in the relay client's isolated world; its element is plain DOM, so remove it here
  try {
    void chrome.scripting
      ?.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          document.getElementById('__playwriter_ghost_cursor__')?.remove()
        },
      })
      ?.catch(() => {})
  } catch {}
}

export function detachTab(tabId: number, shouldDetachDebugger: boolean): void {
  clearUserApprovedExtensionPageTab(tabId)
  clearAutomaticTab(tabId)
  const tab = store.getState().tabs.get(tabId)
  if (!tab) {
    logger.debug('detachTab: tab not found in map:', tabId)
    return
  }

  cleanupDetachedTabUi(tabId)

  logger.warn(`DISCONNECT: detachTab tabId=${tabId} shouldDetach=${shouldDetachDebugger} stack=${getCallStack()}`)

  // Only send detach event if tab was fully attached (has sessionId/targetId)
  // Tabs in 'connecting' state may not have these yet
  if (tab.sessionId && tab.targetId) {
    deps.sendMessage({
      method: 'forwardCDPEvent',
      params: {
        method: 'Target.detachedFromTarget',
        params: { sessionId: tab.sessionId, targetId: tab.targetId },
      },
    })
  }

  // Emit child detaches before removing tabId from state.tabs so remote
  // event filtering can still resolve the parent tab via child.tabId.
  emitChildDetachesForTab(tabId)

  store.setState((state) => {
    const newTabs = new Map(state.tabs)
    newTabs.delete(tabId)
    return { tabs: newTabs }
  })

  deps.trackPendingGroupRemoval(tabId)

  if (shouldDetachDebugger) {
    void detachDebuggerForReconnect(tabId)
  }
}

export async function connectTab(
  tabId: number,
  options?: {
    groupTitle?: string
    groupKey?: string
    groupColor?: chrome.tabGroups.ColorEnum
    skipGroup?: boolean
    signal?: AbortSignal
  },
): Promise<void> {
  const signal = options?.signal
    ? AbortSignal.any([debuggerCancellation.signal, options.signal])
    : debuggerCancellation.signal
  try {
    logger.debug(`Starting connection to tab ${tabId}`)

    setTabConnecting(tabId, options)

    if (deps.getRemoteTunnel() === null) {
      await deps.ensureLocalRelayConnection()
    } else {
      // With an active remote-control tunnel, tabs must attach even when no
      // local playwriter relay is running (remote-only setups). Local relay
      // connection stays best-effort in the background.
      void deps.ensureLocalRelayConnection().catch(() => {})
    }
    // The relay handshake inside ensureConnection re-attaches 'connecting' tabs,
    // including this one. Attaching again would fail on the live debugger.
    if (store.getState().tabs.get(tabId)?.state === 'connected') {
      logger.debug(`Tab ${tabId} was attached by the relay handshake`)
      return
    }
    signal.throwIfAborted()
    await attachTab(tabId, { signal })

    logger.debug(`Successfully connected to tab ${tabId}`)
  } catch (error: any) {
    logger.debug(`Failed to connect to tab ${tabId}:`, error)

    // Distinguish between WS connection errors and tab-specific errors
    // WS errors: keep in 'connecting' state, maintainLoop will retry when WS is available
    // Tab errors: show 'error' state (e.g., restricted page, debugger attach failed)
    // Extension in use: set global 'extension-replaced' state to enter polling mode
    const isExtensionInUse =
      error.message === 'Extension Already In Use' ||
      error.message === 'Another Better Playwriter extension is already connected'

    const isWsError =
      error.message === 'Server not available' ||
      error.message === 'Connection timeout' ||
      error.message.startsWith('WebSocket')

    if (isExtensionInUse) {
      logger.debug(`Another extension is in use, entering polling mode`)
      store.setState((state) => {
        const newTabs = new Map(state.tabs)
        newTabs.delete(tabId)
        return {
          tabs: newTabs,
          connectionState: 'extension-replaced',
          errorText: 'Another Better Playwriter extension is actively in use',
        }
      })
    } else if (isWsError) {
      logger.debug(`WS connection failed, keeping tab ${tabId} in connecting state for retry`)
      // Tab stays in 'connecting' state - maintainLoop will retry when WS becomes available
    } else {
      // If the tab was closed mid-attach, don't write an error entry —
      // onTabRemoved already deleted it and we'd leak a dead tabId.
      let tabStillExists = true
      try {
        await chrome.tabs.get(tabId)
      } catch {
        tabStillExists = false
      }
      if (!tabStillExists) {
        logger.debug(`Tab ${tabId} was closed during connect, dropping error state`)
        store.setState((state) => {
          const newTabs = new Map(state.tabs)
          newTabs.delete(tabId)
          return { tabs: newTabs }
        })
        return
      }
      if (!store.getState().tabs.has(tabId)) {
        logger.debug(`Tab ${tabId} was detached during connect, dropping error state`)
        return
      }
      store.setState((state) => {
        const newTabs = new Map(state.tabs)
        const prior = state.tabs.get(tabId)
        // Keep the tab group so a later successful connect lands in the right group
        newTabs.set(tabId, {
          state: 'error',
          errorText: `Error: ${error.message}`,
          groupTitle: prior?.groupTitle,
          groupKey: prior?.groupKey,
          groupColor: prior?.groupColor,
          skipGroup: prior?.skipGroup,
        })
        return { tabs: newTabs }
      })
    }
  }
}

export function setTabConnecting(
  tabId: number,
  options?: { groupTitle?: string; groupKey?: string; groupColor?: chrome.tabGroups.ColorEnum; skipGroup?: boolean },
): void {
  store.setState((state) => {
    const newTabs = new Map(state.tabs)
    const existing = newTabs.get(tabId)
    newTabs.set(tabId, {
      ...existing,
      state: 'connecting',
      groupTitle: options?.groupTitle || existing?.groupTitle,
      groupKey: options?.groupKey || existing?.groupKey,
      groupColor: options?.groupColor || existing?.groupColor,
      skipGroup: options?.groupTitle ? false : (options?.skipGroup ?? existing?.skipGroup),
    })
    return { tabs: newTabs }
  })
}

export async function disconnectTab(tabId: number): Promise<void> {
  logger.debug(`Disconnecting tab ${tabId}`)

  // Disconnecting the anchor tab also revokes the remote-control link.
  deps.forgetRemoteTab(tabId)

  const { tabs } = store.getState()
  if (!tabs.has(tabId)) {
    logger.debug('Tab not in tabs map, ignoring disconnect')
    return
  }

  detachTab(tabId, true)
  // WS connection is maintained even with no tabs - maintainConnection handles it
}

// Tell a freshly connected relay about every attached tab: relays only learn
// targets from Target.attachedToTarget events. `firstTabId` goes first so it
// becomes context.pages()[0] and the tab the playwriter.dev viewer shows.
export async function announceConnectedTabs({
  send,
  firstTabId,
  filterTab,
}: {
  send(message: any): void
  firstTabId?: number
  filterTab?: (tabId: number, tab: TabInfo) => boolean
}): Promise<void> {
  const tabs = Array.from(store.getState().tabs.entries()).sort(([a], [b]) => {
    return Number(b === firstTabId) - Number(a === firstTabId)
  })
  for (const [tabId, tab] of tabs) {
    if (tab.state !== 'connected' || !tab.sessionId) {
      continue
    }
    if (filterTab && !filterTab(tabId, tab)) {
      continue
    }
    try {
      const result = (await sendCommandWithTimeout(
        { tabId },
        'Target.getTargetInfo',
        undefined,
        3000,
      )) as Protocol.Target.GetTargetInfoResponse
      send({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: tab.sessionId,
            targetInfo: { ...result.targetInfo, attached: true },
            waitingForDebugger: false,
          },
          ownerKey: tab.groupKey,
        },
      })
    } catch (error) {
      logger.debug('Failed to announce tab target:', tabId, error)
    }
  }
}

export function resetDebugger(): Promise<void> {
  const reset = (async () => {
    let targets = await withTimeout(
      chrome.debugger.getTargets().catch(() => []),
      3000,
      [],
    )
    targets = targets.filter((x) => x.tabId && x.attached)
    logger.log(`found ${targets.length} existing debugger targets. detaching them before background script starts`)
    // Bound and isolate each detach: Chrome 153 can leave a detach stuck in
    // DETACH_STALLED_IN_STOPPING, and a single stalled target must not block the
    // whole startup chain (remote-tab restore + tab-group sync). See issue #40.
    await Promise.all(
      targets.map(async (target) => {
        const tabId = target.tabId!
        const existing = pendingDebuggerDetaches.get(tabId)
        if (existing) {
          await withTimeout(existing, 3000, undefined)
          return
        }
        const detach = withTimeout(
          chrome.debugger.detach({ tabId }).catch((error) => {
            logger.debug('resetDebugger detach failed/stalled for tab:', tabId, (error as Error).message)
          }),
          3000,
          undefined,
        ).finally(() => {
          if (pendingDebuggerDetaches.get(tabId) === detach) {
            pendingDebuggerDetaches.delete(tabId)
          }
        })
        pendingDebuggerDetaches.set(tabId, detach)
        await detach
      }),
    )
  })()
  startupResetPromise = reset.catch(() => {})
  return reset
}
