declare const __PLAYWRITER_VERSION__: string

import type { ConnectionState, TabInfo } from './types'
import type { Protocol } from 'better-playwriter/src/cdp-types'
import { EXECUTION_BADGE_CAPABILITY, type ExecutionBadgeMessage } from 'better-playwriter/src/execution-protocol'
import {
  DEFAULT_TAB_GROUP_TITLE,
  EXTENSION_INVENTORY_FAILED_CLOSE,
  EXTENSION_INVENTORY_TIMEOUT_CLOSE,
  INVENTORY_READY_CAPABILITY,
  RECORDER_AUTH_CAPABILITY,
  REMOVED_GHOST_BROWSER_RESULT,
  TAB_ASSIGNMENT_CAPABILITY,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
  type CreateInitialTabParams,
  type ExtensionCommandMessage,
  type ExtensionResponseMessage,
} from 'better-playwriter/src/protocol'
import { getRemoteExtensionMethodRejection } from 'better-playwriter/src/remote-control'
import { clearAllExecutionBadges, clearExecutionBadge, setExecutionBadge } from './icons'
import {
  applyTabAssignmentSnapshot,
  pendingTabAssignments,
  requestAssignmentResetOnSnapshot,
  toastTab,
  updateContextMenuVisibility,
} from './context-menus'
import { setRecorderAuthToken, skillRecordings, updateTabRecorderToolbar } from './toolbar-bridge'
import { RELAY_HOST, RELAY_PORT, getExtensionIdentity, logger, profileInfoPromise, sendCommandWithTimeout, sleep, store } from './runtime-state'
import {
  handleCloseTabsForKey,
  handleReleaseTabsForKey,
  handleUpdateTabGroup,
  resolveTabGroupKey,
} from './tab-groups'
import type { RelayMessageSink, RemoteTunnelRuntime } from './remote-control-manager'
import type { AttachTabResult } from './debugger-session'

export type RelayConnectionDeps = {
  getRemoteTunnel: () => RemoteTunnelRuntime | null
  broadcastEventToRemoteRelays: (message: any) => void
  detachAllTabDebuggers: () => void
  markAllTabsConnecting: (tabs: Map<number, TabInfo>) => Map<number, TabInfo>
  getTabByTargetId: (targetId: string) => { tabId: number; tab: TabInfo } | undefined
  createAttachedTab: (args: {
    url: string
    groupTitle?: string
    groupKey?: string
    groupColor?: chrome.tabGroups.ColorEnum
    remoteRuntime?: RemoteTunnelRuntime
    skipAttachedEvent?: boolean
  }) => Promise<AttachTabResult & { tabId: number }>
  handleCommand: (msg: ExtensionCommandMessage, opts: { remoteRuntime?: RemoteTunnelRuntime }) => Promise<any>
  announceConnectedTabs: (args: {
    send(message: any): void
    firstTabId?: number
    filterTab?: (tabId: number, tab: TabInfo) => boolean
  }) => Promise<void>
  detachDebuggerForReconnect: (tabId: number) => Promise<void>
  awaitPendingDebuggerDetach: (tabId: number) => Promise<void> | undefined
  hasInFlightTabAttach: (tabId: number) => boolean
  attachTab: (tabId: number, options?: { signal?: AbortSignal }) => Promise<AttachTabResult>
  awaitStartupReady?: () => Promise<void>
  getDebuggerCancellationSignal: () => AbortSignal
  getCallStack: () => string
  checkMemory: () => void
}

let deps: RelayConnectionDeps = {
  getRemoteTunnel: () => null,
  broadcastEventToRemoteRelays: () => {},
  detachAllTabDebuggers: () => {},
  markAllTabsConnecting: (tabs) => tabs,
  getTabByTargetId: () => undefined,
  createAttachedTab: async () => {
    throw new Error('Relay connection not configured')
  },
  handleCommand: async () => undefined,
  announceConnectedTabs: async () => {},
  detachDebuggerForReconnect: async () => {},
  awaitPendingDebuggerDetach: () => undefined,
  hasInFlightTabAttach: () => false,
  attachTab: async () => {
    throw new Error('Relay connection not configured')
  },
  awaitStartupReady: async () => {},
  getDebuggerCancellationSignal: () => new AbortController().signal,
  getCallStack: () => '',
  checkMemory: () => {},
}

