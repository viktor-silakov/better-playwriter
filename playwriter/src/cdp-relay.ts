import {
  bucketRequestedTimeout, diagnosticHttpOutcome, extensionCommandDiagnosticFields, extensionResponseErrorCode,
  type DiagnosticRecorder, type DiagnosticOutcome, type ExecuteDiagnosticFields, type ExtensionLabel,
} from './local-diagnostics.js'
import { readEnv, getRelayPort } from './runtime-config.js'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createAdaptorServer, type HttpBindings } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { createNodeWebSocket } from '@hono/node-ws'
import type { WSContext } from 'hono/ws'
import type { Protocol } from './cdp-types.js'
import type { CDPCommand, CDPResponseBase, CDPEventBase, CDPEventFor, RelayServerEvents } from './cdp-types.js'
import type {
  ExtensionMessage,
  ExtensionEventMessage,
  UpdateTabGroupResult,
  CloseTabsForKeyResult,
} from './protocol.js'
import {
  DEFAULT_TAB_GROUP_TITLE,
  REMOVED_GHOST_BROWSER_RESULT,
  REMOTE_TAB_GROUP_TITLE,
  TAB_ASSIGNMENT_CAPABILITY,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
} from './protocol.js'
import pc from 'picocolors'
import util from 'node:util'

// Prevent Buffers from dumping hex bytes in util.inspect output.
Buffer.prototype[util.inspect.custom] = function () {
  return `<Buffer ${this.length} bytes>`
}

import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { VERSION, EXTENSION_IDS } from './utils.js'
import { createCdpLogger, type CdpLogEntry, type CdpLogger } from './cdp-log.js'
import { appendSessionToWsUrl } from './chrome-discovery.js'
import * as relayState from './relay-state.js'
import { createHumanInput, isPacedInput, shouldHumanizeInput } from './human-input.js'
import { getRemoteExtensionMethodRejection, shouldDropRemoteTunnelFrame, type RemoteHelloMessage } from './remote-control.js'
import { recordExecute, trackEvent, type SessionKind } from './telemetry.js'
import type { ExecutorManager } from './executor.js'
import {
  ExecutionRuns,
  createExecutionId,
  executionStatus,
  getExecutionRelayId,
  isExecutionId,
  sameExecutionTarget,
  type ExecutionRun,
} from './execution-runs.js'
import {
  EXECUTION_BADGE_CAPABILITY,
  type CancelExecutionMessage,
  type ExecutionBadgeMessage,
} from './execution-protocol.js'

import {
  DEFAULT_EXTENSION_TIMEOUTS,
  DROPPED_CDP_EVENTS,
  HIDE_UI_FOR_SCREENSHOT,
  NOISY_LOG_EVENTS,
  SHOW_UI_AFTER_SCREENSHOT,
  TEXT_LOG_SKIPPED_EVENTS,
  defaultSessionCounterPath,
  isRestrictedTarget,
  normalizeSessionId,
} from './relay/constants.js'
import {
  createAuthMiddleware,
  isOurExtensionOrigin,
  isTokenEqual as isTokenEqualWithExpected,
  registerDiscoveryAndStatusRoutes,
  registerMcpLogRoute,
  type RelayAppEnv,
} from './relay/http-security.js'
import { createRemoteDialer } from './relay/remote-dialer.js'
import { createRelayVirtualization } from './relay/virtualization.js'
import { createRelaySessionStore } from './relay/session-store.js'
import { registerRecorderRoutes } from './relay/recorder-routes.js'
import { PLAYWRITER_WORLD_NAME } from './cdp-session.js'

export { defaultSessionCounterPath }

export type RelayServer = {
  close(): Promise<void>
  on<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]): void
  off<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]): void
}

