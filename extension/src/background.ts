// Bundled automation builds should not burn a tab on the welcome page, especially
// in headless/VPS flows where the extension is installed only to attach to the relay.
declare const __PLAYWRITER_OPEN_WELCOME_PAGE__: boolean

import type { ExtensionState } from './types'
import { readAutoAttachSettings } from 'better-playwriter/src/auto-attach-rules'
import { buildRemoteControlPrompt } from 'better-playwriter/src/remote-control'
import { tabSessionIds, endTabSession } from './session-reattach'
import { clearExecutionBadge, pruneExecutionBadges, updateAllIcons, updateIconsForStoreChange, updateTabIcon } from './icons'
import { copyTextInOffscreenDocument, writeClipboardInOffscreenDocument } from './offscreen-client'
import {
  autoAttachPausesReady,
  automaticTabs,
  clearAutomaticTab,
  configureAutoAttach,
  connectManualTab,
  loadAutoAttachSettings,
  pauseAutomaticTab,
  pausedAutoAttachTabs,
  refreshAutomaticTabs,
  saveAutoAttachPauses,
  shouldCheckAutoAttachForUrl,
  syncAutomaticTab,
  updateAutoAttachSettings,
} from './auto-attach'
import {
  configureContextMenus,
  copyRemoteText,
  pinMarkedElement,
  runMenuAction,
  runMenuItemForActiveTab,
  toastTab,
  updateContextMenuVisibility,
  updateSharingMenus,
} from './context-menus'
import {
  configureToolbarBridge,
  getToolbarSenderTabId,
  injectToolbar,
  playToolbarSound,
  startSkillRecording,
  stopSkillRecording,
} from './toolbar-bridge'
import {
  RELAY_HOST,
  RELAY_PORT,
  adoptLateInstallId,
  isOwnExtensionPage,
  isRestrictedUrl,
  logger,
  setLogSink,
  setReconnectHandler,
  store,
  withTimeout,
} from './runtime-state'
import {
  configureTabGroups,
  enqueueTabGroupOp,
  getManagedTabGroupTitles,
  getTabGroupQueue,
  handlePopupWindowCreated,
  handleTabGroupUpdated,
  haveTabsChanged,
  popupSourceTabMap,
  queueTabGroupSync,
  syncTabGroup,
  trackNavigationTarget,
  trackPendingGroupRemoval,
} from './tab-groups'
import {
  attachForCurrentRemote,
  attachForRemote,
  broadcastEventToRemoteRelays,
  configureRemoteControlManager,
  forgetRemoteTab,
  getRemoteControlState,
  getRemoteTunnel,
  getRemoteTunnelInfo,
  isRemoteActive,
  isRemoteOwnedTab,
  restoreRemoteTunnelAfterRestart,
  startRemoteControl,
  startRemoteControlForActiveTab,
  stopRemoteControl,
} from './remote-control-manager'
import {
  addUserApprovedExtensionPageTab,
  announceConnectedTabs,
  attachTab,
  canBroadcastEventToRemote,
  canRemoteControlAccessTab,
  clearUserApprovedExtensionPageTab,
  configureDebuggerSession,
  connectTab,
  createAttachedTab,
  detachAllTabDebuggers,
  detachDebuggerForReconnect,
  detachTab,
  disconnectTab,
  getCallStack,
  getDebuggerCancellationSignal,
  getTabBySessionId,
  getTabByTargetId,
  handleCommand,
  inFlightTabAttaches,
  isUserApprovedExtensionPageTab,
  markAllTabsConnecting,
  onDebuggerDetach,
  onDebuggerEvent,
  pendingDebuggerDetaches,
  resetDebugger,
  setTabConnecting,
} from './debugger-session'
import {
  configureRelayConnection,
  connectionManager,
  dispatchRelayMessage,
  sendMessage,
  sendToLocalRelay,
} from './relay-connection'

export { connectionManager, getTabBySessionId, logger, sendMessage, store, withTimeout }