export function configureRelayConnection(nextDeps: RelayConnectionDeps): void {
  deps = nextDeps
}

let messageCount = 0
// Same limit as Remote control tunnels. Chrome already got the ACK for the frame, so a relay
// that reads slower than Chrome produces frames loses frames instead of growing this worker's heap.
const LOCAL_RELAY_MAX_BUFFERED_BYTES = 2 * 1024 * 1024

export function sendToLocalRelay(message: any): void {
  if (connectionManager.ws?.readyState === WebSocket.OPEN) {
    if (
      message?.method === 'forwardCDPEvent' &&
      message.params?.method === 'Page.screencastFrame' &&
      connectionManager.ws.bufferedAmount >= LOCAL_RELAY_MAX_BUFFERED_BYTES
    ) {
      return
    }
    try {
      connectionManager.ws.send(JSON.stringify(message))
      // Check memory periodically (every ~100 messages)
      if (++messageCount % 100 === 0) {
        deps.checkMemory()
      }
    } catch (error: any) {
      console.debug('ERROR sending message:', error, 'message type:', message.method || 'response')
    }
  }
}

const localRelaySink: RelayMessageSink = { send: sendToLocalRelay, local: true }

export function sendMessage(message: any): void {
  sendToLocalRelay(message)
  deps.broadcastEventToRemoteRelays(message)
}

// Re-announce currently attached tabs to the local relay after it reconnects.
// Needed for tabs that stayed attached for Remote control while the relay was down.
async function announceConnectedTabsToLocalRelay(socket = connectionManager.ws): Promise<void> {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Local relay connection changed during target inventory')
  }
  await deps.announceConnectedTabs({
    send: (message) => {
      socket.send(JSON.stringify(message))
    },
  })
}

async function completeLocalRelayHandshake(socket: WebSocket): Promise<void> {
  await deps.awaitStartupReady?.()
  if (connectionManager.ws !== socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Local relay connection changed during target inventory')
  }
  await announceConnectedTabsToLocalRelay(socket)
  await reattachConnectingTabsToLocalRelay(socket)
  if (connectionManager.ws !== socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Local relay connection changed during target inventory')
  }
  socket.send(JSON.stringify({ method: 'ready' }))
}

const REATTACH_HANDSHAKE_BUDGET_MS = 8_000

function isTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /timed out after/i.test(message)
}

