declare const __PLAYWRITER_VERSION__: string
declare const __BETTER_PLAYWRITER_REMOTE_URL__: string | null

import type { TabInfo } from './types'
import { RemoteTunnel } from './remote-tunnel'
import { buildRemoteHelloMessage, generateTunnelId } from 'better-playwriter/src/remote-control'
import { automaticTabs } from './auto-attach'
import { pendingTabAssignments, tabAssignments, updateSharingMenus } from './context-menus'
import { setRemoteStateInAllTabs } from './toolbar-bridge'
import { detectBrowserName, isTruthy, logger, store, withTimeout } from './runtime-state'

// ============================================================================
// Remote control: share the browser with a remote agent through a playwriter.dev
// tunnel. One tunnel per browser. A tunneled relay gets the same access as the
// local relay: every attached tab, plus new tabs it opens (in the background, in
// its session tab group). Only whole-profile cookie/cache commands are denied.
//
// Lifecycle:
// - Share starts from the in-page toolbar (confirmed in its dialog): that tab is
//   the anchor tab.
// - Stop sharing (toolbar or menus), closing or disconnecting the anchor tab, or
//   cancelling Chrome's debugger infobar closes the tunnel and every tunneled
//   connection immediately.
// - On stop, tabs attached because of the remote (created by it, or opened as
//   target=_blank children while sharing) are detached and left open.
//
// Runtime objects (WebSockets) live here; only the evidence needed to rebuild the
// tunnel after a service-worker restart is persisted in chrome.storage.session
// as {anchorTabId, tunnelId, remoteTabIds}. The link survives SW restarts but dies
// with the browser session (storage.session is cleared on browser exit).
// ============================================================================

export type RemoteTunnelRuntime = {
  tunnel: RemoteTunnel
  tunnelId: string
  anchorTabId: number
  /** Tabs attached because of the remote. Detached (left open) on stop. */
  remoteTabIds: Set<number>
  status: string
}

/**
 * A message sink for relay-bound responses: the local relay, or a tunneled relay
 * bound to the runtime that accepted it (so work can check it was not revoked).
 * local: the relay on this machine, as opposed to a Remote control tunnel.
 */
export type RelayMessageSink = { send(message: any): void; remoteRuntime?: RemoteTunnelRuntime; local?: true }

export type RemoteControlManagerDeps = {
  isLocalRelayOpen: () => boolean
  detachAllTabDebuggers: () => void
  markAllTabsConnecting: (tabs: Map<number, TabInfo>) => Map<number, TabInfo>
  setTabConnecting: (tabId: number) => void
  attachTab: (tabId: number) => Promise<unknown>
  detachTab: (tabId: number, shouldDetachDebugger: boolean) => void
  announceConnectedTabs: (args: {
    send(message: any): void
    firstTabId?: number
    filterTab?: (tabId: number, tab: TabInfo) => boolean
  }) => Promise<void>
  canRemoteControlAccessTab: (args: {
    tabId: number
    tab?: TabInfo
    runtime?: RemoteTunnelRuntime | null
  }) => boolean
  canBroadcastEventToRemote: (message: any) => boolean
  dispatchRelayMessage: (message: any, sink: RelayMessageSink) => Promise<void>
  refreshAutomaticTabs: () => Promise<void>
}

let deps: RemoteControlManagerDeps = {
  isLocalRelayOpen: () => false,
  detachAllTabDebuggers: () => {},
  markAllTabsConnecting: (tabs) => tabs,
  setTabConnecting: () => {},
  attachTab: async () => undefined,
  detachTab: () => {},
  announceConnectedTabs: async () => {},
  canRemoteControlAccessTab: () => false,
  canBroadcastEventToRemote: () => false,
  dispatchRelayMessage: async () => {},
  refreshAutomaticTabs: async () => {},
}

export function configureRemoteControlManager(nextDeps: RemoteControlManagerDeps): void {
  deps = nextDeps
}

let remoteTunnel: RemoteTunnelRuntime | null = null

/** Active relay connections arriving through the tunnel, keyed by tunnelId:connId. */
export const remoteRelayConnections = new Map<string, { send(message: any): void }>()