setReconnectHandler((reason) => connectionManager.reconnect(reason))
setLogSink((level, args) => {
  sendMessage({
    method: 'log',
    params: { level, args },
  })
})
configureToolbarBridge({
  isRemoteActive: () => isRemoteActive(),
  toastTab,
})
configureContextMenus({
  isRemoteActive: () => isRemoteActive(),
  getRemoteTunnelInfo: () => getRemoteTunnelInfo(),
  isLocalRelayOpen: () => connectionManager.ws?.readyState === WebSocket.OPEN,
  sendToLocalRelay,
  connectTab,
  stopRemoteControl,
})
configureAutoAttach({
  isRemoteActive: () => isRemoteActive(),
  getTabGroupQueue,
  getManagedTabGroupTitles,
  connectTab,
  disconnectTab,
})
configureTabGroups({
  isRemoteActive: () => isRemoteActive(),
  isRemoteOwnedTab: (tabId) => isRemoteOwnedTab({ tabId }),
  attachForRemote: (tabId, attach) => attachForCurrentRemote(tabId, attach),
  connectTab,
  detachTab,
  disconnectTab,
  getDebuggerCancellationSignal,
  isAutomaticTab: (tabId) => automaticTabs.has(tabId),
  pauseAutomaticTab,
})
configureRemoteControlManager({
  isLocalRelayOpen: () => connectionManager.ws?.readyState === WebSocket.OPEN,
  detachAllTabDebuggers,
  markAllTabsConnecting,
  setTabConnecting,
  attachTab,
  detachTab,
  announceConnectedTabs,
  canRemoteControlAccessTab,
  canBroadcastEventToRemote,
  dispatchRelayMessage,
  refreshAutomaticTabs,
})
let debuggerStartup: Promise<void> = Promise.resolve()

configureDebuggerSession({
  sendMessage,
  ensureLocalRelayConnection: () => connectionManager.ensureConnection(),
  isLocalRelayOpen: () => connectionManager.isConnected(),
  isPreserveTabsOnDetach: () => connectionManager.preserveTabsOnDetach,
  getRemoteTunnel,
  attachForRemote,
  forgetRemoteTab,
  stopRemoteControl,
  trackPendingGroupRemoval,
})
configureRelayConnection({
  getRemoteTunnel,
  broadcastEventToRemoteRelays,
  detachAllTabDebuggers,
  markAllTabsConnecting,
  getTabByTargetId,
  createAttachedTab,
  handleCommand,
  announceConnectedTabs,
  detachDebuggerForReconnect,
  awaitPendingDebuggerDetach: (tabId) => pendingDebuggerDetaches.get(tabId),
  hasInFlightTabAttach: (tabId) => inFlightTabAttaches.has(tabId),
  attachTab,
  awaitStartupReady: () => debuggerStartup,
  getDebuggerCancellationSignal,
  getCallStack,
  checkMemory,
})
updateSharingMenus()

// @ts-ignore
globalThis.toggleExtensionForActiveTab = toggleExtensionForActiveTab
// @ts-ignore
globalThis.disconnectEverything = disconnectEverything
// @ts-ignore
globalThis.getExtensionState = () => store.getState()
// @ts-ignore
globalThis.adoptLateInstallId = adoptLateInstallId
// @ts-ignore
globalThis.startRemoteControlForActiveTab = startRemoteControlForActiveTab
// @ts-ignore
globalThis.stopRemoteControl = stopRemoteControl
// @ts-ignore
globalThis.getRemoteControlState = getRemoteControlState
// @ts-ignore
globalThis.runMenuItemForActiveTab = runMenuItemForActiveTab

declare global {
  var toggleExtensionForActiveTab: () => Promise<{ isConnected: boolean; state: ExtensionState }>
  var getExtensionState: () => ExtensionState
  var disconnectEverything: () => Promise<void>
  var startRemoteControlForActiveTab: () => Promise<{ url: string }>
  var stopRemoteControl: (options?: { resumeAutoAttach?: boolean }) => boolean
  var getRemoteControlState: () => {
    anchorTabId: number
    url: string
    status: string
    remoteTabIds: number[]
  } | null
  var runMenuItemForActiveTab: (menuItemId: string) => Promise<void>
}

self.addEventListener('error', (event) => {
  const error = event.error
  const stack = error?.stack || `${event.message} at ${event.filename}:${event.lineno}:${event.colno}`
  logger.error('Uncaught error:', stack)
})

self.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason
  const stack = reason?.stack || String(reason)
  logger.error('Unhandled promise rejection:', stack)
})