export async function startPlayWriterCDPRelayServer({
  port = getRelayPort(),
  host = '127.0.0.1',
  token,
  logger,
  cdpLogger,
  sessionCounterFile,
  onDrained,
  extensionTimeouts,
  diagnostics,
}: {
  port?: number
  host?: string
  token?: string
  diagnostics?: DiagnosticRecorder
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
  cdpLogger?: CdpLogger
  /** Where the next session id is saved, so ids are never reused across relay restarts. Omit to start at 1 */
  sessionCounterFile?: string
  /** Called when a `/cli/drain` request finished waiting for running executes. Daemons exit the process here. Default: close the server */
  onDrained?: () => void
  /** Timeouts for commands forwarded to the extension, in ms. Tests pass short values */
  extensionTimeouts?: Partial<typeof DEFAULT_EXTENSION_TIMEOUTS>
} = {}): Promise<RelayServer> {
  const labels = new Map<string, ExtensionLabel>()
  const labelKey = diagnostics ? crypto.randomBytes(32) : undefined
  let stopping = false
  const timeouts = { ...DEFAULT_EXTENSION_TIMEOUTS, ...extensionTimeouts }
  const humanInput = createHumanInput({ log: (message) => logger?.log(message) })
  const emitter = new EventEmitter()
  // Lets a client tell this relay apart from one that replaced it on the same port. Also part of tab ownership keys.
  const relayInstanceId = crypto.randomUUID()
  const store = relayState.createRelayStore()
  // A dedicated recorder client sees only the tab explicitly selected in Chrome and its frames/workers.
  const scopedRecorderClients = new Map<string, { extensionKey: string; targetId: string; recordingId?: string }>()

  const resolvedCdpLogger = cdpLogger || createCdpLogger()
  const logCdpJson = (entry: CdpLogEntry) => {
    resolvedCdpLogger.log(entry)
  }

  /**
   * Resolve an extension by ID, stableKey, or fallback.
   * Returns the unified ExtensionEntry which includes both state and I/O.
   */
  const getExtensionConnection = (
    extensionId?: string | null,
    options: { allowFallback?: boolean } = {},
  ): relayState.ExtensionEntry | null => {
    const currentRelayState = store.getState()
    const { extensions } = currentRelayState
    const localExtensions = relayState.getLocalExtensions(currentRelayState)

    if (extensionId) {
      const direct = extensions.get(extensionId)
      if (direct?.ws) {
        return direct
      }
      // Try stableKey lookup.
      const byKey = relayState.findExtensionByStableKey(currentRelayState, extensionId)
      if (byKey) {
        const candidates = Array.from(extensions.values())
          .filter((ext) => ext.stableKey === byKey.stableKey)
          .reverse()
        for (const candidate of candidates) {
          if (candidate.ws) {
            return candidate
          }
        }
      }
      return null
    }

    if (!options.allowFallback) {
      return null
    }

    // Single extension — use it directly
    if (localExtensions.length === 1) {
      const [extension] = localExtensions
      if (extension.ws) {
        return extension
      }
    }

    // Multiple extensions — auto-select if exactly one has active targets.
    // This handles the common case of multiple Chrome profiles with the extension
    // installed, where only one profile has playwriter-enabled tabs. (#52)
    if (localExtensions.length > 1) {
      const activeExtensions = localExtensions.filter((ext) => {
        return ext.connectedTargets.size > 0
      })
      if (activeExtensions.length === 1 && activeExtensions[0].ws) {
        return activeExtensions[0]
      }
    }

    return null
  }

  const getPageTargetForFrameId = ({
    extensionState,
    frameId,
  }: {
    extensionState: relayState.ExtensionEntry
    frameId: string
  }): relayState.ConnectedTarget | undefined => {
    return Array.from(extensionState.connectedTargets.values()).find((target) => {
      return target.targetInfo.type === 'page' && target.frameIds.has(frameId)
    })
  }

  const startExtensionPing = (extensionId: string): void => {
    const ext = store.getState().extensions.get(extensionId)
    if (!ext) {
      return
    }
    if (ext.pingInterval) {
      clearInterval(ext.pingInterval)
    }

    const pingInterval = setInterval(() => {
      const ws = store.getState().extensions.get(extensionId)?.ws
      if (!ws) {
        return
      }
      // Remote tunnels: Cloudflare answers protocol pings without waking the
      // Durable Object. A JSON ping every 5s kept every tunnel DO awake 24/7.
      if (ws.ping) {
        ws.ping()
        return
      }
      // Local: the extension service worker needs a real message to stay alive.
      ws.send(JSON.stringify({ method: 'ping' }))
    }, 5000)

    store.setState((s) => relayState.updateExtensionIO(s, { extensionId, pingInterval }))
  }

  const stopExtensionPing = (extensionId: string): void => {
    const ext = store.getState().extensions.get(extensionId)
    if (!ext || !ext.pingInterval) {
      return
    }
    clearInterval(ext.pingInterval)
    store.setState((s) => relayState.updateExtensionIO(s, { extensionId, pingInterval: null }))
  }

  function logCdpMessage({
    direction,
    clientId,
    method,
    sessionId,
    params,
    id,
    source,
  }: {
    direction: 'to-playwright' | 'from-playwright' | 'from-extension'
    clientId?: string
    method: string
    sessionId?: string
    params?: any
    id?: number
    source?: 'extension' | 'server'
  }) {
    if (NOISY_LOG_EVENTS.has(method) || TEXT_LOG_SKIPPED_EVENTS.has(method)) {
      return
    }

    const details: string[] = []

    if (id !== undefined) {
      details.push(`id=${id}`)
    }

    if (sessionId) {
      details.push(`sessionId=${sessionId}`)
    }

    if (params) {
      if (params.targetId) {
        details.push(`targetId=${params.targetId}`)
      }
      if (params.targetInfo?.targetId) {
        details.push(`targetId=${params.targetInfo.targetId}`)
      }
      if (params.sessionId && params.sessionId !== sessionId) {
        details.push(`sessionId=${params.sessionId}`)
      }
    }

    const detailsStr = details.length > 0 ? ` ${pc.gray(details.join(', '))}` : ''

    if (direction === 'from-playwright') {
      const clientLabel = clientId ? pc.blue(`[${clientId}]`) : ''
      logger?.log(pc.cyan('← Playwright'), clientLabel + ':', method + detailsStr)
    } else if (direction === 'from-extension') {
      logger?.log(pc.yellow('← Extension:'), method + detailsStr)
    } else if (direction === 'to-playwright') {
      const color = source === 'server' ? pc.magenta : pc.green
      const sourceLabel = source === 'server' ? pc.gray(' (server-generated)') : ''
      const clientLabel = clientId ? pc.blue(`[${clientId}]`) : pc.blue('[ALL]')
      logger?.log(color('→ Playwright'), clientLabel + ':', method + detailsStr + sourceLabel)
    }
  }

  /**
   * Sessions each client has been told about. The extension's own attachedToTarget goes to all clients while a
   * client's setAutoAttach replays the known ones: a frame or worker that attached in between reached that
   * client twice, and Playwright then answered the first session's calls on a second one ("Assertion error").
   */
  const announcedSessions = new WeakMap<object, Set<string>>()

  function sendToPlaywright({
    message,
    clientId,
    source = 'extension',
    extensionId,
    targetSessionId,
  }: {
    message: CDPResponseBase | CDPEventBase
    clientId?: string
    source?: 'extension' | 'server'
    extensionId?: string | null
    targetSessionId?: string
  }) {
    const messageToSend = source === 'server' && 'method' in message ? { ...message, __serverGenerated: true } : message

    // Noisy events are skipped here too: serializing each one for cdp.jsonl doubles the work per event.
    const eventMethod = 'method' in message ? message.method : undefined
    if (!eventMethod || !NOISY_LOG_EVENTS.has(eventMethod)) {
      logCdpJson({
        timestamp: new Date().toISOString(),
        direction: 'to-playwright',
        clientId,
        source,
        message: messageToSend,
      })
    }

    if ('method' in message) {
      logCdpMessage({
        direction: 'to-playwright',
        clientId,
        method: message.method,
        sessionId: 'sessionId' in message ? message.sessionId : undefined,
        params: 'params' in message ? message.params : undefined,
        source,
      })
    }

    let messageStr: string | undefined

    // Helper to safely send to a WebSocket, catching errors from closing connections.
    // When a Playwright client closes its WebSocket, there's a race window where:
    // 1. Playwright's _onClose runs (clears callbacks map)
    // 2. We might still have messages in flight or try to send
    // This can cause "Assertion error" in Playwright's crConnection.js if a response
    // arrives after callbacks were cleared. We wrap in try-catch to handle this gracefully.
    const isScreencastFrame = eventMethod === 'Page.screencastFrame'
    const safeSend = (client: relayState.PlaywrightClient) => {
      const sessionEvent = eventMethod === 'Target.attachedToTarget' || eventMethod === 'Target.detachedFromTarget'
      const announcedId = sessionEvent ? (message as { params?: { sessionId?: string } }).params?.sessionId : undefined
      if (announcedId) {
        let announced = announcedSessions.get(client.ws)
        if (!announced) announcedSessions.set(client.ws, (announced = new Set()))
        const parentId = (message as { sessionId?: string }).sessionId
        if (eventMethod === 'Target.detachedFromTarget') {
          announced.delete(announcedId)
        } else if (parentId && !announced.has(parentId)) {
          // Under a parent this client has not been told about: Playwright drops it, and the replay that
          // follows the parent is the one it takes. Send it as before, but do not count it.
        } else if (announced.has(announcedId)) {
          logger?.log(pc.gray(`[Relay] Skipped a second attachedToTarget for ${announcedId} to client ${client.id}`))
          return
        } else {
          announced.add(announcedId)
        }
      }
      // A client that reads slower than Chrome produces frames would grow relay memory without bound.
      // The extension already acknowledged the frame, so dropping it only lowers that client's frame rate.
      const bufferedAmount = (client.ws.raw as { bufferedAmount?: number } | undefined)?.bufferedAmount ?? 0
      if (shouldDropRemoteTunnelFrame({ bufferedAmount, isScreencastFrame })) {
        return
      }
      try {
        messageStr ??= JSON.stringify(messageToSend)
        client.ws.send(messageStr)
      } catch (e) {
        // WebSocket might be closing/closed - this is expected during disconnect
        logger?.log(pc.gray(`[Relay] Skipped sending to closing client ${client.id}: ${(e as Error).message}`))
      }
    }

    if (clientId) {
      const client = store.getState().playwrightClients.get(clientId)
      if (client) {
        safeSend(client)
      }
    } else {
      const { playwrightClients, extensions } = store.getState()
      if (playwrightClients.size === 0) {
        return
      }
      const sharedTargets = extensionId ? extensions.get(extensionId)?.connectedTargets : undefined
      const sharedTarget = sharedTargets
        ? targetSessionId
          ? sharedTargets.get(targetSessionId)
          : 'method' in message
            ? findEventTarget({ message, connectedTargets: sharedTargets })
            : undefined
        : undefined
      for (const client of playwrightClients.values()) {
        if (extensionId && client.extensionId !== extensionId) {
          continue
        }
        const target = extensionId
          ? sharedTarget
          : (() => {
              const connectedTargets = client.extensionId ? extensions.get(client.extensionId)?.connectedTargets : undefined
              return targetSessionId
                ? connectedTargets?.get(targetSessionId)
                : 'method' in message && connectedTargets
                  ? findEventTarget({ message, connectedTargets })
                  : undefined
            })()
        if (target && !canClientSeeTarget({ client, target })) {
          continue
        }
        safeSend(client)
      }
    }
  }

  // chrome.debugger has no browser-level Target discovery, so emit what Chrome sends on navigation.
  // CDP clients like browser-use track page URLs only from this event.
  function sendTargetInfoChanged({ extensionId, sessionId }: { extensionId: string; sessionId: string }) {
    const target = store.getState().extensions.get(extensionId)?.connectedTargets.get(sessionId)
    if (!target) {
      return
    }
    sendToPlaywright({
      message: { method: 'Target.targetInfoChanged', params: { targetInfo: target.targetInfo } },
      source: 'server',
      extensionId,
    })
  }

  // The tab an event belongs to: its session, or for root Target.* events the target in params.
  // Undefined for workers, detached targets and browser events, which go to every client.
  function findEventTarget({
    message,
    connectedTargets,
  }: {
    message: CDPEventBase
    connectedTargets: Map<string, relayState.ConnectedTarget>
  }): relayState.ConnectedTarget | undefined {
    const params = message.params as { sessionId?: string; targetId?: string; targetInfo?: { targetId?: string } } | undefined
    const sessionId = message.sessionId ?? params?.sessionId
    if (sessionId) {
      return connectedTargets.get(sessionId)
    }
    const targetId = params?.targetInfo?.targetId ?? params?.targetId
    if (!targetId) {
      return undefined
    }
    return Array.from(connectedTargets.values()).find((target) => {
      return target.targetId === targetId
    })
  }

  // A tab a live session created is visible only to that session's clients (plans/decisions/session-owned-tabs.md).
  // Toggled tabs, SDK tabs, tabs of deleted sessions or an older relay, and clients without a session (MCP) see everything.
  function canClientSeeTarget({
    client,
    target,
  }: {
    client: relayState.PlaywrightClient
    target: relayState.ConnectedTarget
  }): boolean {
    const recorder = scopedRecorderClients.get(client.id)
    if (recorder) {
      const extension = client.extensionId ? store.getState().extensions.get(client.extensionId) : undefined
      if (extension?.stableKey !== recorder.extensionKey) {
        return false
      }
      let ancestor: relayState.ConnectedTarget | undefined = target
      while (ancestor) {
        if (ancestor.targetId === recorder.targetId) {
          return true
        }
        ancestor = ancestor.parentSessionId ? extension.connectedTargets.get(ancestor.parentSessionId) : undefined
      }
      return false
    }
    const extension = client.extensionId ? store.getState().extensions.get(client.extensionId) : undefined
    if (extension) {
      const assignedSession = assignedTabSession(extension, target)
      if (assignedSession) return client.sessionId === assignedSession
    }
    if (!target.ownerKey || !client.sessionId || target.ownerKey === ownershipKey(client.sessionId)) {
      return true
    }
    const ownerSessionId = sessionForOwnerKey(target.ownerKey)
    return !ownerSessionId || sharedTabSessionIds.has(ownerSessionId) ||
      !(savedSessions.has(ownerSessionId) || getCurrentExecutorManager()?.getSession(ownerSessionId))
  }

  type ForwardCdpParams = {
    method: string
    sessionId?: string
    params?: unknown
  }

  function getForwardCdpParams(value: unknown): ForwardCdpParams | undefined {
    if (!value || typeof value !== 'object') {
      return undefined
    }
    const record = value as { method?: unknown; sessionId?: unknown; params?: unknown }
    if (typeof record.method !== 'string') {
      return undefined
    }
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
    return { method: record.method, sessionId, params: record.params }
  }

  async function sendToExtension({
    extensionId,
    method,
    params,
    timeout = timeouts.command,
  }: {
    extensionId?: string | null
    method: string
    params?: unknown
    timeout?: number
  }): Promise<unknown> {
    const conn = getExtensionConnection(extensionId)
    const forwardCdpParams = method === 'forwardCDPCommand' ? getForwardCdpParams(params) : undefined
    const command = method === 'forwardCDPCommand' ? forwardCdpParams?.method ?? 'unknown' : method
    const recordFailure = (outcome: 'failed' | 'timeout' | 'disconnected', ms?: number, code?: unknown) => {
      diagnostics?.('extension.command', outcome, ms, conn ? labels.get(conn.id) : undefined,
        extensionCommandDiagnosticFields(command, code),
      )
    }
    if (!conn) {
      recordFailure('disconnected')
      throw new Error('Extension not connected')
    }
    const resolvedExtensionId = conn.id

    let id = 0
    store.setState((s) => {
      const ext = s.extensions.get(resolvedExtensionId)
      if (!ext) {
        return s
      }
      id = ext.messageId + 1
      const newExtensions = new Map(s.extensions)
      newExtensions.set(resolvedExtensionId, { ...ext, messageId: id })
      return { ...s, extensions: newExtensions }
    })

    if (!id) {
      recordFailure('disconnected')
      throw new Error('Extension not connected')
    }

    const message = { id, method, params }

    if (forwardCdpParams) {
      logCdpJson({
        timestamp: new Date().toISOString(),
        direction: 'to-extension',
        message: {
          method: forwardCdpParams.method,
          sessionId: forwardCdpParams.sessionId,
          params: forwardCdpParams.params,
        },
      })
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        recordFailure('timeout', timeout, 'timeout')
        reject(new Error(`Extension request timeout after ${timeout}ms: ${method}`))
      }, timeout)

      const pendingRequest: relayState.ExtensionPendingRequest = {
        resolve: (result) => {
          clearTimeout(timeoutId)
          resolve(result)
        },
        reject: (error, outcome, code) => {
          clearTimeout(timeoutId)
          recordFailure(outcome, undefined, code)
          reject(error)
        },
      }

      store.setState((s) =>
        relayState.addExtensionPendingRequest(s, {
          extensionId: resolvedExtensionId,
          requestId: id,
          pendingRequest,
        }),
      )

      const latestExt = store.getState().extensions.get(resolvedExtensionId)
      if (!latestExt?.ws) {
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        pendingRequest.reject(new Error('Extension not connected'), 'disconnected')
        return
      }

      try {
        latestExt.ws.send(JSON.stringify(message))
      } catch (error) {
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        const sendError = error instanceof Error ? error : new Error(String(error))
        pendingRequest.reject(new Error(`Extension send failed: ${method}`, { cause: sendError }), 'disconnected')
      }
    })
  }

  function getPageTargetSessionIds({ extensionId }: { extensionId: string }): string[] {
    const extensionState = store.getState().extensions.get(extensionId)
    if (!extensionState) {
      return []
    }
    return Array.from(extensionState.connectedTargets.values())
      .filter((target) => {
        return target.targetInfo.type === 'page'
      })
      .map((target) => {
        return target.sessionId
      })
  }

  function maybeEmitBrowserDownloadCompatEvent({
    method,
    params,
    extensionId,
    sessionId,
  }: {
    method: string
    params: unknown
    extensionId: string
    sessionId?: string
  }): void {
    const browserEventMethod =
      method === 'Page.downloadWillBegin'
        ? 'Browser.downloadWillBegin'
        : method === 'Page.downloadProgress'
          ? 'Browser.downloadProgress'
          : null
    if (!browserEventMethod) {
      return
    }
    sendToPlaywright({
      message: {
        method: browserEventMethod,
        params,
      } as CDPEventBase,
      source: 'server',
      extensionId,
      targetSessionId: sessionId,
    })
  }

  const {
    extensionDownloadBehavior,
    screencasts,
    nativeRecordings,
    runtimes,
    focusedTabs,
    persistentFocus,
    executingSessions,
    screenshotQueues,
    applyDownloadBehaviorToTargets,
    applyScreencast,
    releaseClientRecordings,
    releaseClientScreencasts,
    focusTab,
    startSessionExecute,
    endSessionExecute,
    releaseClientRuntimes,
    trackRuntimeEvent,
    forgetExtensionRuntimes,
    enableRuntime,
  } = createRelayVirtualization({
    sendToExtension,
    getPageTargetSessionIds,
    emitter,
    logger,
  })

  async function routeCdpCommand({
    extensionId,
    method,
    params,
    sessionId,
    source,
    clientId,
  }: {
    extensionId: string | null
    method: CDPCommand['method'] | (string & {})
    params: CDPCommand['params']
    sessionId?: CDPCommand['sessionId']
    source?: CDPCommand['source']
    /** Playwright client that sent this command — used to resolve its session's tab group */
    clientId?: string
  }) {
    const conn = getExtensionConnection(extensionId)
    const connectedTargets = conn?.connectedTargets || new Map<string, relayState.ConnectedTarget>()
    const resolvedExtensionId = conn?.id || extensionId
    const client = clientId ? store.getState().playwrightClients.get(clientId) : undefined
    const clientTabGroup = client?.tabGroup
    const clientSessionKey = client?.sessionId ? ownershipKey(client.sessionId) : undefined
    const clientTabGroupColor = client?.tabGroupColor
    const canSee = (target: relayState.ConnectedTarget) => {
      return !client || canClientSeeTarget({ client, target })
    }
    const visibleTargets = () => {
      return Array.from(connectedTargets.values()).filter(canSee)
    }
    const targetParams = params as { targetId?: string; sessionId?: string } | undefined
    const commandTargetId = targetParams?.targetId
    const commandSessionId = targetParams?.sessionId ?? sessionId
    const commandTarget = commandSessionId
      ? connectedTargets.get(commandSessionId)
      : typeof commandTargetId === 'string'
        ? Array.from(connectedTargets.values()).find((target) => {
            return target.targetId === commandTargetId
          })
        : undefined
    if (commandTarget && !canSee(commandTarget)) {
      throw new Error(`Tab ${commandTarget.targetId} belongs to another Better Playwriter session`)
    }
    const run = client?.sessionId ? executionRuns.current(client.sessionId) : undefined
    if (
      run &&
      !run.waiting &&
      conn?.capabilities.has(EXECUTION_BADGE_CAPABILITY) &&
      commandTarget?.targetInfo.type === 'page'
    ) {
      setExecutionTarget(run, {
        extensionKey: conn.stableKey,
        targetId: commandTarget.targetId,
      })
    }
    // CLI sessions: the relay owns focus emulation, so drop Playwright's own setting
    const focusSessionId = client?.sessionId && !sharedTabSessionIds.has(client.sessionId) ? client.sessionId : undefined
    if (!focusSessionId && clientId && resolvedExtensionId && commandTarget && method === 'Emulation.setFocusEmulationEnabled') {
      const key = `${resolvedExtensionId}\0${commandTarget.sessionId}`
      const holders = persistentFocus.get(key) ?? new Set<string>()
      if ((params as { enabled?: boolean } | undefined)?.enabled) {
        persistentFocus.set(key, holders.add(clientId))
      } else {
        holders.delete(clientId)
        if (holders.size === 0) persistentFocus.delete(key)
      }
    }
    if (focusSessionId && resolvedExtensionId && commandTarget?.targetInfo.type === 'page') {
      if (method === 'Emulation.setFocusEmulationEnabled') {
        return {}
      }
      // Closing needs no focus, and a crashed tab never answers the focus command
      if (executingSessions.has(focusSessionId) && method !== 'Target.closeTarget') {
        await focusTab({ extensionId: resolvedExtensionId, tabSessionId: commandTarget.sessionId, cliSessionId: focusSessionId })
      }
    }
    switch (method) {
      case 'Browser.getVersion': {
        return {
          protocolVersion: '1.3',
          product: 'Chrome/Extension-Bridge',
          revision: '1.0.0',
          userAgent: 'CDP-Bridge-Server/1.0.0',
          jsVersion: 'V8',
        } satisfies Protocol.Browser.GetVersionResponse
      }

      case 'Browser.setDownloadBehavior': {
        const downloadBehaviorParams = params as Protocol.Browser.SetDownloadBehaviorRequest | undefined
        if (!downloadBehaviorParams?.behavior) {
          throw new Error('behavior is required for Browser.setDownloadBehavior')
        }
        if (resolvedExtensionId) {
          extensionDownloadBehavior.set(resolvedExtensionId, downloadBehaviorParams)
          await applyDownloadBehaviorToTargets({
            extensionId: resolvedExtensionId,
            behavior: downloadBehaviorParams,
            source,
          })
        }
        return {}
      }

      // Target.setAutoAttach is a CDP command Playwright sends on first connection.
      // The relay never auto-creates a tab here: clients with zero tabs get an
      // empty default context and open tabs themselves via Target.createTarget.
      case 'Target.setAutoAttach': {
        if (sessionId) {
          break
        }
        if (clientId && scopedRecorderClients.has(clientId)) {
          return {}
        }
        // Forward auto-attach so Chrome emits iframe Target.attachedToTarget events.
        // Playwright relies on these (with parentFrameId) when reconnecting over CDP.
        await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
        return {}
      }

      case 'Target.setDiscoverTargets': {
        return {}
      }

      case 'Target.attachToTarget': {
        const attachParams = params as Protocol.Target.AttachToTargetRequest
        if (!attachParams?.targetId) {
          throw new Error('targetId is required for Target.attachToTarget')
        }

        for (const target of visibleTargets()) {
          if (target.targetId === attachParams.targetId) {
            return { sessionId: target.sessionId } satisfies Protocol.Target.AttachToTargetResponse
          }
        }

        throw new Error(`Target ${attachParams.targetId} not found in connected targets`)
      }

      case 'Target.getTargetInfo': {
        const infoReqParams = params as Protocol.Target.GetTargetInfoRequest | undefined
        const targetId = infoReqParams?.targetId

        if (targetId) {
          for (const target of visibleTargets()) {
            if (target.targetId === targetId) {
              return { targetInfo: target.targetInfo }
            }
          }
          throw new Error(`Target not found: ${targetId}`)
        }

        if (sessionId) {
          const target = connectedTargets.get(sessionId)
          if (target) {
            return { targetInfo: target.targetInfo }
          }
          throw new Error(`Target session not found: ${sessionId}`)
        }

        // Playwright uses an identity-free request as a synchronization barrier
        // after Target.setAutoAttach, so it still needs any current root target.
        const firstTarget = visibleTargets()[0]
        return { targetInfo: firstTarget?.targetInfo }
      }

      case 'Target.getTargets': {
        return {
          targetInfos: visibleTargets()
            .filter((t) => !isRestrictedTarget(t.targetInfo))
            .map((t) => ({
              ...t.targetInfo,
              attached: true,
            })),
        }
      }

      case 'Target.createTarget': {
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: {
            method,
            params,
            source,
            tabGroup: clientTabGroup,
            tabGroupKey: clientSessionKey,
            tabGroupColor: clientTabGroupColor,
          },
        })
      }

      case 'Target.closeTarget': {
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
      }

      // Playwright reads and writes context cookies on the browser target (context.cookies(),
      // context.addCookies(), route.fetch()). chrome.debugger cannot reach the browser target,
      // so run the Network equivalent on any tab: one cookie store is shared by the whole profile.
      // Works with every extension version, it only forwards Network commands (issue #66).
      case 'Storage.getCookies':
      case 'Storage.setCookies': {
        // Remote control keeps the original method, so the extension rejects it
        if (sessionId || (conn && relayState.isRemoteExtension(conn))) {
          break
        }
        const tab = Array.from(connectedTargets.values()).find((target) => {
          return target.targetInfo.type === 'page' && !isRestrictedTarget(target.targetInfo)
        })
        if (!tab) {
          throw new Error(`${method} needs an open page in this browser. Create one with context.newPage() first.`)
        }
        const cookieParams = params as Protocol.Storage.SetCookiesRequest | undefined
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params:
            method === 'Storage.getCookies'
              ? { sessionId: tab.sessionId, method: 'Network.getAllCookies', params: {}, source }
              : { sessionId: tab.sessionId, method: 'Network.setCookies', params: { cookies: cookieParams?.cookies || [] }, source },
        })
      }

      case 'Storage.clearCookies': {
        if (sessionId) {
          break
        }
        throw new Error(
          'context.clearCookies() is not supported: in the user browser it deletes cookies for every site in the profile. Delete cookies by name with Network.deleteCookies on a page CDP session.',
        )
      }

      case 'Network.clearBrowserCookies': {
        if (conn && relayState.isRemoteExtension(conn)) {
          break
        }
        throw new Error(
          'Network.clearBrowserCookies is not supported: in the user browser it deletes cookies for every site in the profile. Delete cookies by name with Network.deleteCookies instead.',
        )
      }

      case 'Network.clearBrowserCache': {
        if (conn && relayState.isRemoteExtension(conn)) {
          break
        }
        throw new Error(
          'Network.clearBrowserCache is not supported: in the user browser it clears the browser cache for the whole profile.',
        )
      }

      case 'ghost-browser': {
        if (conn && relayState.isRemoteExtension(conn)) {
          throw new Error(getRemoteExtensionMethodRejection(method)!)
        }
        return REMOVED_GHOST_BROWSER_RESULT
      }

      case 'Page.captureScreenshot': {
        // Hide playwriter UI, scrollbars and caret during the capture (4 blocking round trips). An adopted
        // stylesheet set from a playwriter isolated world: page scripts see no calls, nodes or attribute changes.
        const sendCommand = (cdpMethod: string, cdpParams?: object) => {
          return sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method: cdpMethod, params: cdpParams, source },
          })
        }
        const capture = async () => {
          const frameId = sessionId ? connectedTargets.get(sessionId)?.targetInfo.targetId : undefined
          const world = frameId
            ? ((await sendCommand('Page.createIsolatedWorld', { frameId, worldName: PLAYWRITER_WORLD_NAME }).catch(
                () => undefined,
              )) as Protocol.Page.CreateIsolatedWorldResponse | undefined)
            : undefined
          const evaluateInWorld = async (expression: string) => {
            if (world?.executionContextId === undefined) {
              return
            }
            await sendCommand('Runtime.evaluate', { expression, contextId: world.executionContextId })
          }
          try {
            await evaluateInWorld(HIDE_UI_FOR_SCREENSHOT).catch(() => {})
            return await sendCommand(method, params)
          } finally {
            // Also after a failed capture, so the page UI is not left hidden. A cleanup error must not replace the result.
            await evaluateInWorld(SHOW_UI_AFTER_SCREENSHOT).catch(() => {})
          }
        }
        const screenshotKey = `${resolvedExtensionId}\0${sessionId ?? ''}`
        const previous = screenshotQueues.get(screenshotKey) ?? Promise.resolve()
        const run = previous.then(capture, capture)
        const settled = run.then(
          () => undefined,
          () => undefined,
        )
        screenshotQueues.set(screenshotKey, settled)
        void settled.finally(() => {
          if (screenshotQueues.get(screenshotKey) === settled) {
            screenshotQueues.delete(screenshotKey)
          }
        })
        return await run
      }

      case 'Page.startScreencast':
      case 'Page.stopScreencast': {
        if (!sessionId || !clientId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const entry = screencasts.get(key) || { extensionId: resolvedExtensionId, sessionId, clients: new Map() }
        screencasts.set(key, entry)
        if (method === 'Page.startScreencast') {
          entry.clients.set(clientId, (params || {}) as Protocol.Page.StartScreencastRequest)
        } else {
          entry.clients.delete(clientId)
        }
        try {
          await applyScreencast({ extensionId: resolvedExtensionId, sessionId, source })
        } catch (error) {
          if (method === 'Page.startScreencast') {
            entry.clients.delete(clientId)
          }
          if (method === 'Page.startScreencast' && nativeRecordings.has(key)) {
            throw new Error(
              'This tab is being recorded with recording.start. Screencast (live view, skill recorder frames, stream) works again after the recording stops.',
              { cause: error },
            )
          }
          throw error
        }
        return {}
      }

      case 'Page.startScreenRecording':
      case 'Page.stopScreenRecording': {
        if (!sessionId || !clientId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const forward = () => {
          return sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method, params, source },
          }) as Promise<{ stream?: string }>
        }
        if (method === 'Page.stopScreenRecording') {
          // Also on error: "No active screen recording" means nothing is left to release
          return await forward().finally(() => {
            nativeRecordings.delete(key)
          })
        }
        const result = await forward()
        if (result?.stream) {
          nativeRecordings.set(key, { extensionId: resolvedExtensionId, sessionId, clientId, stream: result.stream })
          // The client disconnected while Chrome was starting: release now, no later onClose comes
          if (!store.getState().playwrightClients.has(clientId)) {
            releaseClientRecordings(clientId)
          }
        }
        return result
      }

      case 'Runtime.enable': {
        if (!sessionId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const runtime = runtimes.get(key)
        if (runtime && clientId) {
          runtime.holders.add(clientId)
          await runtime.enabled
          // Round trip on the same session first: Chrome answers in order, so this client's
          // earlier commands (Page.getFrameTree) are answered before the contexts arrive.
          // Playwright drops contexts of frames it does not know yet.
          await sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method: 'Runtime.getIsolateId', params: {}, source },
          }).catch(() => {})
          // Replay to this client only. Re-enabling would re-emit contexts to every client.
          for (const context of runtime.contexts.values()) {
            sendToPlaywright({
              message: { sessionId, method: 'Runtime.executionContextCreated', params: { context } },
              clientId,
              source: 'server',
            })
          }
          return {}
        }
        // Set before any event arrives, so the contexts of this enable are tracked
        const enabled = enableRuntime({ extensionId: resolvedExtensionId, sessionId, method, params, source })
        runtimes.set(key, { enabled, contexts: new Map(), holders: new Set(clientId ? [clientId] : []) })
        try {
          return await enabled
        } catch (error) {
          if (runtimes.get(key)?.enabled === enabled) {
            runtimes.delete(key)
          }
          throw error
        }
      }

      case 'Runtime.disable': {
        if (!sessionId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const runtime = runtimes.get(key)
        if (!runtime) {
          break
        }
        if (clientId) {
          runtime.holders.delete(clientId)
        }
        // Another client still needs Runtime (its contexts and console events). Keep it on.
        if (runtime.holders.size > 0) {
          return {}
        }
        runtimes.delete(key)
        break
      }
    }

    const awaitsPromise =
      (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') &&
      !!params &&
      typeof params === 'object' &&
      'awaitPromise' in params &&
      params.awaitPromise === true
    const forwardCommand = () =>
      sendToExtension({
        extensionId: resolvedExtensionId,
        method: 'forwardCDPCommand',
        params: { sessionId, method, params, source },
        timeout: awaitsPromise ? timeouts.awaitPromise : timeouts.command,
      })

    const input = { method, params }
    const result =
      sessionId &&
      resolvedExtensionId &&
      isPacedInput(input) &&
      shouldHumanizeInput({
        patchright: client?.patchright ?? false,
        humanInput: client?.sessionId ? humanInputBySession.get(client.sessionId) : undefined,
        headless: getExtensionConnection(resolvedExtensionId)?.info.headless,
      })
        ? await humanInput.runInput({
            extensionId: resolvedExtensionId,
            sessionId,
            input,
            root: connectedTargets.get(sessionId)?.targetInfo.type === 'page',
            send: (extraMethod, extraParams) => {
              return sendToExtension({
                extensionId: resolvedExtensionId,
                method: 'forwardCDPCommand',
                params: { sessionId, method: extraMethod, params: extraParams, source },
              })
            },
            forward: forwardCommand,
            onPacingError: (error) => {
              logger?.log(pc.yellow(`[HumanInput] ${method} pacing failed: ${String(error)}`))
            },
          })
        : await forwardCommand()
    if (method === 'DOM.getContentQuads' && sessionId && resolvedExtensionId) {
      const { quads } = result as Partial<Protocol.DOM.GetContentQuadsResponse>
      if (quads) {
        humanInput.rememberQuads({ extensionId: resolvedExtensionId, sessionId, quads })
      }
    }
    return result
  }

  const app = new Hono<RelayAppEnv>()
  if (diagnostics) {
    const routes = new Map<string, Parameters<DiagnosticRecorder>[0]>([
      ['/cli/execute', 'execute'], ['/cli/execute/identified', 'execute'], ['/cli/reset', 'session.reset'],
      ['/cli/sessions', 'session.list'], ['/cli/session/suggest', 'session.suggest'], ['/cli/session/new', 'session.new'],
      ['/cli/session/update', 'session.update'], ['/cli/session/prune', 'session.prune'], ['/cli/session/delete', 'session.delete'],
      ['/recorder/start', 'recorder.start'], ['/recorder/tab/start', 'recorder.start'], ['/recorder/status', 'recorder.status'],
      ['/recorder/stop', 'recorder.stop'], ['/recorder/tab/stop', 'recorder.stop'],
    ])
    app.use('*', async (c, next) => {
      const path = c.req.path
      const op = routes.get(path) ?? (path.startsWith('/cli/execute/status/') ? 'execute.status'
        : /^\/cli\/session\/[^/]+$/.test(path) && c.req.method === 'GET' ? 'session.get' : undefined)
      if (!op || c.req.method === 'OPTIONS') return next()
      const start = performance.now()
      await next()
      const outcome = c.get('diagnosticOutcome') ?? diagnosticHttpOutcome(c.res.status)
      const execute = c.get('diagnosticExecute')
      diagnostics(op, outcome, performance.now() - start, c.get('diagnosticExtension'), execute)
    })
  }

  // Global error handler — ensures server errors are logged, not silently swallowed
  app.onError((err, c) => {
    diagnostics?.('relay.fault', 'failed')
    logger?.error('Unhandled route error:', err)
    return c.json({ error: err.message }, 500)
  })

  // CORS middleware for HTTP endpoints.
  // Only our extension IDs may read responses via fetch/XHR. The toolbar
  // Record button does not fetch from the page; the service worker does.
  // WebSocket connections have their own separate origin validation.
  app.use(
    '*',
    cors({
      origin: (origin) => {
        return isOurExtensionOrigin(origin) ? origin : null
      },
      allowMethods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    }),
  )
  const {
    requireTokenWhenConfigured,
    hostValidationMiddleware,
    privilegedRouteMiddleware,
  } = createAuthMiddleware({ token, logger })

  const isTokenEqual = (candidate: string | null): boolean => isTokenEqualWithExpected(token, candidate)

  app.use('*', hostValidationMiddleware)

  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

  registerDiscoveryAndStatusRoutes(app, {
    host,
    port,
    relayInstanceId,
    getActiveExecutes: () => activeExecutes,
    store,
    getExtensionConnection,
    assignedTabSession: (extension, target) => assignedTabSession(extension, target),
    requireTokenWhenConfigured,
  })

  // Validate Origin header for WebSocket connections to prevent cross-origin attacks.
  // Browsers always send Origin header for WebSocket connections, but Node.js clients don't.
  // We only allow our specific extension IDs to prevent malicious websites or extensions
  // from connecting to the local WebSocket server.
  app.get(
    '/cdp/:clientId?',
    (c, next) => {
      const origin = c.req.header('origin')

      // Validate Origin header if present (Node.js clients don't send it)
      if (origin) {
        if (origin.startsWith('chrome-extension://')) {
          const extensionId = origin.replace('chrome-extension://', '')
          if (!EXTENSION_IDS.includes(extensionId)) {
            logger?.log(pc.red(`Rejecting /cdp WebSocket from unknown extension: ${extensionId}`))
            return c.text('Forbidden', 403)
          }
        } else {
          logger?.log(pc.red(`Rejecting /cdp WebSocket from origin: ${origin}`))
          return c.text('Forbidden', 403)
        }
      }

      if (token && !isTokenEqual(new URL(c.req.url, 'http://localhost').searchParams.get('token'))) {
        return c.text('Unauthorized', 401)
      }
      return next()
    },
    upgradeWebSocket((c) => {
      const clientId = c.req.param('clientId') || 'default'
      const url = new URL(c.req.url, 'http://localhost')
      const requestedExtensionId = url.searchParams.get('extensionId')
      const clientSessionId = url.searchParams.get('session') || undefined
      const clientTabGroup = normalizeTabGroupTitle(url.searchParams.get('tabGroup')) || undefined
      const clientTabGroupColor = normalizeTabGroupColor(url.searchParams.get('tabGroupColor')) || undefined
      const clientKind = url.searchParams.get('client')
      const clientPatchright = url.searchParams.get('patchright') === '1'
      // When extensionId is explicit, resolve directly. Otherwise use fallback which
      // handles single-extension and uniquely-active-extension cases (#52).
      const resolvedExtension = requestedExtensionId
        ? getExtensionConnection(requestedExtensionId)
        : getExtensionConnection(null, { allowFallback: true })
      const clientExtensionId = resolvedExtension?.id || null

      const getBoundExtensionIdForClient = (): string | null => {
        const client = store.getState().playwrightClients.get(clientId)
        return client?.extensionId || null
      }

      return {
        async onOpen(_event, ws) {
          if (store.getState().playwrightClients.has(clientId)) {
            logger?.log(pc.yellow(`Rejecting duplicate Playwright clientId: ${clientId}`))
            ws.close(4004, 'Duplicate Playwright clientId')
            return
          }

          if (!clientExtensionId) {
            const reason = requestedExtensionId
              ? `Unknown extensionId: ${requestedExtensionId}`
              : 'Multiple extensions connected. Specify extensionId.'
            logger?.log(pc.yellow(`Rejecting Playwright client ${clientId}: ${reason}`))
            ws.close(4003, reason)
            return
          }

          // Add client first so it can receive Target.attachedToTarget events
          store.setState((s) => {
            return relayState.addPlaywrightClient(s, {
              id: clientId,
              extensionId: clientExtensionId,
              ws,
              sessionId: clientSessionId,
              tabGroup: clientTabGroup,
              tabGroupColor: clientTabGroupColor,
              patchright: clientPatchright,
            })
          })
          const extensionConnection = getExtensionConnection(clientExtensionId)
          const targetCount = extensionConnection?.connectedTargets.size || 0
          logger?.log(
            pc.green(
              `Playwright client connected: ${clientId} (${store.getState().playwrightClients.size} total) (extension? ${!!extensionConnection}) (${targetCount} pages)`,
            ),
          )
          if (clientKind === 'mcp') {
            trackEvent('mcp_connected', {})
          }
        },

        async onMessage(event, ws) {
          let message: CDPCommand

          try {
            message = JSON.parse(event.data.toString())
          } catch {
            return
          }

          const { id, sessionId, method, params, source } = message

          logCdpJson({
            timestamp: new Date().toISOString(),
            direction: 'from-playwright',
            clientId,
            message,
          })

          logCdpMessage({
            direction: 'from-playwright',
            clientId,
            method,
            sessionId,
            id,
          })

          emitter.emit('cdp:command', { clientId, command: message })

          const boundExtensionId = getBoundExtensionIdForClient()
          const extensionConn = getExtensionConnection(boundExtensionId)
          if (!extensionConn) {
            sendToPlaywright({
              message: {
                id,
                sessionId,
                error: { message: 'Extension not connected' },
              },
              clientId,
            })
            return
          }

          try {
            const result = await routeCdpCommand({
              extensionId: extensionConn.id,
              method,
              params,
              sessionId,
              source,
              clientId,
            })
            if (method === 'Runtime.runIfWaitingForDebugger' && sessionId) {
              const target = store.getState().extensions.get(extensionConn.id)?.connectedTargets.get(sessionId)
              if (target?.workerScriptLoaded) {
                sendToPlaywright({ clientId, source: 'server', message: { sessionId, method: 'Inspector.workerScriptLoaded', params: {} } })
              }
            }

            // Replay workers, and scoped recorder frames, under the page before the command response.
            if (method === 'Target.setAutoAttach' && sessionId && params?.autoAttach) {
              const extension = store.getState().extensions.get(extensionConn.id)
              const client = store.getState().playwrightClients.get(clientId)
              for (const target of extension?.connectedTargets.values() ?? []) {
                if (target.targetInfo.type !== 'worker' && !scopedRecorderClients.has(clientId)) {
                  continue
                }
                if (target.parentSessionId !== sessionId || !client || !canClientSeeTarget({ client, target })) {
                  continue
                }
                sendToPlaywright({
                  clientId,
                  source: 'server',
                  message: {
                    sessionId,
                    method: 'Target.attachedToTarget',
                    params: { sessionId: target.sessionId, targetInfo: target.targetInfo, waitingForDebugger: false },
                  },
                })
              }
            }

            if (method === 'Target.setAutoAttach' && !sessionId) {
              // Re-read state after async routeCdpCommand — targets may have changed
              const freshExt = store.getState().extensions.get(extensionConn.id)
              const freshTargets = freshExt?.connectedTargets || new Map()
              const client = store.getState().playwrightClients.get(clientId)
              for (const target of freshTargets.values()) {
                // Skip restricted targets (extensions, chrome:// URLs, non-page types) and other sessions' tabs
                if (scopedRecorderClients.has(clientId) && target.parentSessionId) {
                  continue
                }
                if (isRestrictedTarget(target.targetInfo) || (client && !canClientSeeTarget({ client, target }))) {
                  continue
                }
                const attachedPayload = {
                  method: 'Target.attachedToTarget',
                  params: {
                    sessionId: target.sessionId,
                    targetInfo: {
                      ...target.targetInfo,
                      attached: true,
                    },
                    waitingForDebugger: false,
                  },
                } satisfies CDPEventFor<'Target.attachedToTarget'>
                if (!target.targetInfo.url) {
                  logger?.error(
                    pc.red('[Server] WARNING: Target.attachedToTarget sent with empty URL!'),
                    JSON.stringify(attachedPayload),
                  )
                }
                logger?.log(
                  pc.magenta('[Server] Target.attachedToTarget full payload:'),
                  JSON.stringify(attachedPayload),
                )
                sendToPlaywright({
                  message: attachedPayload,
                  clientId,
                  source: 'server',
                })
              }
            }

            if (method === 'Target.setDiscoverTargets' && params?.discover) {
              const freshExt2 = store.getState().extensions.get(extensionConn.id)
              const freshTargets2 = freshExt2?.connectedTargets || new Map()
              const client = store.getState().playwrightClients.get(clientId)
              for (const target of freshTargets2.values()) {
                // Skip restricted targets (extensions, chrome:// URLs, non-page types) and other sessions' tabs
                if (isRestrictedTarget(target.targetInfo) || (client && !canClientSeeTarget({ client, target }))) {
                  continue
                }
                const targetCreatedPayload = {
                  method: 'Target.targetCreated',
                  params: {
                    targetInfo: {
                      ...target.targetInfo,
                      attached: true,
                    },
                  },
                } satisfies CDPEventFor<'Target.targetCreated'>
                if (!target.targetInfo.url) {
                  logger?.error(
                    pc.red('[Server] WARNING: Target.targetCreated sent with empty URL!'),
                    JSON.stringify(targetCreatedPayload),
                  )
                }
                logger?.log(
                  pc.magenta('[Server] Target.targetCreated full payload:'),
                  JSON.stringify(targetCreatedPayload),
                )
                sendToPlaywright({
                  message: targetCreatedPayload,
                  clientId,
                  source: 'server',
                })
              }
            }

            if (method === 'Target.attachToTarget') {
              const attachResponse = result as Protocol.Target.AttachToTargetResponse | undefined
              const attachRequestParams = params
              if (attachResponse?.sessionId) {
                const freshExt3 = store.getState().extensions.get(extensionConn.id)
                const freshTargets3 = freshExt3?.connectedTargets || new Map()
                const target = Array.from(freshTargets3.values()).find((t) => {
                  return t.targetId === attachRequestParams?.targetId
                })
                if (target) {
                  const attachedPayload = {
                    method: 'Target.attachedToTarget',
                    params: {
                      sessionId: attachResponse.sessionId,
                      targetInfo: {
                        ...target.targetInfo,
                        attached: true,
                      },
                      waitingForDebugger: false,
                    },
                  } satisfies CDPEventFor<'Target.attachedToTarget'>
                  if (!target.targetInfo.url) {
                    logger?.error(
                      pc.red('[Server] WARNING: Target.attachedToTarget (from attachToTarget) sent with empty URL!'),
                      JSON.stringify(attachedPayload),
                    )
                  }
                  logger?.log(
                    pc.magenta('[Server] Target.attachedToTarget (from attachToTarget) payload:'),
                    JSON.stringify(attachedPayload),
                  )
                  sendToPlaywright({
                    message: attachedPayload,
                    clientId,
                    source: 'server',
                  })
                }
              }
            }

            const response: CDPResponseBase = { id, sessionId, result }
            sendToPlaywright({ message: response, clientId })
            emitter.emit('cdp:response', { clientId, response, command: message })
          } catch (e) {
            logger?.error('Error handling CDP command:', method, params, e)
            const errorResponse: CDPResponseBase = {
              id,
              sessionId,
              error: { message: (e as Error).message },
            }
            sendToPlaywright({ message: errorResponse, clientId })
            emitter.emit('cdp:response', { clientId, response: errorResponse, command: message })
          }
        },

        onClose() {
          scopedRecorderClients.delete(clientId)
          releaseClientScreencasts(clientId)
          releaseClientRecordings(clientId)
          releaseClientRuntimes(clientId)
          for (const [key, holders] of persistentFocus) {
            holders.delete(clientId)
            if (holders.size === 0) persistentFocus.delete(key)
          }
          store.setState((s) => relayState.removePlaywrightClient(s, { clientId }))
          logger?.log(pc.yellow(`Playwright client disconnected: ${clientId} (${store.getState().playwrightClients.size} remaining)`))
        },

        onError(event) {
          logger?.error(`Playwright WebSocket error [${clientId}]:`, event)
        },
      }
    }),
  )

  const getExtensionInfoFromRequest = (c: {
    req: { query: (name: string) => string | undefined }
  }): relayState.ExtensionInfo => {
    const browser = c.req.query('browser')
    const email = c.req.query('email')
    const id = c.req.query('id')
    const installId = c.req.query('installId')
    const version = c.req.query('v')
    const headless = c.req.query('headless')
    return {
      headless: headless === '1' ? true : undefined,
      browser: browser || undefined,
      email: email || undefined,
      id: id || undefined,
      installId: installId || undefined,
      version: version || undefined,
    }
  }

  const getExtensionCapabilitiesFromRequest = (c: {
    req: { query: (name: string) => string | undefined }
  }): string[] => {
    return (c.req.query('capabilities') || '')
      .split(',')
      .filter((capability) => {
        return Boolean(capability)
      })
  }

  app.get(
    '/extension',
    (c, next) => {
      // 1. Host Validation: The extension endpoint must ONLY be accessed from localhost.
      // This prevents attackers on the network from hijacking the browser session
      // even if the server is exposed via 0.0.0.0.
      const info = getConnInfo(c)
      const remoteAddress = info.remote.address
      const isLocalhost = remoteAddress === '127.0.0.1' || remoteAddress === '::1'

      if (!isLocalhost) {
        logger?.log(pc.red(`Rejecting /extension WebSocket from remote IP: ${remoteAddress}`))
        diagnostics?.('extension.open', 'forbidden')
        return c.text('Forbidden - Extension must be local', 403)
      }

      // 2. Origin Validation: Prevent browser-based attacks (CSRF).
      // Browsers cannot spoof the Origin header, so this ensures the connection
      // is coming from our specific Chrome Extension, not a malicious website.
      const origin = c.req.header('origin')
      if (!origin || !origin.startsWith('chrome-extension://')) {
        logger?.log(
          pc.red(`Rejecting /extension WebSocket: origin must be chrome-extension://, got: ${origin || 'none'}`),
        )
        diagnostics?.('extension.open', 'forbidden')
        return c.text('Forbidden', 403)
      }

      const extensionId = origin.replace('chrome-extension://', '')
      if (!EXTENSION_IDS.includes(extensionId)) {
        logger?.log(pc.red(`Rejecting /extension WebSocket from unknown extension: ${extensionId}`))
        diagnostics?.('extension.open', 'forbidden')
        return c.text('Forbidden', 403)
      }

      return next()
    },
    upgradeWebSocket((c) => {
      const incomingExtensionInfo = getExtensionInfoFromRequest(c)
      const incomingCapabilities = getExtensionCapabilitiesFromRequest(c)
      const connectionId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const handlers = createExtensionSocketHandlers({
        connectionId,
        initialInfo: incomingExtensionInfo,
        initialCapabilities: incomingCapabilities,
      })
      return {
        onOpen(_event, ws) {
          handlers.onOpen(ws)
        },
        async onMessage(event, ws) {
          await handlers.onMessage(event.data as string | ArrayBuffer | Buffer, ws)
        },
        onClose(event) {
          handlers.onClose(event)
        },
        onError(event) {
          diagnostics?.('extension.command', 'disconnected', undefined, labels.get(connectionId))
          logger?.error('Extension WebSocket error:', event)
        },
      }
    }),
  )

  // Shared handlers for extension connections. Used by the inbound /extension
  // WebSocket route and by outbound dials to remote-control tunnels: the relay
  // dials wss://playwriter.dev/tunnel/{id}/extension and the extension answers with
  // the exact same protocol — only the dial direction inverts.
  type ExtensionSocketHandlers = {
    onOpen(ws: relayState.ExtensionSocket): void
    onMessage(data: string | ArrayBuffer | Buffer, ws: relayState.ExtensionSocket): Promise<void> | void
    onClose(event: { code?: number; reason?: string }): void
  }

  function createExtensionSocketHandlers({
    connectionId,
    initialInfo,
    initialCapabilities = [],
    stableKeyOverride,
  }: {
    connectionId: string
    initialInfo: relayState.ExtensionInfo
    initialCapabilities?: string[]
    /** Remote dials pass a hashed `remote:` key so sessions survive reconnects without storing the secret. */
    stableKeyOverride?: string
  }): ExtensionSocketHandlers {
    let openedAt = 0
    let waitTimer: NodeJS.Timeout | undefined
    let ready = false
    return {
        onOpen(ws) {
          const stableKey = stableKeyOverride || relayState.buildStableExtensionKey(initialInfo, connectionId)

          // Check for existing connection with same stableKey and close it
          const existingExt = relayState.findExtensionByStableKey(store.getState(), stableKey)
          if (existingExt && existingExt.id !== connectionId) {
            logger?.log(pc.yellow(`Replacing extension connection for ${stableKey} (${existingExt.id} -> ${connectionId})`))
            if (existingExt.ws) {
              existingExt.ws.close(4001, 'Extension Replaced')
            }
          }

          // State transition: add extension with ws handle included.
          // Existing same-stableKey entry stays until old socket onClose.
          store.setState((s) => {
            return relayState.addExtension(s, {
              id: connectionId,
              info: initialInfo,
              stableKey,
              ws,
              capabilities: initialCapabilities,
            })
          })

          if (diagnostics && labelKey) {
            openedAt = performance.now()
            const label = { instance: crypto.createHmac('sha256', labelKey).update(stableKey).digest('hex').slice(0, 12),
              version: initialInfo.version }
            labels.set(connectionId, label)
            diagnostics('extension.open', 'ok', undefined, label)
            ready = store.getState().extensions.get(connectionId)?.inventoryReady === true
            if (ready) diagnostics('extension.ready', 'unconfirmed', undefined, label)
            else waitTimer = setTimeout(() => {
              if (!stopping) diagnostics('extension.wait', 'timeout', performance.now() - openedAt, label)
            }, 10_000).unref()
          }
          startExtensionPing(connectionId)
          logger?.log(`Extension connected (${connectionId})${initialInfo.headless ? ' (headless browser: fast input)' : ''}`)
          trackEvent('extension_connected', {
            browser: initialInfo.browser || 'unknown',
            extension_version: initialInfo.version || 'unknown',
          })
        },

        async onMessage(data, ws) {
          const ext = store.getState().extensions.get(connectionId)
          if (!ext) {
            ws.close(1000, 'Extension not registered')
            return
          }
          // Old extensions sent tab-capture chunks as binary frames. Recording now
          // uses CDP screencast, so binary frames are ignored.
          if (data instanceof ArrayBuffer || Buffer.isBuffer(data)) {
            return
          }

          let message: ExtensionMessage | RemoteHelloMessage | CancelExecutionMessage

          try {
            message = JSON.parse(data.toString())
          } catch {
            ws.close(1000, 'Invalid JSON')
            return
          }

          // Identity sent by the extension on tunneled connections. On the inbound
          // /extension route identity travels as query params instead, so the
          // extension cannot control it when the relay dials out through traforo.
          if (message.method === 'hello') {
            const helloInfo = message.params || {}
            const label = labels.get(connectionId)
            if (label && helloInfo.version) label.version = helloInfo.version
            store.setState((s) =>
              relayState.updateExtensionInfo(s, {
                extensionId: connectionId,
                info: {
                  browser: helloInfo.browser,
                  email: helloInfo.email,
                  id: helloInfo.id,
                  installId: helloInfo.installId,
                  version: helloInfo.version,
                },
              }),
            )
            logger?.log(
              pc.green(
                `Extension hello (${connectionId}): ${helloInfo.browser || 'unknown'} v${helloInfo.version || '?'}${helloInfo.remote ? ' (remote tunnel)' : ''}`,
              ),
            )
            return
          }

          if (message.method === 'ready') {
            if (!ready) {
              ready = true
              clearTimeout(waitTimer)
              diagnostics?.('extension.ready', 'ok', performance.now() - openedAt, labels.get(connectionId))
            }
            store.setState((s) => relayState.markExtensionInventoryReady(s, { extensionId: connectionId }))
            if (ext.capabilities.has(EXECUTION_BADGE_CAPABILITY)) {
              for (const target of executionRuns.targetsForExtension(ext.stableKey)) {
                publishExecutionBadge(target)
              }
            }
            if (ext.capabilities.has(TAB_ASSIGNMENT_CAPABILITY) && !relayState.isRemoteExtension(ext)) {
              await getExecutorManager()
              notifyTabAssignments(ext.stableKey)
            }
            return
          }

          if (message.method === 'assignLocalTab') {
            if (!ext.capabilities.has(TAB_ASSIGNMENT_CAPABILITY) || relayState.isRemoteExtension(ext)) return
            const { targetId, sessionId } = message.params ?? {}
            if (typeof targetId !== 'string' || (sessionId !== null && typeof sessionId !== 'string')) return
            try {
              const manager = await getExecutorManager()
              changeTabAssignment(manager, ext.id, targetId, sessionId)
              ext.ws?.send(JSON.stringify({ method: 'tabAssignmentResult', params: { targetId, sessionId } }))
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              ext.ws?.send(JSON.stringify({ method: 'tabAssignmentResult', params: { targetId, error: message } }))
            }
            return
          }

          if (message.method === 'cancelExecution') {
            if (!ext.capabilities.has(EXECUTION_BADGE_CAPABILITY)) return
            const { targetId, executionId } = message.params || {}
            if (typeof targetId !== 'string' || !isExecutionId(executionId)) return
            const run = executionRuns.forTarget({ extensionKey: ext.stableKey, targetId })
            // A stale menu can never stop a replacement run or work in another profile.
            if (run?.executionId === executionId) {
              run.controller.abort()
            }
            return
          }

          if (message.id !== undefined) {
            const pending = (() => {
              let pendingRequest: relayState.ExtensionPendingRequest | null = null

              store.setState((s) => {
                const extensionEntry = s.extensions.get(connectionId)
                if (!extensionEntry) {
                  return s
                }

                const nextPendingRequest = extensionEntry.pendingRequests.get(message.id)
                if (!nextPendingRequest) {
                  return s
                }

                pendingRequest = nextPendingRequest
                return relayState.removeExtensionPendingRequest(s, {
                  extensionId: connectionId,
                  requestId: message.id,
                })
              })

              return pendingRequest
            })() as relayState.ExtensionPendingRequest | null

            if (!pending) {
              logger?.log('Unexpected response with id:', message.id)
              return
            }

            if (message.error) {
              pending.reject(new Error(message.error), 'failed', diagnostics && extensionResponseErrorCode(message.error))
            } else {
              pending.resolve(message.result)
            }
          } else if (message.method === 'pong') {
            // Keep-alive response, nothing to do
          } else if (message.method === 'log') {
            const { level, args } = message.params
            if (level === 'error' || level === 'warn') diagnostics?.('extension.log', level === 'error' ? 'failed' : 'warning', undefined, labels.get(connectionId))
            const logFn = (logger as Record<string, unknown>)?.[level] as ((...args: unknown[]) => void) | undefined
            const logFunc = logFn || logger?.log
            const prefix = pc.yellow(`[Extension] [${level.toUpperCase()}]`)
            logFunc?.(prefix, ...args)
          } else {
            const extensionEvent = message

            if (extensionEvent.method !== 'forwardCDPEvent') {
              return
            }

            const { method, params, sessionId, ownerKey } = extensionEvent.params

            // Drop high-frequency noise events before logging or forwarding.
            // Old extensions may still send these; the relay filters them here.
            if (DROPPED_CDP_EVENTS.has(method)) {
              return
            }

            if (!NOISY_LOG_EVENTS.has(method)) {
              logCdpJson({
                timestamp: new Date().toISOString(),
                direction: 'from-extension',
                message: { method, params, sessionId },
              })
            }

            logCdpMessage({
              direction: 'from-extension',
              method,
              sessionId,
              params,
            })

            const cdpEvent: CDPEventBase = { method, sessionId, params }
            if (method === 'Inspector.workerScriptLoaded' && sessionId) {
              store.setState((s) => {
                const ext = s.extensions.get(connectionId)
                const target = ext?.connectedTargets.get(sessionId)
                if (!ext || !target) return s
                const targets = new Map(ext.connectedTargets)
                targets.set(sessionId, { ...target, workerScriptLoaded: true })
                const extensions = new Map(s.extensions)
                extensions.set(connectionId, { ...ext, connectedTargets: targets })
                return { ...s, extensions }
              })
            }
            trackRuntimeEvent({ extensionId: connectionId, event: cdpEvent })
            emitter.emit('cdp:event', { event: cdpEvent, sessionId })

            maybeEmitBrowserDownloadCompatEvent({ method, params, extensionId: connectionId, sessionId })

            if (method === 'Target.attachedToTarget') {
              const targetParams = params!
              const incomingSessionId = sessionId
              const iframeParentFrameId = targetParams.targetInfo.parentFrameId
              // Read current extension state for iframe parent lookup
              const currentExtState = store.getState().extensions.get(connectionId)
              const iframeOwnerSessionId =
                targetParams.targetInfo.type === 'iframe' && iframeParentFrameId && currentExtState
                  ? getPageTargetForFrameId({ extensionState: currentExtState, frameId: iframeParentFrameId })?.sessionId
                  : undefined

              // Workers inherit their parent's ownership and replay only under that parent, never as roots.
              // Patchright attaches them without Runtime.enable (globalThis objectId trick).
              if (targetParams.targetInfo.type === 'worker' && incomingSessionId) {
                store.setState((s) => relayState.addTarget(s, {
                  extensionId: connectionId,
                  sessionId: targetParams.sessionId,
                  targetId: targetParams.targetInfo.targetId,
                  targetInfo: targetParams.targetInfo,
                  ownerKey: currentExtState?.connectedTargets.get(incomingSessionId)?.ownerKey,
                  parentSessionId: incomingSessionId,
                }))
                sendToPlaywright({
                  message: { sessionId: incomingSessionId, method, params: targetParams } as CDPEventBase,
                  source: 'extension',
                  extensionId: connectionId,
                })
                // A connected client resumes the worker after attaching. Without clients, nobody would.
                const hasClients = Array.from(store.getState().playwrightClients.values()).some((client) => {
                  const parent = currentExtState?.connectedTargets.get(incomingSessionId)
                  return client.extensionId === connectionId && parent !== undefined && canClientSeeTarget({ client, target: parent })
                })
                if (targetParams.waitingForDebugger && !hasClients) {
                  void sendToExtension({
                    extensionId: connectionId,
                    method: 'forwardCDPCommand',
                    params: { sessionId: targetParams.sessionId, method: 'Runtime.runIfWaitingForDebugger', params: {}, source: 'server' },
                  }).catch(() => {})
                }
                return
              }

              // Filter out restricted targets (unsupported types, extension pages, chrome:// URLs, etc.)
              if (isRestrictedTarget(targetParams.targetInfo)) {
                if (targetParams.waitingForDebugger && targetParams.sessionId) {
                  void sendToExtension({
                    extensionId: connectionId,
                    method: 'forwardCDPCommand',
                    params: {
                      sessionId: targetParams.sessionId,
                      method: 'Runtime.runIfWaitingForDebugger',
                      params: {},
                      source: 'server',
                    },
                  }).catch((error) => {
                    const msg = error instanceof Error ? error.message : String(error)
                    logger?.log(pc.yellow('[Server] Failed to resume restricted target:'), msg)
                  })
                }
                logger?.log(
                  pc.gray(
                    `[Server] Ignoring restricted target: ${targetParams.targetInfo.type} (${targetParams.targetInfo.url})`,
                  ),
                )
                return
              }

              if (!targetParams.targetInfo.url) {
                logger?.error(
                  pc.red('[Extension] WARNING: Target.attachedToTarget received with empty URL!'),
                  JSON.stringify({ method, params: targetParams, sessionId }),
                )
              }
              logger?.log(
                pc.yellow('[Extension] Target.attachedToTarget full payload:'),
                JSON.stringify({ method, params: targetParams, sessionId }),
              )

              // Check if we already sent this target to clients (e.g., from Target.setAutoAttach response)
              const alreadyConnected = currentExtState?.connectedTargets.has(targetParams.sessionId) ?? false

              // Tabs carry their creator's key from the extension. Iframes belong to their parent tab.
              const parentSessionId = iframeOwnerSessionId ?? incomingSessionId
              const targetOwnerKey =
                targetParams.targetInfo.type === 'iframe' && parentSessionId
                  ? currentExtState?.connectedTargets.get(parentSessionId)?.ownerKey
                  : ownerKey

              // State transition: add/update target
              store.setState((s) =>
                relayState.addTarget(s, {
                  extensionId: connectionId,
                  sessionId: targetParams.sessionId,
                  targetId: targetParams.targetInfo.targetId,
                  targetInfo: targetParams.targetInfo,
                  ownerKey: targetOwnerKey,
                  parentSessionId: targetParams.targetInfo.type === 'iframe' ? parentSessionId : undefined,
                }),
              )

              const cachedDownloadBehavior = extensionDownloadBehavior.get(connectionId)
              if (cachedDownloadBehavior && targetParams.targetInfo.type === 'page') {
                void applyDownloadBehaviorToTargets({
                  extensionId: connectionId,
                  behavior: cachedDownloadBehavior,
                  targetSessionIds: [targetParams.sessionId],
                })
              }

              // Only forward to Playwright if this is a new target to avoid duplicates
              if (!alreadyConnected) {
                sendToPlaywright({
                  message: {
                    // Iframe targets must be routed to the parent page sessionId so Playwright attaches them under the right page.
                    // - iframeOwnerSessionId: derived parent session via parentFrameId -> page sessionId (frameId tracking).
                    // - incomingSessionId: extension event sessionId for the parent tab.
                    // The frameId mapping is racy: Target.attachedToTarget can arrive before Page.frameAttached/Page.frameNavigated populate frameIds.
                    // When iframeOwnerSessionId is missing we must fall back to incomingSessionId, otherwise Playwright receives the attach on the root
                    // session, detaches it, and the iframe stays paused (waitingForDebugger) which can hang navigations.
                    sessionId: iframeOwnerSessionId ?? incomingSessionId,
                    method: 'Target.attachedToTarget',
                    params: targetParams,
                  } as CDPEventBase,
                  source: 'extension',
                  extensionId: connectionId,
                })
              }
            } else if (method === 'Target.detachedFromTarget') {
              const detachParams = params!
              screencasts.delete(`${connectionId}\0${detachParams.sessionId}`)
              focusedTabs.delete(`${connectionId}\0${detachParams.sessionId}`)
              nativeRecordings.delete(`${connectionId}\0${detachParams.sessionId}`)
              humanInput.forget({ extensionId: connectionId, sessionId: detachParams.sessionId })
              sendToPlaywright({
                message: {
                  sessionId,
                  method: 'Target.detachedFromTarget',
                  params: detachParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              store.setState((s) =>
                relayState.removeTarget(s, { extensionId: connectionId, sessionId: detachParams.sessionId }),
              )
            } else if (method === 'Target.targetCrashed') {
              const crashParams = params!
              logger?.log(pc.red('[Server] Target crashed, removing:'), crashParams.targetId)

              sendToPlaywright({
                message: {
                  method: 'Target.targetCrashed',
                  params: crashParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              store.setState((s) =>
                relayState.removeTargetByCrash(s, { extensionId: connectionId, targetId: crashParams.targetId }),
              )
            } else if (method === 'Target.targetInfoChanged') {
              const infoParams = params!
              store.setState((s) =>
                relayState.updateTargetInfo(s, { extensionId: connectionId, targetInfo: infoParams.targetInfo }),
              )

              sendToPlaywright({
                message: {
                  method: 'Target.targetInfoChanged',
                  params: infoParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameAttached') {
              const frameParams = params!
              if (sessionId) {
                store.setState((s) =>
                  relayState.addFrameId(s, { extensionId: connectionId, sessionId, frameId: frameParams.frameId }),
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameDetached') {
              const frameParams = params!
              store.setState((s) =>
                relayState.removeFrameId(s, { extensionId: connectionId, frameId: frameParams.frameId }),
              )

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameNavigated') {
              const frameParams = params!
              if (sessionId) {
                store.setState((s) =>
                  relayState.addFrameId(s, { extensionId: connectionId, sessionId, frameId: frameParams.frame.id }),
                )
              }
              if (!frameParams.frame.parentId && sessionId) {
                store.setState((s) =>
                  relayState.updateTargetUrl(s, {
                    extensionId: connectionId,
                    sessionId,
                    url: frameParams.frame.url,
                    title: frameParams.frame.name || undefined,
                  }),
                )
                logger?.log(
                  pc.magenta('[Server] Updated target URL from Page.frameNavigated:'),
                  frameParams.frame.url,
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              if (!frameParams.frame.parentId && sessionId) {
                sendTargetInfoChanged({ extensionId: connectionId, sessionId })
              }
            } else if (method === 'Page.navigatedWithinDocument') {
              const navParams = params!
              // A page's main frame id is its targetId. Iframe hash changes must not overwrite the tab URL.
              const isMainFrame =
                !!sessionId &&
                navParams.frameId === store.getState().extensions.get(connectionId)?.connectedTargets.get(sessionId)?.targetId
              if (sessionId && isMainFrame) {
                store.setState((s) =>
                  relayState.updateTargetUrl(s, { extensionId: connectionId, sessionId, url: navParams.url }),
                )
                logger?.log(
                  pc.magenta('[Server] Updated target URL from Page.navigatedWithinDocument:'),
                  navParams.url,
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
              if (sessionId && isMainFrame) {
                sendTargetInfoChanged({ extensionId: connectionId, sessionId })
              }
            } else {
              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            }
          }
        },

        onClose(event) {
          clearTimeout(waitTimer)
          const label = labels.get(connectionId)
          if (!stopping && label) {
            if (!ready) diagnostics?.('extension.ready', 'not_ready', performance.now() - openedAt, label)
            diagnostics?.('extension.close', event.code === 4001 ? 'replaced' : event.code === 1000 || event.code === 1001 ? 'ok' : 'disconnected', performance.now() - openedAt, label)
          }
          logger?.log(`Extension disconnected: code=${event.code} reason=${event.reason || 'none'} (${connectionId})`)

          // Reject all pending I/O requests (state cleanup happens in removeExtension below)
          const closingExt = store.getState().extensions.get(connectionId)
          if (closingExt) {
            stopExtensionPing(connectionId)
            for (const pending of closingExt.pendingRequests.values()) {
              pending.reject(new Error('Extension connection closed'), 'disconnected')
            }
          }
          labels.delete(connectionId)

          const currentRelayState = store.getState()
          const closingExtension = currentRelayState.extensions.get(connectionId)
          const successorCandidates = closingExtension
            ? Array.from(currentRelayState.extensions.values())
                .reverse()
                .filter((ext) => {
                  return ext.id !== connectionId && ext.stableKey === closingExtension.stableKey && Boolean(ext.ws)
                })
            : []
          const successorExtension = closingExtension
            ? successorCandidates[0]
            : undefined

          forgetExtensionRuntimes(connectionId)
          extensionDownloadBehavior.delete(connectionId)
          humanInput.forget({ extensionId: connectionId })

          // Chrome-side screencasts end with this connection's debugger sessions
          Array.from(screencasts.entries())
            .filter(([, entry]) => {
              return entry.extensionId === connectionId
            })
            .forEach(([key]) => {
              screencasts.delete(key)
            })
          Array.from(nativeRecordings.entries())
            .filter(([, entry]) => {
              return entry.extensionId === connectionId
            })
            .forEach(([key]) => {
              nativeRecordings.delete(key)
            })

          if (successorExtension) {
            logger?.log(
              pc.yellow(
                `Rebinding clients from ${connectionId} to ${successorExtension.id} (stableKey: ${successorExtension.stableKey})`,
              ),
            )
            store.setState((s) => {
              return relayState.rebindClientsToExtension(s, {
                fromExtensionId: connectionId,
                toExtensionId: successorExtension.id,
              })
            })
          }

          // Close playwright clients bound to this extension when no successor exists.
          if (!successorExtension) {
            const { playwrightClients } = store.getState()
            for (const client of playwrightClients.values()) {
              if (client.extensionId === connectionId) {
                client.ws.close(1000, 'Extension disconnected')
              }
            }
          }

          // State transition: remove extension + its bound clients atomically
          store.setState((s) => relayState.removeExtension(s, { extensionId: connectionId }))
        },
    }
  }

  const {
    connectRemoteExtension,
    releaseRemoteDialForSession,
    wakeRemoteDialForSession,
    closeAllRemoteDials,
  } = createRemoteDialer({
    store,
    createExtensionSocketHandlers,
    logger,
    diagnostics,
    labels,
  })

  // ============================================================================
  // CLI Execute Endpoints - For stateful code execution via CLI
  // ============================================================================

  const {
    savedSessionsFile,
    savedSessions,
    humanInputBySession,
    sharedTabSessionIds,
    deletingSessions,
    getNextSessionNumber,
    getCurrentExecutorManager,
    allocateSessionId,
    ownershipKey,
    sessionForOwnerKey,
    getExecutorManager,
    assignedTabSession,
    notifyTabAssignments,
    changeTabAssignment,
    releaseSessionAssignments,
    saveSessionRecord,
    removeSavedSessionOnDisk,
    forgetSavedSession,
    takeRestoredSessionNotice,
    rememberEndedSession,
    sessionNotFoundMessage,
  } = createRelaySessionStore({
    sessionCounterFile,
    relayInstanceId,
    port,
    token,
    store,
    getExtensionConnection,
    scopedRecorderClients,
    sendToPlaywright,
    logger,
  })

  app.use('/cli/*', privilegedRouteMiddleware)
  app.use('/recorder/*', privilegedRouteMiddleware)
  app.use('/mcp-log', privilegedRouteMiddleware)

  // Track only sessions that were actually created. Hono caches the parsed
  // body, so the route handler below can read c.req.json() again.
  app.use('/cli/session/new', async (c, next) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      client?: string
      headless?: boolean
      cdpEndpoint?: string
      remoteControlUrl?: string
    }
    await next()
    if (!c.res.ok) {
      return
    }
    const kind: SessionKind = (() => {
      if (body.headless) return 'headless'
      if (body.cdpEndpoint) return 'cdp'
      if (body.remoteControlUrl) return 'remote'
      return 'extension'
    })()
    // The SDK's createRelaySession() and the MCP send client; every CLI path omits it.
    const client = body.client === 'sdk' || body.client === 'mcp' ? body.client : 'cli'
    trackEvent('session_created', { client, kind })
  })

  registerMcpLogRoute(app, { diagnostics, logger })

  const DEFAULT_EXEC_TIMEOUT = Number(readEnv('EXEC_TIMEOUT')) || 10000
  const DEFAULT_DRAIN_TIMEOUT_MS = 30_000
  const MAX_DRAIN_TIMEOUT_MS = 120_000

  const executionRuns = new ExecutionRuns()

  function publishExecutionBadge(target: NonNullable<ExecutionRun['target']>): void {
    const extension = relayState.findExtensionByStableKey(store.getState(), target.extensionKey)
    if (!extension?.ws || !extension.capabilities.has(EXECUTION_BADGE_CAPABILITY)) return
    const run = executionRuns.forTarget(target)
    const message: ExecutionBadgeMessage = {
      method: 'executionBadge',
      params: {
        targetId: target.targetId,
        badge: run ? { executionId: run.executionId, state: run.waiting ? 'waiting' : 'running' } : null,
      },
    }
    try {
      extension.ws.send(JSON.stringify(message))
    } catch {
      // Activity indicators are best effort and must never affect execution.
    }
  }

  function setExecutionTarget(run: ExecutionRun, target: NonNullable<ExecutionRun['target']>, waiting = false): void {
    const previous = run.target
    const changedTarget = !sameExecutionTarget(previous, target)
    if (!changedTarget && Boolean(run.waiting) === waiting) return
    run.target = target
    run.waiting = waiting
    if (previous && changedTarget) publishExecutionBadge(previous)
    publishExecutionBadge(target)
  }

  // A newer CLI drains the relay before replacing it, so upgrades do not kill other agents' running scripts.
  let activeExecutes = 0
  let draining: Promise<void> | null = null
  let onExecutesIdle: (() => void) | null = null

  function finishExecute(): void {
    activeExecutes--
    if (activeExecutes === 0) {
      onExecutesIdle?.()
    }
  }

  async function drain(timeoutMs: number): Promise<void> {
    if (activeExecutes > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        onExecutesIdle = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    if (activeExecutes > 0) {
      logger?.log(pc.yellow(`[Drain] ${activeExecutes} execute(s) still running after ${timeoutMs}ms, stopping anyway`))
    }
    logger?.log('[Drain] Relay drained, stopping')
    if (onDrained) {
      onDrained()
    } else {
      relayServer.close()
    }
  }

  app.post('/cli/drain', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { instanceId?: string; timeoutMs?: number }
    if (body.instanceId && body.instanceId !== relayInstanceId) {
      return c.json({ error: 'Relay instance changed' }, 409)
    }
    if (!draining) {
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS) || 0, 0), MAX_DRAIN_TIMEOUT_MS)
      logger?.log(pc.yellow(`[Drain] Refusing new executes, waiting up to ${timeoutMs}ms for ${activeExecutes} running`))
      draining = drain(timeoutMs)
    }
    // 202: the relay stops after the drain. Clients wait for the port to be released.
    // Connection: close so the client does not reuse this socket to probe a relay that is exiting.
    c.header('Connection', 'close')
    return c.json({ activeExecutes }, 202)
  })

  app.get('/cli/execute/status/:sessionId/:executionId', (c) => {
    const sessionId = normalizeSessionId(c.req.param('sessionId'))
    const executionId = c.req.param('executionId')
    if (!sessionId || !isExecutionId(executionId)) {
      return c.json({ error: 'A session ID and execution ID are required' }, 400)
    }
    const run = executionRuns.find(sessionId, executionId)
    return c.json(run ? executionStatus(run) : { executionId, state: 'unknown' })
  })

  app.on('POST', ['/cli/execute', '/cli/execute/identified'], async (c) => {
    if (draining) {
      return c.json(
        {
          text: "The Better Playwriter relay is restarting to upgrade. Once it is ready, run 'better-playwriter session list'. Restored local extension sessions keep their ID and tabs. JavaScript state starts empty.",
          images: [],
          screenshots: [],
          isError: true,
          executionOutcome: 'not_sent',
        },
        503,
      )
    }
    // Counted until the response is written, so a drain never exits before the caller has its result.
    activeExecutes++
    const outgoing = (c.env as Partial<HttpBindings> | undefined)?.outgoing
    outgoing?.once('close', finishExecute)
    try {
      const body: {
        sessionId: string | number
        code: string
        timeout?: number
        executionId?: unknown
      } = await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)
      const { code, timeout = DEFAULT_EXEC_TIMEOUT } = body

      if (!sessionId || !code) {
        return c.json({ error: 'sessionId and code are required', executionOutcome: 'not_sent' }, 400)
      }
      if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
        return c.json({ error: 'timeout must be a positive finite number' }, 400)
      }
      if (body.executionId !== undefined && !isExecutionId(body.executionId)) {
        return c.json({ error: 'Invalid execution ID', executionOutcome: 'not_sent' }, 400)
      }
      const requestRelayId = body.executionId && getExecutionRelayId(body.executionId)
      if (requestRelayId && requestRelayId !== relayInstanceId) {
        return c.json({ error: 'This execution belongs to an earlier relay instance. Inspect the tab before retrying.' }, 409)
      }
      if (c.req.path === '/cli/execute/identified' && !requestRelayId) {
        return c.json({ error: 'A relay-bound execution ID is required. Create an ID before starting the run.', executionOutcome: 'not_sent' }, 400)
      }

      const manager = await getExecutorManager()
      const existingExecutor = manager.getSession(sessionId)
      if (!existingExecutor || deletingSessions.has(sessionId)) {
        return c.json({
          text: sessionNotFoundMessage(sessionId),
          images: [],
          screenshots: [],
          isError: true,
          executionOutcome: requestRelayId ? 'unknown' : 'not_sent',
        }, 404)
      }
      const executionId = body.executionId ?? createExecutionId()
      const entry = executionRuns.begin(sessionId, executionId)
      if (!entry) {
        return c.json({ error: 'Execution ID has expired or the session has too many outstanding requests. Inspect the tab before retrying.' }, 409)
      }
      const { run, duplicate } = entry
      if (duplicate) {
        if (run.state !== 'completed') c.set('diagnosticOutcome', 'conflict')
        return c.json({
          text: `Execution ${executionId} is ${run.state}. This request did not run again.`,
          images: [],
          screenshots: [],
          isError: run.state !== 'completed',
          ...(run.state !== 'completed' && { executionOutcome: run.executionOutcome ?? 'unknown' }),
          execution: executionStatus(run),
        })
      }

      recordExecute()
      wakeRemoteDialForSession(sessionId)
      const signal = AbortSignal.any([c.req.raw.signal, run.controller.signal])
      const getBadgeExtension = () => {
        const extensionId = existingExecutor.getSessionMetadata().extensionId
        const extension = extensionId ? getExtensionConnection(extensionId) : undefined
        return extension?.capabilities.has(EXECUTION_BADGE_CAPABILITY) ? extension : undefined
      }
      const extensionId = diagnostics && existingExecutor.getSessionMetadata().extensionId
      const connection = extensionId && getExtensionConnection(extensionId)
      const label = connection ? labels.get(connection.id) : undefined
      if (label) c.set('diagnosticExtension', label)
      if (diagnostics) c.set('diagnosticExecute', { requestedTimeoutBucket: bucketRequestedTimeout(timeout) })
      const queuedAt = diagnostics ? performance.now() : 0
      let result: Awaited<ReturnType<typeof existingExecutor.execute>>
      startSessionExecute(sessionId)
      try {
        // Aborted when the CLI caller disconnects (Ctrl-C, agent bash timeout), so the session lock is released.
        result = await existingExecutor.execute(code, {
          timeout,
          signal,
          diagnostics: diagnostics && {
            record: (op, outcome, ms) => diagnostics(op, outcome, ms, label),
            failed: (outcome, terminalStage, action) => {
              c.set('diagnosticOutcome', outcome)
              if (terminalStage) c.set('diagnosticExecute', { ...c.get('diagnosticExecute'), terminalStage, action })
            },
          },
          onStart: () => {
            diagnostics?.('execute.queue', 'ok', performance.now() - queuedAt, label)
            executionRuns.start(sessionId, run)
            const extension = getBadgeExtension()
            if (!extension) return
            const ownedPages = [...extension.connectedTargets.values()].filter((target) => {
              return target.ownerKey === ownershipKey(sessionId) && target.targetInfo.type === 'page'
            })
            if (ownedPages.length === 1) {
              setExecutionTarget(run, { extensionKey: extension.stableKey, targetId: ownedPages[0].targetId })
            }
          },
          onHandoffChange: (targetId, waiting) => {
            const extension = getBadgeExtension()
            if (extension && executionRuns.current(sessionId) === run && !signal.aborted) {
              setExecutionTarget(run, { extensionKey: extension.stableKey, targetId }, waiting)
            }
          },
        })
        if (result.isError && !c.get('diagnosticOutcome')) c.set('diagnosticOutcome', signal.aborted ? 'cancelled' : 'failed')
        executionRuns.finish(sessionId, run, result.isError ? (signal.aborted ? 'cancelled' : 'failed') : 'completed', result.executionOutcome)
      } catch (error) {
        executionRuns.finish(sessionId, run, signal.aborted ? 'cancelled' : 'failed', run.state === 'queued' ? 'not_sent' : 'unknown')
        throw error
      } finally {
        if (run.target) publishExecutionBadge(run.target)
        delete run.target
        delete run.waiting
        endSessionExecute(sessionId)
      }
      const notice = result.isError ? undefined : takeRestoredSessionNotice(sessionId)
      return c.json({
        ...result,
        text: notice ? `${notice}\n${result.text}` : result.text,
        execution: executionStatus(run),
      })
    } catch (error: any) {
      logger?.error('Execute endpoint error:', error)
      return c.json({ text: `Server error: ${error.message}`, images: [], screenshots: [], isError: true }, 500)
    } finally {
      if (!outgoing) {
        finishExecute()
      }
    }
  })

  app.post('/cli/reset', async (c) => {
    try {
      const body: { sessionId: string | number } = await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)

      if (!sessionId) {
        return c.json({ error: 'sessionId is required' }, 400)
      }

      const manager = await getExecutorManager()
      const existingExecutor = manager.getSession(sessionId)
      if (!existingExecutor || deletingSessions.has(sessionId)) {
        return c.json({ error: sessionNotFoundMessage(sessionId) }, 404)
      }
      wakeRemoteDialForSession(sessionId)
      const { context } = await existingExecutor.reset()

      return c.json({
        success: true,
        pagesCount: context.pages().length,
      })
    } catch (error: any) {
      logger?.error('Reset endpoint error:', error)
      return c.json({ error: error.message }, 500)
    }
  })

  app.get('/cli/sessions', async (c) => {
    const manager = await getExecutorManager()
    const includeTabs = c.req.query('tabs') === '1'
    return c.json({ sessions: manager.listSessions().map((session) => {
      if (!session.extensionId) {
        const pages = manager.getSession(session.id)?.getConnectedPages()
        return { ...session, tabs: pages?.length ?? null, tabUrls: includeTabs ? pages?.map((page) => page.url()) : undefined }
      }
      const connected = getExtensionConnection(session.extensionId)
      const tabs = connected?.inventoryReady ? [...connected.connectedTargets.values()].filter((target) =>
        target.targetInfo.type === 'page' && (target.ownerKey === ownershipKey(session.id) || assignedTabSession(connected, target) === session.id)
      ) : null
      const profile = connected?.info
      return {
        ...session,
        tabs: tabs?.length ?? null,
        tabUrls: includeTabs ? tabs?.map((target) => target.targetInfo.url) : undefined,
        profile: profile ? { email: profile.email || '', id: profile.id || '', label: '' } : session.profile,
      }
    }) })
  })

  app.get('/cli/session/suggest', (c) => {
    return c.json({ next: getNextSessionNumber() })
  })

  app.post('/cli/session/new', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      /** 'sdk' from createRelaySession(): scripts share tabs between processes, so their tabs stay visible */
      client?: string
      extensionId?: string | null
      cwd?: string
      /** Direct CDP WebSocket URL — bypasses extension, connects straight to Chrome */
      cdpEndpoint?: string
      /** Remote-control tunnel id (or leftover URL) shared by another user's extension */
      remoteControlUrl?: string
      /** Launch a headless Chrome via chromium.launch() — no extension or relay CDP routing */
      headless?: boolean
      /** Browser name from discovery (e.g. "Chrome", "Brave") */
      browser?: string
      /** Profile info from discovery */
      profiles?: Array<{ name: string; email: string }>
      /** Tab group title for extension or remote-control sessions */
      tabGroup?: string
      /** Explicit tab group color for extension or remote-control sessions */
      tabGroupColor?: string
      /** Connect with Patchright and humanize input on every page (extension or remote-control sessions) */
      patchright?: boolean
      /** Humanize input (true) or keep it fast (false); absent: on in a browser with a window or with Patchright */
      humanInput?: boolean
    }
    if ('cloud' in body && body.cloud) {
      return c.json({ error: 'Managed browsers are provisioned by your provider. Connect with a direct CDP URL.' }, 400)
    }
    const patchright = body.patchright === true
    if (body.humanInput !== undefined && typeof body.humanInput !== 'boolean') {
      return c.json({ error: 'humanInput must be a boolean' }, 400)
    }
    const humanInput = body.humanInput
    const sessionId = allocateSessionId()
    if (humanInput !== undefined) {
      humanInputBySession.set(sessionId, humanInput)
    }
    if (body.client === 'sdk') {
      sharedTabSessionIds.add(sessionId)
    }
    let sessionCommitted = false
    try {
    // Resolve cwd with cross-OS awareness: if CLI runs on Windows and relay on
    // Linux (WSL), translate the Windows path to /mnt/<drive>/... so the sandbox
    // can actually reach it. See issue #107.
    const { resolveSessionCwd } = await import('./executor.js')
    const { cwd, warning: cwdWarning } = resolveSessionCwd(body.cwd)
    if (cwdWarning) {
      logger?.log(`[session ${sessionId}] ${cwdWarning}`)
    }

    // Headless mode: launch Chrome via chromium.launch(), no extension needed.
    // Force connection immediately so missing Chrome errors surface at creation time,
    // not on first execute call.
    if (body.headless) {
      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        cdpConfig: { headless: true },
        sessionMetadata: {
          extensionId: null,
          browser: 'Chrome (Headless)',
          profile: null,
        },
      })
      try {
        await executor.reset()
      } catch (error) {
        await manager.deleteExecutor(sessionId)
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 500)
      }
      const metadata = executor.getSessionMetadata()
      sessionCommitted = true
      return c.json({
        id: sessionId,
        mode: 'headless' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
        warning: cwdWarning,
      })
    }

    // Direct CDP mode: skip extension lookup, pass direct WebSocket URL to executor
    if (body.cdpEndpoint) {
      if (!body.cdpEndpoint.startsWith('ws://') && !body.cdpEndpoint.startsWith('wss://')) {
        return c.json({ error: `Invalid cdpEndpoint: must start with ws:// or wss:// (got: ${body.cdpEndpoint})` }, 400)
      }
      // Use first profile from discovery for session metadata (if available)
      const firstProfile = body.profiles?.[0]
      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        cdpConfig: { directCdpUrl: appendSessionToWsUrl(body.cdpEndpoint, sessionId) },
        sessionMetadata: {
          extensionId: null,
          browser: body.browser || null,
          profile: firstProfile ? { email: firstProfile.email, id: firstProfile.name } : null,
        },
      })
      const metadata = executor.getSessionMetadata()

      sessionCommitted = true
      return c.json({
        id: sessionId,
        mode: 'direct' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
        warning: cwdWarning,
      })
    }

    // Remote control mode: dial the tunnel for an id shared by another user's extension
    // and bind the session to that remote extension connection.
    if (body.remoteControlUrl) {
      const tabGroup = body.tabGroup !== undefined ? normalizeTabGroupTitle(body.tabGroup) : REMOTE_TAB_GROUP_TITLE
      if (!tabGroup) {
        return c.json({ error: 'tabGroup must be a non-empty string' }, 400)
      }
      const tabGroupColor = body.tabGroupColor !== undefined ? normalizeTabGroupColor(body.tabGroupColor) : null
      if (body.tabGroupColor !== undefined && !tabGroupColor) {
        return c.json({ error: 'tabGroupColor must be one of: grey, blue, red, yellow, green, pink, purple, cyan, orange' }, 400)
      }
      let remoteEntry: relayState.ExtensionEntry
      try {
        remoteEntry = await connectRemoteExtension({ url: body.remoteControlUrl, sessionId })
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }

      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd: cwd || undefined,
        tabGroup,
        tabGroupColor: tabGroupColor || undefined,
        patchright,
        sessionMetadata: {
          extensionId: remoteEntry.stableKey,
          browser: remoteEntry.info.browser || 'Remote browser',
          profile: remoteEntry.info.email ? { email: remoteEntry.info.email, id: remoteEntry.info.id || '' } : null,
        },
      })
      const metadata = executor.getSessionMetadata()
      const tabGroupWarning: string | undefined = await (async () => {
        try {
          const result = (await sendToExtension({
            extensionId: remoteEntry.stableKey,
            method: 'updateTabGroup',
            params: {
              from: DEFAULT_TAB_GROUP_TITLE,
              to: tabGroup,
              key: ownershipKey(sessionId),
              color: tabGroupColor || undefined,
            },
            timeout: 10000,
          })) as UpdateTabGroupResult | undefined
          if (result?.success !== true) {
            return 'The remote Better Playwriter extension is too old to update the remote tab group.'
          }
          return undefined
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return `The remote extension could not update the remote tab group: ${message}`
        }
      })()
      const warning = [cwdWarning, tabGroupWarning].filter(Boolean).join(' ') || undefined
      sessionCommitted = true
      return c.json({
        id: sessionId,
        mode: 'remote' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
        warning,
        tabGroup,
        tabGroupColor,
        patchright,
        humanInput,
      })
    }

    // Extension mode (existing behavior)
    const extensionId = body.extensionId || null
    const allowDefault = !extensionId && relayState.getLocalExtensions(store.getState()).length === 1
    const conn = getExtensionConnection(extensionId, { allowFallback: allowDefault })
    if (!conn) {
      const error = extensionId
        ? `Extension not connected: ${extensionId}`
        : 'Multiple extensions connected. Specify extensionId.'
      return c.json(
        extensionId ? { code: 'extension_connection_lost', error } : { error },
        404,
      )
    }
    const tabGroup = body.tabGroup !== undefined ? normalizeTabGroupTitle(body.tabGroup) : null
    if (body.tabGroup !== undefined && !tabGroup) {
      return c.json({ error: 'tabGroup must be a non-empty string' }, 400)
    }
    const tabGroupColor = body.tabGroupColor !== undefined ? normalizeTabGroupColor(body.tabGroupColor) : null
    if (body.tabGroupColor !== undefined && !tabGroupColor) {
      return c.json({ error: 'tabGroupColor must be one of: grey, blue, red, yellow, green, pink, purple, cyan, orange' }, 400)
    }
    const manager = await getExecutorManager()
    const executor = manager.getExecutor({
      sessionId,
      cwd: cwd || undefined,
      tabGroup: tabGroup || undefined,
      tabGroupColor: tabGroupColor || undefined,
      sessionMetadata: {
        extensionId: conn.stableKey,
        browser: conn.info.browser || null,
        profile: conn.info ? { email: conn.info.email || '', id: conn.info.id || '', label: '' } : null,
      },
      patchright,
    })
    const metadata = executor.getSessionMetadata()
    let persistenceWarning: string | undefined
    if (savedSessionsFile && body.client !== 'sdk' && conn.stableKey.startsWith('install:')) {
      try {
        saveSessionRecord({
          id: sessionId,
          ownerKey: ownershipKey(sessionId),
          extensionKey: conn.stableKey,
          browser: metadata.browser,
          cwd: cwd || null,
          tabGroup: executor.getTabGroup(),
          tabGroupColor: executor.getTabGroupColor(),
          patchright,
          humanInput,
        })
      } catch (error) {
        logger?.error('Could not save session metadata:', error)
        persistenceWarning = 'Could not save this session for restoration after a relay restart.'
      }
    }
    notifyTabAssignments(conn.stableKey)
    sessionCommitted = true
    return c.json({
      id: sessionId,
      mode: 'extension' as const,
      // SDK connections send this back on delete, so a stale close cannot delete another session
      ownershipKey: ownershipKey(sessionId),
      extensionId: metadata.extensionId,
      browser: metadata.browser,
      profile: metadata.profile,
      warning: [cwdWarning, persistenceWarning].filter(Boolean).join(' ') || undefined,
      // Echoed so the CLI can detect relays that don't support tab groups
      tabGroup: executor.getTabGroup(),
      tabGroupColor: executor.getTabGroupColor(),
      patchright,
      humanInput,
    })
    } finally {
      if (!sessionCommitted) {
        humanInputBySession.delete(sessionId)
        sharedTabSessionIds.delete(sessionId)
      }
    }
  })

  // Update a session's driver and/or tab group. patchright switches the executor
  // between Playwright and Patchright mid-session.
  // Tab group renames move the session's existing tabs to the new name; color
  // changes recolor the group (including the default 'playwriter' group).
  app.post('/cli/session/update', async (c) => {
    try {
      const body: {
        sessionId: string | number
        tabGroup?: string
        tabGroupColor?: string
        patchright?: boolean
        humanInput?: boolean
      } = await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)
      if (!sessionId) {
        return c.json({ error: 'sessionId is required' }, 400)
      }
      const tabGroup = body.tabGroup !== undefined ? normalizeTabGroupTitle(body.tabGroup) : null
      if (body.tabGroup !== undefined && !tabGroup) {
        return c.json({ error: 'tabGroup must be a non-empty string' }, 400)
      }
      const tabGroupColor = body.tabGroupColor !== undefined ? normalizeTabGroupColor(body.tabGroupColor) : null
      if (body.tabGroupColor !== undefined && !tabGroupColor) {
        return c.json({ error: 'tabGroupColor must be one of: grey, blue, red, yellow, green, pink, purple, cyan, orange' }, 400)
      }
      if (body.patchright !== undefined && typeof body.patchright !== 'boolean') {
        return c.json({ error: 'patchright must be a boolean' }, 400)
      }
      const patchright = body.patchright
      if (body.humanInput !== undefined && typeof body.humanInput !== 'boolean') {
        return c.json({ error: 'humanInput must be a boolean' }, 400)
      }
      const humanInput = body.humanInput
      if (!tabGroup && !tabGroupColor && patchright === undefined && humanInput === undefined) {
        return c.json({ error: 'Pass patchright, humanInput, tabGroup and/or tabGroupColor' }, 400)
      }

      const manager = await getExecutorManager()
      const executor = manager.getSession(sessionId)
      if (!executor) {
        return c.json({ error: sessionNotFoundMessage(sessionId) }, 404)
      }
      const extensionId = executor.getSessionMetadata().extensionId
      if (!extensionId) {
        return c.json({ error: 'Patchright, human input and tab groups only apply to extension and remote control sessions.' }, 400)
      }
      // Takes effect on the next input: the relay reads it for every paced command
      if (humanInput !== undefined) {
        humanInputBySession.set(sessionId, humanInput)
      }

      // The new connection carries ?patchright=1, so the relay humanizes its input from then on
      const patchrightResult = {
        ...(patchright === undefined ? {} : { patchright, ...(await executor.setPatchright(patchright)) }),
        ...(humanInput === undefined ? {} : { humanInput }),
      }
      const saved = savedSessions.get(sessionId)
      if (saved) {
        saveSessionRecord({
          ...saved,
          patchright: patchright ?? saved.patchright,
          humanInput: humanInput ?? saved.humanInput,
          tabGroup: tabGroup ?? saved.tabGroup,
          tabGroupColor: tabGroupColor ?? saved.tabGroupColor,
        })
      }
      if (!tabGroup && !tabGroupColor) {
        return c.json({ success: true, ...patchrightResult })
      }

      const previousTabGroup = executor.getTabGroup() || DEFAULT_TAB_GROUP_TITLE
      const nextTabGroup = tabGroup || previousTabGroup
      executor.setTabGroupConfig({
        tabGroup: tabGroup || undefined,
        tabGroupColor: tabGroupColor || undefined,
      })
      notifyTabAssignments(extensionId)
      // Update live /cdp clients of this session so tabs created without a
      // reconnect already use the new group name/color.
      store.setState((s) =>
        relayState.updateClientsTabGroup(s, {
          sessionId,
          tabGroup: tabGroup || undefined,
          tabGroupColor: tabGroupColor || undefined,
        }),
      )

      if (previousTabGroup === nextTabGroup && !tabGroupColor) {
        return c.json({ success: true, ...patchrightResult, tabGroup: nextTabGroup, movedTabs: 0 })
      }

      // Ask the extension to move/recolor the session's existing tabs. The
      // session id is the ownership key: a default-group rename must only move
      // tabs this session created, never manually toggled tabs or other
      // sessions' tabs. Old extensions don't know the method and reply `{id}`
      // with no result — treat anything but an explicit success as "too old"
      // and warn (future tabs still get the new name/color once the extension
      // updates).
      let movedTabs = 0
      let warning: string | undefined
      try {
        const result = (await sendToExtension({
          extensionId,
          method: 'updateTabGroup',
          params: {
            from: previousTabGroup,
            to: nextTabGroup,
            key: ownershipKey(sessionId),
            color: tabGroupColor || undefined,
          },
          timeout: 10000,
        })) as UpdateTabGroupResult | undefined
        if (result?.success === true) {
          movedTabs = result.movedTabs || 0
        } else {
          warning = `Your Better Playwriter extension is too old to update existing tabs. New tabs will still use the new group settings.`
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        warning = `Extension could not update the tab group (update the Better Playwriter extension?): ${message}. New tabs will still use the new group settings.`
        logger?.log(pc.yellow(`[session ${sessionId}] ${warning}`))
      }

      return c.json({
        success: true,
        ...patchrightResult,
        tabGroup: nextTabGroup,
        tabGroupColor: tabGroupColor || undefined,
        movedTabs,
        warning,
      })
    } catch (error: any) {
      logger?.error('Update session endpoint error:', error)
      return c.json({ error: error.message }, 500)
    }
  })

  app.get('/cli/session/:id', async (c) => {
    const sessionId = c.req.param('id')
    const manager = await getExecutorManager()
    const executor = manager.getSession(sessionId)
    if (!executor) {
      return c.json({ error: 'not found' }, 404)
    }
    return c.json(executor.getSessionInfo({ id: sessionId }))
  })

  type TabCleanup = { closeCreatedTabs?: boolean; releaseCreatedTabs?: boolean }

  async function deleteSessionAndTabs(manager: ExecutorManager, sessionId: string, cleanup: TabCleanup) {
    const extensionId = manager.getSession(sessionId)?.getSessionMetadata().extensionId
    const key = ownershipKey(sessionId)
    deletingSessions.add(sessionId)
    try {
      removeSavedSessionOnDisk(sessionId)
      let warning: string | undefined
      let closedTabs: number | undefined
      if ((cleanup.closeCreatedTabs || cleanup.releaseCreatedTabs) && extensionId) {
        try {
          const result = (await sendToExtension({
            extensionId,
            method: cleanup.releaseCreatedTabs ? 'releaseTabsForKey' : 'closeTabsForKey',
            params: { key },
            timeout: 10000,
          })) as CloseTabsForKeyResult | undefined
          if (result?.success !== true) {
            warning = 'Your Better Playwriter extension cannot clean up session tabs. Update the extension.'
          } else if (cleanup.closeCreatedTabs && typeof result.closedTabs === 'number') {
            closedTabs = result.closedTabs
          }
        } catch (error) {
          warning = `Could not clean up session tabs: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      try {
        await manager.deleteExecutor(sessionId)
      } finally {
        forgetSavedSession(sessionId)
        humanInputBySession.delete(sessionId)
        releaseRemoteDialForSession(sessionId)
        sharedTabSessionIds.delete(sessionId)
        executionRuns.deleteSession(sessionId)
        if (extensionId) releaseSessionAssignments(sessionId, extensionId)
        rememberEndedSession(sessionId, 'deleted with session delete')
      }
      return { sessionId, warning, closedTabs }
    } finally {
      deletingSessions.delete(sessionId)
    }
  }

  app.post('/cli/session/prune', async (c) => {
    const body = await c.req.json().catch(() => ({})) as TabCleanup & { idleMs?: number }
    const { idleMs } = body
    if (typeof idleMs !== 'number' || !Number.isSafeInteger(idleMs) || idleMs <= 0) {
      return c.json({ error: 'idleMs must be a positive integer' }, 400)
    }
    if (body.closeCreatedTabs && body.releaseCreatedTabs) return c.json({ error: 'Choose only one tab cleanup option' }, 400)
    const manager = await getExecutorManager()
    const actionRecordingManagerPromise = getActionRecordingManagerPromise()
    const recordings = actionRecordingManagerPromise ? await actionRecordingManagerPromise : null
    const deleted: Array<{ sessionId: string; warning?: string }> = []
    for (const { id, extensionId } of manager.listSessions()) {
      if (!extensionId || relayState.isRemoteExtensionKey(extensionId) || sharedTabSessionIds.has(id) ||
        deletingSessions.has(id) || executingSessions.has(id) || recordings?.activeRecordingForSession(id) ||
        (manager.getSession(id)?.idleMs() ?? 0) < idleMs) continue
      deleted.push(await deleteSessionAndTabs(manager, id, body))
    }
    return c.json({ deleted })
  })

  app.post('/cli/session/delete', async (c) => {
    try {
      const body: { sessionId: string | number; closeCreatedTabs?: boolean; releaseCreatedTabs?: boolean; ownershipKey?: string } =
        await c.req.json()
      const sessionId = normalizeSessionId(body.sessionId)

      if (!sessionId) {
        return c.json({ error: 'sessionId is required' }, 400)
      }

      const manager = await getExecutorManager()
      const executor = manager.getSession(sessionId)
      if (!executor || deletingSessions.has(sessionId)) {
        return c.json({ error: `Session ${sessionId} not found` }, 404)
      }
      if (body.ownershipKey !== undefined && body.ownershipKey !== ownershipKey(sessionId)) {
        return c.json({ error: `Session ${sessionId} belongs to another relay start; nothing deleted` }, 409)
      }

      if (body.closeCreatedTabs && body.releaseCreatedTabs) return c.json({ error: 'Choose only one tab cleanup option' }, 400)
      const { warning, closedTabs } = await deleteSessionAndTabs(manager, sessionId, body)
      return c.json({ success: true, warning, closedTabs })
    } catch (error: any) {
      logger?.error('Delete session endpoint error:', error)
      return c.json({ error: error.message }, 500)
    }
  })

  const { getActionRecordingManagerPromise } = registerRecorderRoutes(app, {
    port,
    token,
    store,
    getExtensionConnection,
    scopedRecorderClients,
    getExecutorManager,
    assignedTabSession,
    ownershipKey,
    allocateSessionId,
    sessionNotFoundMessage,
    logger,
  })

  // Headless sessions each hold a context in one shared local Chrome. Agents often never
  // run `session delete`, so delete idle ones; Chrome exits with the last headless session.
  const HEADLESS_IDLE_TIMEOUT_MS = 30 * 60 * 1000
  const headlessIdleInterval = setInterval(async () => {
    try {
      const deleted = (await getCurrentExecutorManager()?.deleteIdleHeadlessSessions({ idleTimeoutMs: HEADLESS_IDLE_TIMEOUT_MS })) ?? []
      for (const sessionId of deleted) {
        executionRuns.deleteSession(sessionId)
        rememberEndedSession(sessionId, 'deleted after 30 minutes without use')
        logger?.log(pc.yellow(`[Headless] Deleted idle session ${sessionId} (idle > 30 min)`))
      }
    } catch (error) {
      logger?.error('[Headless] Idle cleanup failed:', error)
    }
  }, 60_000)

  const relayServer: RelayServer = {
    async close() {
      if (!stopping) diagnostics?.('relay.stop', 'ok')
      stopping = true
      const { extensions, playwrightClients } = store.getState()

      closeAllRemoteDials()
      for (const client of playwrightClients.values()) {
        client.ws.close(1000, 'Server stopped')
      }

      for (const ext of extensions.values()) {
        if (ext.pingInterval) {
          clearInterval(ext.pingInterval)
        }
        ext.ws?.close(1000, 'Server stopped')
      }

      const disposePromise = getCurrentExecutorManager()?.disposeAll()

      // Reset store state
      store.setState({
        extensions: new Map(),
        playwrightClients: new Map(),
      })
      clearInterval(headlessIdleInterval)
      server.close()
      emitter.removeAllListeners()
      await disposePromise
    },
    on<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]) {
      emitter.on(event, listener as (...args: unknown[]) => void)
    },
    off<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]) {
      emitter.off(event, listener as (...args: unknown[]) => void)
    },
  }

  // Use createAdaptorServer instead of serve() so we control the listen()
  // timing. This lets us inject WebSocket upgrade handlers before binding and
  // await the bind to surface EADDRINUSE as a catchable error (issue #75).
  const server = createAdaptorServer({ fetch: app.fetch, hostname: host })
  injectWebSocket(server)

  await new Promise<void>((resolve, reject) => {
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(port, host)
  })

  const wsHost = `ws://${host}:${port}`
  const cdpEndpoint = `${wsHost}/cdp`
  const extensionEndpoint = `${wsHost}/extension`

  diagnostics?.('relay.start', 'ok', undefined, { version: VERSION })
  logger?.log('CDP relay server started')
  logger?.log('Host:', host)
  logger?.log('Port:', port)
  logger?.log('Extension endpoint:', extensionEndpoint)
  logger?.log('CDP endpoint:', cdpEndpoint)

  return relayServer
}