const REMOTE_TUNNEL_STORAGE_KEY = 'playwriterRemoteTunnel'
const REMOTE_CONTROL_STOPPED_ERROR = 'Remote control was stopped by the user.'

type PersistedRemoteTunnel = { anchorTabId: number; tunnelId: string; remoteTabIds: number[] }

export function getRemoteTunnel(): RemoteTunnelRuntime | null {
  return remoteTunnel
}

export function isRemoteActive(): boolean {
  return remoteTunnel !== null
}

export function getRemoteTunnelInfo(): { url: string; tunnelId: string } | null {
  return remoteTunnel ? { url: remoteTunnel.tunnel.url, tunnelId: remoteTunnel.tunnelId } : null
}

function persistRemoteTunnel(): void {
  const entry: PersistedRemoteTunnel | null = remoteTunnel
    ? {
        anchorTabId: remoteTunnel.anchorTabId,
        tunnelId: remoteTunnel.tunnelId,
        remoteTabIds: Array.from(remoteTunnel.remoteTabIds),
      }
    : null
  void chrome.storage.session.set({ [REMOTE_TUNNEL_STORAGE_KEY]: entry }).catch(() => {})
}

/** Tabs whose popups and children belong to the remote: the anchor and tabs it opened. */
export function isRemoteOwnedTab({
  runtime = remoteTunnel,
  tabId,
}: {
  runtime?: RemoteTunnelRuntime | null
  tabId: number
}): boolean {
  if (!runtime) return false
  return tabId === runtime.anchorTabId || runtime.remoteTabIds.has(tabId)
}

// Attach a tab on behalf of a remote runtime and track it so Stop sharing
// detaches it. Remote work can outlive Stop sharing (the attach awaits), so a tab
// whose attach finishes after revocation is detached again and left open.
export async function attachForRemote<T>({
  runtime,
  tabId,
  attach,
}: {
  runtime: RemoteTunnelRuntime
  tabId: number
  attach: () => Promise<T>
}): Promise<T> {
  if (remoteTunnel !== runtime) {
    deps.detachTab(tabId, true)
    throw new Error(REMOTE_CONTROL_STOPPED_ERROR)
  }
  if (!runtime.remoteTabIds.has(tabId)) {
    runtime.remoteTabIds.add(tabId)
    persistRemoteTunnel()
  }
  const result = await attach()
  if (remoteTunnel !== runtime) {
    deps.detachTab(tabId, true)
    throw new Error(REMOTE_CONTROL_STOPPED_ERROR)
  }
  return result
}

export async function attachForCurrentRemote<T>(tabId: number, attach: () => Promise<T>): Promise<T> {
  const runtime = remoteTunnel
  if (!runtime) {
    return attach()
  }
  return attachForRemote({ runtime, tabId, attach })
}

// Anchor tab gone → revoke the link. Any other tab just leaves the cleanup set.
export function forgetRemoteTab(tabId: number): void {
  if (remoteTunnel === null) {
    return
  }
  if (remoteTunnel.anchorTabId === tabId) {
    stopRemoteControl()
    return
  }
  if (remoteTunnel.remoteTabIds.delete(tabId)) {
    persistRemoteTunnel()
  }
}

// Fan CDP events out to tunneled relay connections. Responses never travel here:
// they go through the sink of the connection that issued the command. Logs and
// recording data stay local only.
export function broadcastEventToRemoteRelays(message: any): void {
  if (message?.method !== 'forwardCDPEvent' || remoteRelayConnections.size === 0) {
    return
  }
  if (!deps.canBroadcastEventToRemote(message)) {
    return
  }
  for (const conn of remoteRelayConnections.values()) {
    conn.send(message)
  }
}

// Introduce the extension without exposing local profile identity, then announce
// every attached tab (anchor first) to the freshly connected tunneled relay.
export async function sendRemoteHelloAndTargets(
  conn: { send(message: any): void },
  runtime: RemoteTunnelRuntime | null = remoteTunnel,
): Promise<void> {
  const browser = await detectBrowserName().catch(() => {
    return undefined
  })
  if (runtime && remoteTunnel !== runtime) {
    return
  }
  conn.send(
    buildRemoteHelloMessage({
      browser,
      version: typeof __PLAYWRITER_VERSION__ !== 'undefined' ? __PLAYWRITER_VERSION__ : undefined,
    }),
  )
  await deps.announceConnectedTabs({
    send: conn.send,
    firstTabId: runtime?.anchorTabId,
    filterTab: (tabId, tab) => deps.canRemoteControlAccessTab({ tabId, tab, runtime }),
  })
}