async function reattachConnectingTabsToLocalRelay(socket: WebSocket): Promise<void> {
  const tabsToReattach = Array.from(store.getState().tabs.entries())
    .filter(([_, tab]) => tab.state === 'connecting')
    .map(([tabId]) => tabId)

  if (tabsToReattach.length === 0) return

  const deadline = Date.now() + REATTACH_HANDSHAKE_BUDGET_MS
  const reattachController = new AbortController()
  const budgetTimer = setTimeout(() => {
    reattachController.abort(new Error(`Tab re-attach timed out after ${REATTACH_HANDSHAKE_BUDGET_MS}ms`))
  }, REATTACH_HANDSHAKE_BUDGET_MS)

  try {
    await Promise.all(
      tabsToReattach.map(async (tabId) => {
        const currentTab = store.getState().tabs.get(tabId)
        if (!currentTab || currentTab.state !== 'connecting') {
          return
        }
        // Group updates replace the record while Chrome is detaching. The previous CDP
        // session and its owner still identify the same tab across cosmetic updates.
        const stillConnecting = () => {
          const latest = store.getState().tabs.get(tabId)
          if (latest === currentTab) return true
          return (
            latest?.state === 'connecting' &&
            currentTab.sessionId !== undefined &&
            latest.sessionId === currentTab.sessionId &&
            latest.targetId === currentTab.targetId &&
            latest.groupKey === currentTab.groupKey
          )
        }
        const signal = deps.getDebuggerCancellationSignal()
        const tabSignal = AbortSignal.any([signal, reattachController.signal])
        const canRestore = () =>
          !tabSignal.aborted &&
          connectionManager.ws === socket &&
          socket.readyState === WebSocket.OPEN &&
          stillConnecting()

        const onBudgetAbort = new Promise<'aborted'>((resolve) => {
          if (reattachController.signal.aborted) {
            resolve('aborted')
            return
          }
          reattachController.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
        })

        const restoreTab = async (): Promise<void> => {
          // Chrome may still own the debugger from the previous socket. Reattaching before
          // detach settles can exhaust the retries and remove a live tab from the inventory.
          await deps.awaitPendingDebuggerDetach(tabId)
          for (let attempt = 0; attempt < 2; attempt++) {
            if (tabSignal.aborted || Date.now() >= deadline) break
            if (attempt) await sleep(100)
            if (tabSignal.aborted || Date.now() >= deadline) break
            try {
              await chrome.tabs.get(tabId)
              if (!canRestore()) return
              if (attempt && currentTab.sessionId && currentTab.targetId) {
                // A failed detach can leave our previous debugger attached. Only release it
                // if it answers for the same target and this restore still owns the tab.
                const previous = (await sendCommandWithTimeout({ tabId }, 'Target.getTargetInfo', undefined, 1000).catch(
                  () => undefined,
                )) as Protocol.Target.GetTargetInfoResponse | undefined
                if (!canRestore()) return
                if (previous && previous.targetInfo.targetId !== currentTab.targetId) break
                if (previous && !deps.getRemoteTunnel() && !deps.hasInFlightTabAttach(tabId)) {
                  await deps.detachDebuggerForReconnect(tabId)
                  if (!canRestore()) return
                }
              }
              await deps.attachTab(tabId, { signal: tabSignal })
              logger.debug('Successfully re-attached tab:', tabId)
              return
            } catch (error) {
              logger.debug('Failed to re-attach tab:', tabId, error instanceof Error ? error.message : String(error))
              // A frozen/hibernated tab that timed out on Page.enable/Target.getTargetInfo
              // will not recover in 100ms; retrying it inside the handshake blows past the
              // 15s Target inventory timeout and disconnects every healthy tab (code 4005).
              if (isTimeoutError(error) || tabSignal.aborted || Date.now() >= deadline) {
                break
              }
            }
          }
        }

        const outcome = await Promise.race([restoreTab().then(() => 'done' as const), onBudgetAbort])
        if (outcome === 'aborted') {
          logger.debug('Skipped slow/frozen tab during relay reconnect handshake:', tabId)
        }
        if (connectionManager.ws === socket && socket.readyState === WebSocket.OPEN && stillConnecting()) {
          store.setState((state) => {
            const newTabs = new Map(state.tabs)
            newTabs.delete(tabId)
            return { tabs: newTabs }
          })
        }
      }),
    )
  } finally {
    clearTimeout(budgetTimer)
  }
}