async function toggleExtensionForActiveTab(): Promise<{ isConnected: boolean; state: ExtensionState }> {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' })
  if (tabs.length === 0) {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  }
  const tab = tabs[0]
  if (!tab?.id) throw new Error('No active tab found')

  await onActionClicked(tab)

  await new Promise<void>((resolve) => {
    const check = () => {
      const state = store.getState()
      const tabInfo = state.tabs.get(tab.id!)
      if (tabInfo?.state === 'connecting') {
        setTimeout(check, 100)
        return
      }
      resolve()
    }
    check()
  })

  const state = store.getState()
  const isConnected = state.tabs.has(tab.id) && state.tabs.get(tab.id)?.state === 'connected'
  return { isConnected, state }
}

async function disconnectEverything(): Promise<void> {
  // Queue disconnect operation to serialize with other tab group operations
  await enqueueTabGroupOp(async () => {
    const { tabs } = store.getState()
    for (const tabId of tabs.keys()) {
      await disconnectTab(tabId)
    }
  })
  // WS connection is maintained - maintainConnection handles it
}

async function onTabRemoved(tabId: number): Promise<void> {
  clearExecutionBadge(tabId, false)
  clearUserApprovedExtensionPageTab(tabId)
  popupSourceTabMap.delete(tabId)
  clearAutomaticTab(tabId)
  if (pausedAutoAttachTabs.delete(tabId)) saveAutoAttachPauses()
  forgetRemoteTab(tabId)
  const { tabs } = store.getState()
  if (!tabs.has(tabId)) return
  logger.debug(`Connected tab ${tabId} was closed, disconnecting`)
  await disconnectTab(tabId)
}

async function onTabActivated(activeInfo: chrome.tabs.TabActiveInfo): Promise<void> {
  const win = await chrome.windows.get(activeInfo.windowId).catch(() => undefined)
  if (win && win.type !== 'normal') {
    store.setState({ currentTabId: activeInfo.tabId })
    return
  }
  store.setState({ currentTabId: activeInfo.tabId, preferredWindowId: activeInfo.windowId })
}

const TUTORIAL_PAGE_PATH = 'src/tutorial.html'

// Icon only attaches a tab. Daemon starts on the first playwriter command.
function shouldOpenTutorialPage(): boolean {
  if (import.meta.env.TESTING) return false
  if (!__PLAYWRITER_OPEN_WELCOME_PAGE__) return false
  return store.getState().connectionState === 'idle'
}

async function openTutorialPage(): Promise<void> {
  try {
    const baseUrl = chrome.runtime.getURL(TUTORIAL_PAGE_PATH)
    const tabs = await chrome.tabs.query({})
    const existing = tabs.find((t) => t.url?.startsWith(baseUrl))
    if (existing?.id) {
      await chrome.tabs.update(existing.id, { active: true })
      if (existing.windowId !== undefined) {
        await chrome.windows.update(existing.windowId, { focused: true })
      }
      return
    }
    await chrome.tabs.create({ url: `${TUTORIAL_PAGE_PATH}?port=${RELAY_PORT}` })
  } catch (e) {
    logger.debug('Failed to open tutorial page:', e)
  }
}