export async function startRemoteControl(
  anchorTabId: number,
  options: { tunnelId?: string; remoteTabIds?: number[] } = {},
): Promise<{ url: string; started: boolean; id: string }> {
  if (!__BETTER_PLAYWRITER_REMOTE_URL__) {
    throw new Error('Remote control is disabled. Configure a remote service when building the extension.')
  }
  if (remoteTunnel) {
    setRemoteStateInAllTabs(true)
    return { url: remoteTunnel.tunnel.url, started: false, id: remoteTunnel.tunnelId }
  }
  if (
    pendingTabAssignments.size ||
    [...store.getState().tabs.values()].some((tab) => tab.targetId && tabAssignments.has(tab.targetId))
  ) {
    throw new Error('Release assigned tabs before sharing the browser.')
  }

  const tunnelId = options.tunnelId || generateTunnelId()
  const tunnel = new RemoteTunnel({
    tunnelId,
    baseDomain: new URL(__BETTER_PLAYWRITER_REMOTE_URL__).host,
    logger,
    onStatusChange: (status, detail) => {
      if (remoteTunnel?.tunnel === tunnel) {
        remoteTunnel.status = status
      }
      logger.debug('Remote tunnel status:', status, detail || '')
      if (status === 'error' && remoteTunnel?.tunnel === tunnel) {
        stopRemoteControl()
      }
    },
    onConnectionOpen: (virtualConn) => {
      if (remoteTunnel !== runtime) {
        return null
      }
      const connKey = `${tunnelId}:${virtualConn.id}`
      const conn = {
        send: (message: any) => {
          const isScreencastFrame =
            message?.method === 'forwardCDPEvent' && message.params?.method === 'Page.screencastFrame'
          if (isScreencastFrame && !virtualConn.canSendScreencastFrame()) {
            return
          }
          virtualConn.send(JSON.stringify(message))
        },
      }
      remoteRelayConnections.set(connKey, conn)
      void sendRemoteHelloAndTargets(conn, runtime)
      return {
        onMessage: (data) => {
          if (remoteTunnel !== runtime) {
            return
          }
          let parsed: any
          try {
            parsed = JSON.parse(data)
          } catch {
            return
          }
          void deps.dispatchRelayMessage(parsed, { send: conn.send, remoteRuntime: runtime })
        },
        onClose: () => {
          remoteRelayConnections.delete(connKey)
        },
      }
    },
  })

  const runtime: RemoteTunnelRuntime = { tunnel, tunnelId, anchorTabId, remoteTabIds: new Set(), status: 'connecting' }
  // Set before attaching so the maintain loop and relay-close handling keep
  // these tabs 'connected' without a local relay: the tunnel is the consumer.
  remoteTunnel = runtime
  // Local URL masks never expand a remote share. The user chose the anchor
  // explicitly, so it is the only automatic tab that can enter the share.
  for (const tabId of automaticTabs.keys()) {
    if (tabId === anchorTabId) automaticTabs.delete(tabId)
    else deps.detachTab(tabId, true)
  }
  // The tunnel is the consumer, so the anchor attaches even without a local relay.
  if (store.getState().tabs.get(anchorTabId)?.state !== 'connected') {
    try {
      deps.setTabConnecting(anchorTabId)
      await deps.attachTab(anchorTabId)
    } catch (error) {
      stopRemoteControl()
      deps.detachTab(anchorTabId, true)
      throw error
    }
    // Stopped while attaching (anchor closed, debugger banner cancelled): undo our attach.
    if (remoteTunnel !== runtime) {
      deps.detachTab(anchorTabId, true)
      throw new Error(REMOTE_CONTROL_STOPPED_ERROR)
    }
  }
  for (const tabId of options.remoteTabIds || []) {
    if (tabId === anchorTabId) {
      continue
    }
    const alreadyConnected = store.getState().tabs.get(tabId)?.state === 'connected'
    if (!alreadyConnected) {
      deps.setTabConnecting(tabId)
    }
    try {
      await attachForRemote({
        runtime,
        tabId,
        attach: async () => {
          if (!alreadyConnected) {
            await deps.attachTab(tabId)
          }
        },
      })
    } catch (error) {
      if (remoteTunnel !== runtime) {
        throw error
      }
      logger.debug('Failed to restore remote tab:', tabId, error)
      forgetRemoteTab(tabId)
      deps.detachTab(tabId, true)
    }
  }

  tunnel.start()
  persistRemoteTunnel()
  updateSharingMenus()
  setRemoteStateInAllTabs(true)
  logger.log('Remote control started, anchor tab', anchorTabId)
  return { url: tunnel.url, started: true, id: tunnelId }
}