// Handles one relay-bound protocol message from either the local relay WS or a
// tunneled remote relay connection. Responses go back through the originating
// sink so message ids from different relays never collide.
export async function dispatchRelayMessage(message: any, sink: RelayMessageSink): Promise<void> {
  // Handle ping from server - respond with pong to keep service worker alive
  if (message.method === 'ping') {
    sink.send({ method: 'pong' })
    return
  }

  if (message.method === 'tabAssignmentOptions') {
    if (sink.local) {
      applyTabAssignmentSnapshot(message.params)
    }
    return
  }

  if (message.method === 'tabAssignmentResult') {
    if (sink.local) {
      const { targetId, sessionId, error } = message.params
      pendingTabAssignments.delete(targetId)
      const tabId = [...store.getState().tabs].find(([, info]) => info.targetId === targetId)?.[0]
      if (tabId !== undefined)
        await toastTab(tabId, error ?? (sessionId ? `Assigned to session ${sessionId}` : 'Tab released'))
    }
    return
  }

  if (message.method === 'executionBadge') {
    if (!sink.local) return
    const { targetId, badge } = (message as ExecutionBadgeMessage).params
    const target = deps.getTabByTargetId(targetId)
    if (!target) return
    if (badge) {
      setExecutionBadge(target.tabId, targetId, badge)
    } else {
      clearExecutionBadge(target.tabId)
    }
    if (target.tabId === store.getState().currentTabId) updateContextMenuVisibility()
    return
  }

  if (message.method === 'forwardCDPCommand' && message.params?.method === 'Page.screencastFrameAck') {
    // Frames are ACKed once in onDebuggerEvent; duplicate ACKs make Chromium's in-flight counter negative.
    if (message.id !== undefined) {
      sink.send({ id: message.id, result: {} })
    }
    return
  }

  if (message.method === 'setTabRecorderState') {
    const { targetId, recordingId } = message.params ?? {}
    if (sink.local && typeof targetId === 'string') {
      if (typeof recordingId === 'string') {
        skillRecordings.set(targetId, recordingId)
      } else {
        skillRecordings.delete(targetId)
      }
      updateTabRecorderToolbar(targetId)
    }
    return
  }
  // Compatibility with relays or CLI recordings that report a context-wide recording.
  if (message.method === 'setRecorderState') {
    return
  }

  if (message.method === 'recorderAuth') {
    if (sink.local) {
      setRecorderAuthToken(typeof message.params?.token === 'string' ? message.params.token : null)
    }
    return
  }

  // Tunneled relays cannot close session tabs or use Ghost Browser APIs.
  if (sink.remoteRuntime) {
    const rejection = getRemoteExtensionMethodRejection(message.method)
    if (rejection) {
      if (message.id !== undefined) {
        sink.send({ id: message.id, error: rejection })
      }
      return
    }
  }

  // Handle createInitialTab - create a new tab when Playwright connects and no tabs exist
  // We use skipAttachedEvent: true because the relay's Target.setAutoAttach handler will send
  // Target.attachedToTarget for all targets in connectedTargets. If we also sent it here,
  // Playwright would receive a duplicate.
  //
  // This differs from the normal flow (user clicks extension icon) where:
  // 1. Extension attaches and sends Target.attachedToTarget to existing Playwright clients
  // 2. New Playwright clients that connect later get targets via Target.setAutoAttach
  //
  // But with createInitialTab, the SAME client that triggered the create is waiting for
  // Target.setAutoAttach - so we'd send the event twice to the same client.
  if (message.method === 'createInitialTab') {
    try {
      const initialTabParams = message.params as CreateInitialTabParams | undefined
      const groupTitle = normalizeTabGroupTitle(initialTabParams?.tabGroup) || undefined
      const groupKey = resolveTabGroupKey({ key: initialTabParams?.tabGroupKey, remote: Boolean(sink.remoteRuntime) })
      const groupColor = normalizeTabGroupColor(initialTabParams?.tabGroupColor) || undefined
      logger.debug('Creating initial tab for Playwright client, group:', groupTitle || DEFAULT_TAB_GROUP_TITLE)
      const result = await deps.createAttachedTab({
        url: 'about:blank',
        groupTitle,
        groupKey,
        groupColor,
        remoteRuntime: sink.remoteRuntime,
        skipAttachedEvent: true,
      })
      logger.debug('Initial tab created and connected:', result.tabId, 'sessionId:', result.sessionId)
      sink.send({ id: message.id, result: { success: true, ...result } })
    } catch (error: any) {
      logger.debug('Failed to create initial tab:', error)
      sink.send({ id: message.id, error: error.message })
    }
    return
  }

  if (message.method === 'releaseTabsForKey') {
    handleReleaseTabsForKey({
      id: message.id,
      params: message.params as { key?: string } | undefined,
      remote: Boolean(sink.remoteRuntime),
      send: sink.send,
    })
    return
  }

  if (message.method === 'closeTabsForKey') {
    handleCloseTabsForKey({
      id: message.id,
      params: message.params as { key?: string } | undefined,
      remote: Boolean(sink.remoteRuntime),
      send: sink.send,
    })
    return
  }

  if (message.method === 'updateTabGroup') {
    handleUpdateTabGroup({
      id: message.id,
      params: message.params as { from?: string; to?: string; key?: string; color?: string } | undefined,
      remote: Boolean(sink.remoteRuntime),
      send: sink.send,
    })
    return
  }

  if (message.method === 'ghost-browser') {
    if (message.id !== undefined) {
      sink.send({ id: message.id, result: REMOVED_GHOST_BROWSER_RESULT })
    }
    return
  }

  const response: ExtensionResponseMessage = { id: message.id }
  try {
    response.result = await deps.handleCommand(message as ExtensionCommandMessage, { remoteRuntime: sink.remoteRuntime })
  } catch (error: any) {
    logger.debug('Error handling command:', error)
    response.error = error.message
  }
  sink.send(response)
}