async function onActionClicked(tab: chrome.tabs.Tab): Promise<void> {
  if (shouldOpenTutorialPage()) {
    void openTutorialPage()
  }

  if (!tab.id) {
    logger.debug('No tab ID available')
    return
  }

  const win = tab.windowId !== undefined ? await chrome.windows.get(tab.windowId).catch(() => undefined) : undefined
  store.setState({
    currentTabId: tab.id,
    ...(tab.windowId !== undefined && (!win || win.type === 'normal') ? { preferredWindowId: tab.windowId } : {}),
  })

  if (isRestrictedUrl(tab.url) && !isOwnExtensionPage(tab.url)) {
    logger.debug('Cannot attach to restricted URL:', tab.url)
    return
  }

  const { tabs, connectionState } = store.getState()
  const tabInfo = tabs.get(tab.id)

  // A click that disconnects clears it again in detachTab
  if (isOwnExtensionPage(tab.url)) {
    addUserApprovedExtensionPageTab(tab.id)
  }

  // If another Better Playwriter extension took over, clear error state and try to reconnect this tab
  if (connectionState === 'extension-replaced') {
    logger.debug('Clearing extension-replaced state, attempting to reconnect')
    store.setState({ connectionState: 'idle', errorText: undefined })
    await connectManualTab(tab.id, tab)
    return
  }

  if (tabInfo?.state === 'error') {
    logger.debug('Tab has error - disconnecting to clear state')
    pauseAutomaticTab(tab.id)
    await disconnectTab(tab.id)
    return
  }

  if (tabInfo?.state === 'connecting') {
    if (automaticTabs.has(tab.id)) {
      pauseAutomaticTab(tab.id)
      await disconnectTab(tab.id)
      return
    }
    logger.debug('Tab is already connecting, ignoring click')
    return
  }

  if (tabInfo?.state === 'connected') {
    pauseAutomaticTab(tab.id)
    await disconnectTab(tab.id)
  } else {
    await connectManualTab(tab.id, tab)
  }
}

// Registered permanently (not per relay connection): with remote-control tunnels
// active, debugger events must keep flowing even when the local relay is down.
chrome.debugger.onEvent.addListener(onDebuggerEvent)
chrome.debugger.onDetach.addListener(onDebuggerDetach)
if (import.meta.env.TESTING) {
  Object.assign(globalThis, {
    simulateDebuggerCancellation: (tabId: number) =>
      onDebuggerDetach({ tabId }, chrome.debugger.DetachReason.CANCELED_BY_USER),
  })
}

export function createDebuggerStartup({
  reset = resetDebugger,
  restoreRemote = restoreRemoteTunnelAfterRestart,
  syncGroups = () => enqueueTabGroupOp(syncTabGroup),
  timeoutMs = 8000,
}: {
  reset?: () => Promise<void>
  restoreRemote?: () => Promise<void>
  syncGroups?: () => Promise<void>
  timeoutMs?: number
} = {}): Promise<void> {
  // resetDebugger detaches everything, so remote tabs must be restored after it.
  // Keep resetDebugger() awaited before maintainLoop() / awaitStartupReady, while
  // bounding the combined startup wait so a slow or hung remote restore can never
  // exceed the 15s handshakeTimeout or prevent maintainLoop() from starting.
  const startupReset = reset().catch((error) => {
    logger.debug('startup resetDebugger error:', error)
  })
  const startupRestore = startupReset
    .then(() => {
      return restoreRemote()
    })
    .catch((error) => {
      logger.debug('startup restoreRemoteTunnelAfterRestart error:', error)
    })
    .finally(() => {
      // Startup sync: clean leftover managed groups from a previous SW/browser
      // session (Chrome session restore can bring groups back while nothing is
      // connected). Runs after remote tabs restore so restored tabs stay grouped.
      void syncGroups().catch((e) => {
        logger.debug('startup syncTabGroup error:', e)
      })
    })
  const boundedStartup = withTimeout(startupRestore, timeoutMs, undefined)
  return startupReset.then(() => boundedStartup)
}

debuggerStartup = createDebuggerStartup()
void debuggerStartup.then(refreshAutomaticTabs).catch(() => logger.debug('Could not initialize automatic tab connections'))
void debuggerStartup.finally(() => {
  void connectionManager.maintainLoop()
})

// Chrome stops an idle service worker after about 30 seconds. With the relay down there is no socket to
// keep it awake, and a stopped worker cannot notice that the relay came back: the profile stays
// disconnected until someone touches the browser. The alarm starts the worker again, which runs the
// maintain loop above. It does nothing while the worker is already running.
const RECONNECT_ALARM = 'playwriter-reconnect'
if (chrome.alarms) {
  void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 })
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECONNECT_ALARM) {
      logger.debug(
        'Reconnect alarm: worker awake, relay socket',
        connectionManager.ws?.readyState === WebSocket.OPEN ? 'open' : 'closed',
      )
    }
  })
}

chrome.runtime.onInstalled.addListener((details) => {
  if (import.meta.env.TESTING) return
  if (!__PLAYWRITER_OPEN_WELCOME_PAGE__) return
  if (details.reason === 'install') {
    void chrome.tabs.create({ url: 'src/welcome.html' })
  }
})