// Closes the tunnel (and every tunneled relay connection) immediately. Tabs the
// remote caused to attach are detached and left open; other tabs stay attached
// for the local relay.
export function stopRemoteControl(options?: { resumeAutoAttach?: boolean }): boolean {
  const runtime = remoteTunnel
  if (runtime === null) {
    return false
  }
  setRemoteStateInAllTabs(false)
  remoteTunnel = null
  updateSharingMenus()
  runtime.tunnel.close()
  persistRemoteTunnel()
  for (const tabId of runtime.remoteTabIds) {
    deps.detachTab(tabId, true)
  }
  // Tabs kept 'connected' only for the tunnel go back to waiting for the local relay.
  if (!deps.isLocalRelayOpen()) {
    const replaced = store.getState().connectionState === 'extension-replaced'
    deps.detachAllTabDebuggers()
    store.setState((state) => {
      return { tabs: replaced ? new Map() : deps.markAllTabsConnecting(state.tabs) }
    })
  }
  logger.log('Remote control stopped, anchor tab', runtime.anchorTabId)
  if (options?.resumeAutoAttach !== false) {
    void deps.refreshAutomaticTabs().catch(() => logger.debug('Could not resume automatic tab connections'))
  }
  return true
}

// Rebuild the tunnel after a service-worker restart from the persisted evidence.
// Reuses the same tunnelId so the shared id keeps working across SW restarts.
export async function restoreRemoteTunnelAfterRestart(): Promise<void> {
  try {
    const stored = await withTimeout(chrome.storage.session.get(REMOTE_TUNNEL_STORAGE_KEY), 2000, {})
    const entry = stored[REMOTE_TUNNEL_STORAGE_KEY] as PersistedRemoteTunnel | null | undefined
    if (!entry) {
      return
    }
    const tabExists = (tabId: number): Promise<boolean> => {
      return chrome.tabs.get(tabId).then(
        () => true,
        () => false,
      )
    }
    if (!(await tabExists(entry.anchorTabId))) {
      persistRemoteTunnel()
      return
    }
    const existing = await Promise.all(
      (entry.remoteTabIds || []).map(async (tabId) => {
        return (await tabExists(tabId)) ? tabId : undefined
      }),
    )
    await startRemoteControl(entry.anchorTabId, {
      tunnelId: entry.tunnelId,
      remoteTabIds: existing.filter(isTruthy),
    })
  } catch (error) {
    logger.error('Failed to restore remote control:', error)
    persistRemoteTunnel()
  }
}

export async function startRemoteControlForActiveTab(): Promise<{ url: string }> {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' })
  if (tabs.length === 0) {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  }
  const tab = tabs[0]
  if (!tab?.id) throw new Error('No active tab found')
  return await startRemoteControl(tab.id)
}

export function getRemoteControlState(): {
  anchorTabId: number
  url: string
  status: string
  remoteTabIds: number[]
} | null {
  if (remoteTunnel === null) {
    return null
  }
  return {
    anchorTabId: remoteTunnel.anchorTabId,
    url: remoteTunnel.tunnel.url,
    status: remoteTunnel.status,
    remoteTabIds: Array.from(remoteTunnel.remoteTabIds),
  }
}