export class ConnectionManager {
  ws: WebSocket | null = null
  private connectionPromise: Promise<void> | null = null
  // Monotonic id bumped on every connect(). The global timeout in ensureConnection()
  // does NOT cancel a losing connect(), so a stale socket's late onopen could otherwise
  // clobber `this.ws` of a newer attempt. Every socket callback checks this id and goes
  // inert if it belongs to a superseded attempt. Fixes the connect/disconnect loop (#40).
  private currentAttemptId = 0
  private lastServerActivityAt = 0
  private maintainWake: (() => void) | null = null
  private hadLiveConnection = false
  preserveTabsOnDetach = false

  private wakeMaintainLoop(): void {
    const wake = this.maintainWake
    this.maintainWake = null
    wake?.()
  }

  private sleepInterruptible(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        if (this.maintainWake === done) this.maintainWake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.maintainWake = done
    })
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  private clearActiveRelayTransientState(): void {
    requestAssignmentResetOnSnapshot()
    // Recordings live in the relay, so they end with it.
    const recordingTargets = [...skillRecordings.keys()]
    skillRecordings.clear()
    for (const targetId of recordingTargets) {
      updateTabRecorderToolbar(targetId)
    }
  }

  /**
   * Synchronously tear down and clear `this.ws` before calling `stale.close()`.
   * Because `handleClose()` sets `this.ws = null` first, a late `stale.onclose`
   * becomes a no-op and cannot trigger a false 4001 Extension Replaced tab wipe
   * or skip disconnect teardown when a replacement socket connects first.
   */
  closeActiveSocket(reason: string, code = 1000): boolean {
    const stale = this.ws
    if (!stale) {
      return false
    }
    this.lastServerActivityAt = 0
    this.clearActiveRelayTransientState()
    this.handleClose(reason, code)
    try {
      stale.close(code, reason)
    } catch {}
    return true
  }

  /** Close the relay socket so the maintain loop connects again, for example under a new identity. */
  async reconnect(reason: string): Promise<void> {
    // A connect in flight already read the old identity: let it finish, then replace its socket.
    await this.connectionPromise?.catch(() => {})
    this.closeActiveSocket(reason, 1000)
  }

  async ensureConnection(): Promise<void> {
    // Reuse in-progress connection attempt - prevents races between user clicks and maintain loop
    if (this.connectionPromise) {
      return this.connectionPromise
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      return
    }

    if (store.getState().connectionState === 'extension-replaced') {
      throw new Error('Another Better Playwriter extension is already connected')
    }

    // Wrap connect() with a global timeout to ensure it never hangs forever.
    // Exceeds the phase sum (5s HEAD loop + 2s identity + 5s WS open + 15s inventory handshake = 27s)
    // so it acts purely as an outer watchdog.
    const GLOBAL_TIMEOUT_MS = 30000
    const attemptAbort = new AbortController()
    let globalTimeoutId: ReturnType<typeof setTimeout> | undefined
    this.connectionPromise = Promise.race([
      this.connect(attemptAbort.signal),
      new Promise<never>((_, reject) => {
        globalTimeoutId = setTimeout(() => {
          // Supersede and abort the losing connect() so its late onopen cannot clobber this.ws
          // and any in-flight fetch/WebSocket closes cleanly.
          this.currentAttemptId += 1
          const timeoutError = new Error('Connection timeout (global)')
          attemptAbort.abort(timeoutError)
          reject(timeoutError)
        }, GLOBAL_TIMEOUT_MS)
      }),
    ])

    try {
      await this.connectionPromise
    } finally {
      if (globalTimeoutId !== undefined) {
        clearTimeout(globalTimeoutId)
      }
      this.connectionPromise = null
    }
  }

  private async connect(signal: AbortSignal): Promise<void> {
    const attemptId = ++this.currentAttemptId
    logger.debug(`Waiting for server at http://${RELAY_HOST}:${RELAY_PORT}...`)

    // Immediately after a live connection drops (e.g. relay restart), probe with a short adaptive burst
    // so reconnection lands within ~100-250ms once the relay binds. When the relay stays down, fall back
    // to 1s HEAD retries and maintainLoop's 3s idle cadence so idle CPU stays near zero.
    const retryDelays = this.hadLiveConnection ? [100, 150, 250, 500, 1000] : [1000, 1000, 1000, 1000]
    const maxAttempts = retryDelays.length + 1
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      signal.throwIfAborted()
      try {
        await fetch(`http://${RELAY_HOST}:${RELAY_PORT}`, {
          method: 'HEAD',
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        })
        logger.debug('Server is available')
        break
      } catch {
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('Connection aborted')
        }
        if (attempt === maxAttempts - 1) {
          this.hadLiveConnection = false
          throw new Error('Server not available')
        }
        const delayMs = retryDelays[attempt] ?? 1000
        logger.debug(`Server not available, retrying in ${delayMs}ms... (attempt ${attempt + 1}/${maxAttempts})`)
        await sleep(delayMs)
      }
    }

    const identity = await getExtensionIdentity()
    signal.throwIfAborted()
    const relayUrl = new URL(`ws://${RELAY_HOST}:${RELAY_PORT}/extension`)
    if (identity.browser) {
      relayUrl.searchParams.set('browser', identity.browser)
    }
    if (identity.email) {
      relayUrl.searchParams.set('email', identity.email)
    }
    if (identity.id) {
      relayUrl.searchParams.set('id', identity.id)
    }
    if (identity.installId) {
      relayUrl.searchParams.set('installId', identity.installId)
    }
    // A browser without a window is a test or server browser: the relay keeps its input fast
    if (navigator.userAgent.includes('HeadlessChrome')) {
      relayUrl.searchParams.set('headless', '1')
    }
    if (typeof __PLAYWRITER_VERSION__ !== 'undefined') {
      relayUrl.searchParams.set('v', __PLAYWRITER_VERSION__)
    }
    relayUrl.searchParams.set(
      'capabilities',
      [INVENTORY_READY_CAPABILITY, EXECUTION_BADGE_CAPABILITY, TAB_ASSIGNMENT_CAPABILITY, RECORDER_AUTH_CAPABILITY].join(','),
    )
    logger.debug('Creating WebSocket connection to:', relayUrl)
    const socket = new WebSocket(relayUrl.toString())

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let handshakeTimeout: ReturnType<typeof setTimeout> | null = null

      const onAbort = () => {
        rejectConnection(signal.reason instanceof Error ? signal.reason : new Error('Connection aborted'))
        try {
          socket.close(EXTENSION_INVENTORY_TIMEOUT_CLOSE, 'Connection timeout')
        } catch {}
      }

      const cleanupTimersAndListeners = (): void => {
        clearTimeout(openTimeout)
        if (handshakeTimeout) {
          clearTimeout(handshakeTimeout)
        }
        signal.removeEventListener('abort', onAbort)
      }

      const rejectConnection = (error: Error): void => {
        if (settled) return
        settled = true
        cleanupTimersAndListeners()
        reject(error)
      }

      const openTimeout = setTimeout(() => {
        if (settled) return
        logger.debug('WebSocket connection TIMEOUT after 5 seconds')
        rejectConnection(new Error('Connection timeout'))
        try {
          socket.close()
        } catch {}
      }, 5000)

      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })

      socket.onmessage = async (event: MessageEvent) => {
        if (this.ws !== socket) return
        this.lastServerActivityAt = Date.now()
        let message: any
        try {
          message = JSON.parse(event.data)
        } catch (error: any) {
          logger.debug('Error parsing message:', error)
          sendToLocalRelay({ error: { code: -32700, message: `Error parsing message: ${error.message}` } })
          return
        }
        // A reply goes back on the socket its command came from. After a reconnect the relay numbers
        // requests afresh, so a late reply sent on the new socket could answer someone else's command.
        await dispatchRelayMessage(message, {
          ...localRelaySink,
          send: (reply: any) => {
            if (connectionManager.ws === socket) {
              sendToLocalRelay(reply)
            }
          },
        })
      }

      socket.onerror = (event: Event) => {
        logger.debug('WebSocket error:', event)
        rejectConnection(new Error('WebSocket connection failed'))
      }

      socket.onclose = (event: CloseEvent) => {
        logger.debug('WebSocket closed:', { code: event.code, reason: event.reason })
        const error =
          event.code === 4002 || event.reason === 'Extension Already In Use'
            ? new Error('Extension Already In Use')
            : new Error(`WebSocket closed: ${event.reason || event.code}`)
        rejectConnection(error)
        if (this.ws === socket) {
          this.lastServerActivityAt = 0
          this.clearActiveRelayTransientState()
          this.handleClose(event.reason, event.code)
        }
      }

      socket.onopen = () => {
        if (settled) return
        // A superseded attempt (its global timeout already fired and a newer connect()
        // started) must not install its socket as the live connection. Close and go inert.
        if (attemptId !== this.currentAttemptId || signal.aborted) {
          try {
            socket.close()
          } catch {}
          return
        }
        clearTimeout(openTimeout)
        this.ws = socket
        this.lastServerActivityAt = Date.now()
        void profileInfoPromise.then((info) => {
          if (!info || socket.readyState !== WebSocket.OPEN || this.ws !== socket) return
          socket.send(JSON.stringify({ method: 'hello', params: { email: info.email || '', id: info.id || '' } }))
        })
        handshakeTimeout = setTimeout(() => {
          socket.close(EXTENSION_INVENTORY_TIMEOUT_CLOSE, 'Target inventory timeout')
          rejectConnection(new Error('Target inventory timeout'))
        }, 15_000)
        void completeLocalRelayHandshake(socket).then(
          () => {
            if (settled) return
            if (attemptId !== this.currentAttemptId || signal.aborted) {
              try {
                socket.close()
              } catch {}
              return
            }
            settled = true
            logger.debug('WebSocket connected')
            cleanupTimersAndListeners()
            resolve()
          },
          (error) => {
            socket.close(EXTENSION_INVENTORY_FAILED_CLOSE, 'Target inventory failed')
            rejectConnection(new Error('Could not announce extension target inventory', { cause: error }))
          },
        )
      }
    })

    logger.debug('Connection established')
  }

  private handleClose(reason: string, code: number): void {
    setRecorderAuthToken(null)
    clearAllExecutionBadges()
    updateContextMenuVisibility()
    // Log memory at disconnect time to help diagnose memory-related terminations
    try {
      // @ts-ignore - performance.memory is Chrome-specific
      const mem = performance.memory
      if (mem) {
        const formatMB = (b: number) => (b / 1024 / 1024).toFixed(2) + 'MB'
        logger.warn(
          `DISCONNECT MEMORY: used=${formatMB(mem.usedJSHeapSize)} total=${formatMB(mem.totalJSHeapSize)} limit=${formatMB(mem.jsHeapSizeLimit)}`,
        )
      }
    } catch {}
    logger.warn(`DISCONNECT: WS closed code=${code} reason=${reason || 'none'} stack=${deps.getCallStack()}`)

    const isExtensionReplaced = reason === 'Extension Replaced' || code === 4001
    const isExtensionInUse = reason === 'Extension Already In Use' || code === 4002

    // With Remote control on, the tunnel still consumes every attached tab:
    // remote agents keep driving them without any local playwriter.
    const keepTabsForRemote = deps.getRemoteTunnel() !== null
    this.preserveTabsOnDetach = !(isExtensionReplaced || isExtensionInUse) && !keepTabsForRemote
    if (!keepTabsForRemote) {
      deps.detachAllTabDebuggers()
    }
    this.ws = null

    // Only one extension can connect to the relay server at a time.
    // Code 4001: Another extension replaced this one (this extension was idle)
    // Code 4002: This extension tried to connect but another is actively in use
    if (isExtensionReplaced || isExtensionInUse) {
      const errorText = isExtensionReplaced
        ? 'Another Better Playwriter extension took over the connection'
        : 'Another Better Playwriter extension is actively in use'
      logger.debug(
        isExtensionReplaced
          ? 'Disconnected: another Better Playwriter extension connected (this one was idle)'
          : 'Rejected: another Better Playwriter extension is actively in use',
      )
      store.setState((state) => {
        return {
          tabs: keepTabsForRemote ? state.tabs : new Map(),
          connectionState: 'extension-replaced' as ConnectionState,
          errorText,
        }
      })
      return
    }

    // For normal disconnects, set tabs to 'connecting' state and wake maintain loop immediately
    store.setState((state) => {
      return {
        tabs: keepTabsForRemote ? state.tabs : deps.markAllTabsConnecting(state.tabs),
        connectionState: 'idle',
        errorText: undefined,
      }
    })
    this.wakeMaintainLoop()
  }

  async maintainLoop(): Promise<void> {
    while (true) {
      if (this.ws?.readyState === WebSocket.OPEN) {
        if (this.lastServerActivityAt > 0 && Date.now() - this.lastServerActivityAt > 30_000) {
          logger.warn('Local relay heartbeat timed out; closing stale WebSocket')
          this.closeActiveSocket('Heartbeat timeout', 1000)
          continue
        }
        await this.sleepInterruptible(1000)
        continue
      }

      // When another Better Playwriter extension took over, poll until no same-key replacement is
      // connected anymore. Reclaiming while another worker is merely idle is racy: a fresh
      // replacement reports activeTargets=0 before it re-attaches tabs, so the old worker can
      // steal the slot back and disconnect the live browser instance.
      if (store.getState().connectionState === 'extension-replaced') {
        try {
          let response = await fetch(`http://${RELAY_HOST}:${RELAY_PORT}/extension/slot`, {
            method: 'GET',
            signal: AbortSignal.timeout(2000),
          })
          if (response.status === 404) {
            response = await fetch(`http://${RELAY_HOST}:${RELAY_PORT}/extension/status`, {
              method: 'GET',
              signal: AbortSignal.timeout(2000),
            })
          }
          if (!response.ok) {
            throw new Error(`Status HTTP ${response.status}`)
          }
          const data = (await response.json()) as { connected: boolean; activeTargets: number }
          const slotAvailable = !data.connected
          if (slotAvailable) {
            store.setState({ connectionState: 'idle', errorText: undefined })
            logger.debug(
              'Extension slot is free (connected:',
              data.connected,
              'activeTargets:',
              data.activeTargets,
              '), cleared error state',
            )
          } else {
            logger.debug('Extension slot still taken (activeTargets:', data.activeTargets, '), will retry...')
          }
        } catch {
          logger.debug('Server not available, will retry...')
        }
        await sleep(3000)
        continue
      }

      // Ensure tabs are in 'connecting' state when WS is not connected
      // This handles edge cases where handleClose wasn't called or state got out of sync.
      // With Remote control on, tabs stay 'connected': the tunnel consumes them.
      const hasConnectedTabs = Array.from(store.getState().tabs.values()).some((t) => t.state === 'connected')
      if (hasConnectedTabs && deps.getRemoteTunnel() === null) {
        store.setState((state) => {
          const newTabs = new Map(state.tabs)
          for (const [tabId, tab] of newTabs) {
            if (tab.state === 'connected') {
              newTabs.set(tabId, { ...tab, state: 'connecting' })
            }
          }
          return { tabs: newTabs }
        })
      }

      // Try to connect silently in background - don't show 'connecting' badge
      // Individual tab states will show 'connecting' when user explicitly clicks
      try {
        await this.ensureConnection()
        if (this.isConnected()) {
          this.hadLiveConnection = true
          store.setState({ connectionState: 'connected' })
          this.preserveTabsOnDetach = false
        }
        continue
      } catch (error: any) {
        logger.debug('Connection attempt failed:', error.message)
        // Check if rejected because another extension is actively in use
        if (error.message === 'Extension Already In Use') {
          store.setState({
            connectionState: 'extension-replaced',
            errorText: 'Another Better Playwriter extension is actively in use',
          })
        } else if (store.getState().connectionState !== 'extension-replaced') {
          store.setState({ connectionState: 'idle' })
        }
      }

      await sleep(3000)
    }
  }
}

export const connectionManager = new ConnectionManager()