store.subscribe((state, prevState) => {
  // Runs on every tab switch, so it must stay cheap: no state dump to the relay log
  for (const tabId of prevState.tabs.keys()) {
    if (!state.tabs.has(tabId)) {
      clearUserApprovedExtensionPageTab(tabId)
    }
  }
  pruneExecutionBadges(state.tabs)
  updateIconsForStoreChange({ state, prevState })
  updateContextMenuVisibility()
  tabSessionIds()
    .filter((tabId) => {
      return !state.tabs.has(tabId)
    })
    .forEach(endTabSession)
  if (haveTabsChanged(prevState.tabs, state.tabs)) {
    queueTabGroupSync()
  }
})

logger.debug(`Using relay host: ${RELAY_HOST}, port: ${RELAY_PORT}`)

// Memory monitoring - helps debug service worker termination issues
let lastMemoryUsage = 0
let lastMemoryCheck = Date.now()
const MEMORY_WARNING_THRESHOLD = 50 * 1024 * 1024 // 50MB
const MEMORY_CRITICAL_THRESHOLD = 100 * 1024 * 1024 // 100MB
const MEMORY_GROWTH_THRESHOLD = 10 * 1024 * 1024 // 10MB growth per interval is suspicious

function checkMemory(): void {
  try {
    // @ts-ignore - performance.memory is Chrome-specific and not in TS types
    const memory = performance.memory
    if (!memory) {
      return
    }

    const used = memory.usedJSHeapSize
    const total = memory.totalJSHeapSize
    const limit = memory.jsHeapSizeLimit
    const now = Date.now()
    const timeDelta = now - lastMemoryCheck
    const memoryDelta = used - lastMemoryUsage

    const formatMB = (bytes: number) => (bytes / 1024 / 1024).toFixed(2) + 'MB'
    const growthRate = timeDelta > 0 ? (memoryDelta / timeDelta) * 1000 : 0 // bytes per second

    // Log if memory is high or growing rapidly
    if (used > MEMORY_CRITICAL_THRESHOLD) {
      logger.error(
        `MEMORY CRITICAL: used=${formatMB(used)} total=${formatMB(total)} limit=${formatMB(limit)} growth=${formatMB(memoryDelta)} rate=${formatMB(growthRate)}/s`,
      )
    } else if (used > MEMORY_WARNING_THRESHOLD) {
      logger.warn(
        `MEMORY WARNING: used=${formatMB(used)} total=${formatMB(total)} limit=${formatMB(limit)} growth=${formatMB(memoryDelta)} rate=${formatMB(growthRate)}/s`,
      )
    } else if (memoryDelta > MEMORY_GROWTH_THRESHOLD && timeDelta < 60000) {
      logger.warn(
        `MEMORY SPIKE: grew ${formatMB(memoryDelta)} in ${(timeDelta / 1000).toFixed(1)}s (used=${formatMB(used)})`,
      )
    }

    lastMemoryUsage = used
    lastMemoryCheck = now
  } catch {
    // Silently ignore - performance.memory may not be available
  }
}

// Check memory every 5 seconds
setInterval(checkMemory, 5000)

// Initial memory check
checkMemory()

chrome.tabs.onRemoved.addListener(onTabRemoved)
chrome.tabs.onActivated.addListener(onTabActivated)
chrome.action.onClicked.addListener(onActionClicked)
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // A new document clears the tab's icon values and can make it restricted. Title changes skip this
  if (changeInfo.status !== undefined || changeInfo.url !== undefined) updateTabIcon({ tabId, tabUrl: tab.url })
  const automatic = automaticTabs.has(tabId)
  const urlChanged = changeInfo.url !== undefined && (automatic || tab.status === 'complete')
  if (
    !isRemoteActive() &&
    !tab.incognito &&
    (changeInfo.status === 'complete' || urlChanged) &&
    (automatic || (!store.getState().tabs.has(tabId) && shouldCheckAutoAttachForUrl(tab.url)))
  ) {
    void Promise.all([debuggerStartup, autoAttachPausesReady])
      .then(async () => syncAutomaticTab(tabId, await loadAutoAttachSettings()))
      .catch(() => logger.debug('Could not update automatic tab connection'))
  }
  handleTabGroupUpdated(tabId, changeInfo, tab)
})

chrome.webNavigation.onCreatedNavigationTarget.addListener(trackNavigationTarget)
chrome.windows.onCreated.addListener(handlePopupWindowCreated)

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab) {
    void runMenuAction(info, tab)
  }
})

// Sync icons on first load
void updateAllIcons()

// Handle messages from the in-page toolbar
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'saveAutoAttachSettings' && sender.url === chrome.runtime.getURL('src/profile-options.html')) {
    void updateAutoAttachSettings(() => readAutoAttachSettings(message.settings)).then(
      () => {
        sendResponse({ saved: true })
        void refreshAutomaticTabs().catch(() => logger.debug('Could not apply automatic tab connections'))
      },
      () => sendResponse({ saved: false }),
    )
    return true
  }
  // Sent by the toolbar after its in-page confirm dialog.
  if (message.action === 'remoteControlStart') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId) {
      return false
    }
    void (async () => {
      const { started, url } = await startRemoteControl(tabId)
      try {
        await copyTextInOffscreenDocument(buildRemoteControlPrompt({ id: url }))
      } catch (error) {
        if (started) {
          stopRemoteControl()
        }
        throw error
      }
    })().then(
      () => {
        void toastTab(tabId, 'Copied prompt')
      },
      (error: Error) => {
        logger.error('Remote control start failed:', error)
        void toastTab(tabId, `Remote control failed: ${error.message}`)
      },
    )
    return false
  }

  if (message.action === 'remoteControlStop') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId) {
      return false
    }
    stopRemoteControl()
    void toastTab(tabId, 'Sharing stopped')
    playToolbarSound(tabId, 'click')
    return false
  }

  if (message.action === 'remoteControlCopyPrompt' || message.action === 'remoteControlCopyId') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId) {
      return false
    }
    void copyRemoteText({ tabId, kind: message.action === 'remoteControlCopyPrompt' ? 'prompt' : 'id' })
    return false
  }

  if (message.action === 'actionRecorderStart') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId) {
      return false
    }
    void startSkillRecording(tabId)
    return false
  }

  if (message.action === 'actionRecorderStop') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId) {
      return false
    }
    void stopSkillRecording(tabId)
    return false
  }

  if (message.action === 'copyToolbarText') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId || typeof message.text !== 'string') {
      return false
    }
    void writeClipboardInOffscreenDocument(message.text).catch((error: Error) => {
      logger.error('Could not copy toolbar text:', error)
      void toastTab(tabId, 'Copy failed')
    })
    return false
  }

  if (message.action === 'pinToolbarElement') {
    const tabId = getToolbarSenderTabId(sender)
    if (!tabId || typeof message.marker !== 'string') {
      return false
    }
    pinMarkedElement({ tabId, marker: message.marker, flash: false }).then(
      (pinNumber) => {
        sendResponse({ pinNumber: pinNumber || undefined })
      },
      (error: Error) => {
        logger.error('Could not pin toolbar element:', error)
        sendResponse({})
      },
    )
    return true
  }

  return false
})

// Only for a user typing an extension URL into an attached tab: getBlockedNavigationError and
// removeExtensionPagesFromHistory are the boundary, this detach runs after the page loads.
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0 || !details.url.startsWith('chrome-extension://')) {
    return
  }
  if (!store.getState().tabs.has(details.tabId) || isUserApprovedExtensionPageTab(details.tabId)) {
    return
  }
  logger.warn('Detaching tab that navigated to an extension page:', details.tabId)
  detachTab(details.tabId, true)
})

// Re-inject the toolbar after hard navigations in connected tabs.
// The isolated script is destroyed on every full page load, so we re-run
// initPlaywriterToolbar once the new document's DOM is ready.
// onDOMContentLoaded is used instead of onCommitted because executeScript
// needs the new document to exist.
// SPA route changes (pushState/replaceState) don't reset the document, so the
// toolbar DOM persists across them.
chrome.webNavigation.onDOMContentLoaded.addListener((details) => {
  if (details.frameId !== 0) {
    return
  }
  if (store.getState().tabs.get(details.tabId)?.state !== 'connected') {
    return
  }
  injectToolbar(details.tabId)
})
