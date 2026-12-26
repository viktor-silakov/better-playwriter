import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import util from 'node:util'
import { createAdaptorServer } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { createNodeWebSocket } from '@hono/node-ws'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import pc from 'picocolors'
import { createCdpLogger, type CdpLogEntry, type CdpLogger } from './cdp-log.js'
import type { CDPEventBase, CDPResponseBase, RelayServerEvents } from './cdp-types.js'
import { createHumanInput } from './human-input.js'
import {
  diagnosticHttpOutcome,
  type DiagnosticRecorder,
  type ExtensionLabel,
} from './local-diagnostics.js'
import * as relayState from './relay-state.js'
import { shouldDropRemoteTunnelFrame } from './remote-control.js'
import { getRelayPort } from './runtime-config.js'
import { VERSION } from './utils.js'
import { createCliRoutes } from './relay/cli-routes.js'
import { createCommandRouter } from './relay/command-router.js'
import {
  DEFAULT_EXTENSION_TIMEOUTS,
  NOISY_LOG_EVENTS,
  TEXT_LOG_SKIPPED_EVENTS,
  defaultSessionCounterPath,
} from './relay/constants.js'
import type { ScopedRecorderClient } from './relay/context.js'
import { createRelayExtensionSocket } from './relay/extension-socket.js'
import {
  createAuthMiddleware,
  isOurExtensionOrigin,
  isTokenEqual as isTokenEqualWithExpected,
  registerDiscoveryAndStatusRoutes,
  registerMcpLogRoute,
  type RelayAppEnv,
} from './relay/http-security.js'
import { registerRecorderRoutes } from './relay/recorder-routes.js'
import { createRemoteDialer } from './relay/remote-dialer.js'
import { createRelaySessionStore } from './relay/session-store.js'
import { createRelayVirtualization } from './relay/virtualization.js'

// Prevent Buffers from dumping hex bytes in util.inspect output.
Buffer.prototype[util.inspect.custom] = function () {
  return `<Buffer ${this.length} bytes>`
}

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
  const extensionRecorderToken = crypto.randomBytes(24).toString('base64url')
  const store = relayState.createRelayStore()
  // A dedicated recorder client sees only the tab explicitly selected in Chrome and its frames/workers.
  const scopedRecorderClients = new Map<string, ScopedRecorderClient>()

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
    if (id !== undefined) details.push(`id=${id}`)
    if (sessionId) details.push(`sessionId=${sessionId}`)
    if (params) {
      if (params.targetId) details.push(`targetId=${params.targetId}`)
      if (params.targetInfo?.targetId) details.push(`targetId=${params.targetInfo.targetId}`)
      if (params.sessionId && params.sessionId !== sessionId) details.push(`sessionId=${params.sessionId}`)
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

  // A tab a live session created is visible only to that session's clients.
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
      const visited = new Set<string>()
      let ancestor: relayState.ConnectedTarget | undefined = target
      while (ancestor) {
        if (visited.has(ancestor.sessionId)) {
          return false
        }
        visited.add(ancestor.sessionId)
        if (ancestor.targetId === recorder.targetId) {
          return true
        }
        ancestor = ancestor.parentSessionId ? extension.connectedTargets.get(ancestor.parentSessionId) : undefined
      }
      return false
    }
    const extension = client.extensionId ? store.getState().extensions.get(client.extensionId) : undefined
    if (extension) {
      const assignedSession = sessionStore.assignedTabSession(extension, target)
      if (assignedSession) return client.sessionId === assignedSession
    }
    if (!target.ownerKey || !client.sessionId || target.ownerKey === sessionStore.ownershipKey(client.sessionId)) {
      return true
    }
    const ownerSessionId = sessionStore.sessionForOwnerKey(target.ownerKey)
    return (
      !ownerSessionId ||
      sessionStore.sharedTabSessionIds.has(ownerSessionId) ||
      !(sessionStore.savedSessions.has(ownerSessionId) || sessionStore.getCurrentExecutorManager()?.getSession(ownerSessionId))
    )
  }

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
    const targetClient = clientId ? store.getState().playwrightClients.get(clientId) : undefined
    if (clientId) {
      if (!targetClient) {
        return
      }
    } else if (store.getState().playwrightClients.size === 0) {
      return
    }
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
          const targetExtId = extensionId ?? client.extensionId
          if (targetExtId) {
            for (const childSid of relayState.findDetachedTargetSessionIds(store.getState(), {
              extensionId: targetExtId,
              sessionId: announcedId,
            })) {
              announced.delete(childSid)
            }
          }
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
        logger?.log(pc.gray(`[Relay] Skipped sending to closing client ${client.id}: ${(e as Error).message}`))
      }
    }

    if (targetClient) {
      safeSend(targetClient)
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

  // Late-bound module references wrapped in arrows to avoid TDZ issues.
  const virtualization = createRelayVirtualization({
    sendToExtension: (options) => extensionSocket.sendToExtension(options),
    getPageTargetSessionIds: (options) => extensionSocket.getPageTargetSessionIds(options),
    emitter,
    logger,
  })

  const sessionStore = createRelaySessionStore({
    sessionCounterFile,
    relayInstanceId,
    port,
    token,
    store,
    getExtensionConnection,
    scopedRecorderClients,
    sendToPlaywright,
    releaseClientTargets: virtualization.releaseClientTargets,
    logger,
  })

  const extensionSocket = createRelayExtensionSocket({
    store,
    emitter,
    timeouts,
    extensionRecorderToken,
    labels,
    labelKey,
    diagnostics,
    logger,
    humanInput,
    isStopping: () => stopping,
    getExtensionConnection,
    canClientSeeTarget,
    sendToPlaywright,
    sendTargetInfoChanged,
    logCdpJson,
    logCdpMessage,
    trackRuntimeEvent: virtualization.trackRuntimeEvent,
    forgetExtensionRuntimes: virtualization.forgetExtensionRuntimes,
    forgetTargetSessions: virtualization.forgetTargetSessions,
    extensionDownloadBehavior: virtualization.extensionDownloadBehavior,
    applyDownloadBehaviorToTargets: virtualization.applyDownloadBehaviorToTargets,
    screencasts: virtualization.screencasts,
    nativeRecordings: virtualization.nativeRecordings,
    getExecutorManager: () => sessionStore.getExecutorManager(),
    notifyTabAssignments: (extensionKey) => sessionStore.notifyTabAssignments(extensionKey),
    changeTabAssignment: (manager, extensionId, targetId, sessionId) =>
      sessionStore.changeTabAssignment(manager, extensionId, targetId, sessionId),
    getExecutionRuns: () => cliRoutes.executionRuns,
    publishExecutionBadge: (target) => cliRoutes.publishExecutionBadge(target),
  })

  const remoteDialer = createRemoteDialer({
    store,
    createExtensionSocketHandlers: extensionSocket.createExtensionSocketHandlers,
    logger,
    diagnostics,
    labels,
  })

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
      const op =
        routes.get(path) ??
        (path.startsWith('/cli/execute/status/')
          ? 'execute.status'
          : /^\/cli\/session\/[^/]+$/.test(path) && c.req.method === 'GET'
            ? 'session.get'
            : undefined)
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

  // CORS middleware for HTTP endpoints. Only our extension IDs may read responses via fetch/XHR.
  app.use(
    '*',
    cors({
      origin: (origin) => (isOurExtensionOrigin(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    }),
  )

  const {
    requireTokenWhenConfigured,
    hostValidationMiddleware,
    privilegedRouteMiddleware,
  } = createAuthMiddleware({ token, extensionRecorderToken, store, getConnInfo, logger })

  const isTokenEqual = (candidate: string | null): boolean => isTokenEqualWithExpected(token, candidate)

  app.use('*', hostValidationMiddleware)

  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

  registerDiscoveryAndStatusRoutes(app, {
    host,
    port,
    relayInstanceId,
    getActiveExecutes: () => cliRoutes.getActiveExecutes(),
    store,
    getExtensionConnection,
    assignedTabSession: (extension, target) => sessionStore.assignedTabSession(extension, target),
    requireTokenWhenConfigured,
  })

  app.use('/cli/*', privilegedRouteMiddleware)
  app.use('/recorder/*', privilegedRouteMiddleware)
  app.use('/mcp-log', privilegedRouteMiddleware)

  registerMcpLogRoute(app, { diagnostics, logger })

  const { getActionRecordingManagerPromise } = registerRecorderRoutes(app, {
    port,
    token,
    store,
    getExtensionConnection,
    scopedRecorderClients,
    getExecutorManager: sessionStore.getExecutorManager,
    assignedTabSession: sessionStore.assignedTabSession,
    ownershipKey: sessionStore.ownershipKey,
    allocateSessionId: sessionStore.allocateSessionId,
    sessionNotFoundMessage: sessionStore.sessionNotFoundMessage,
    logger,
  })

  const cliRoutes = createCliRoutes({
    relayInstanceId,
    store,
    labels,
    diagnostics,
    logger,
    onDrained,
    closeRelayServer: () => {
      void relayServer.close()
    },
    getExtensionConnection,
    sendToExtension: extensionSocket.sendToExtension,
    connectRemoteExtension: remoteDialer.connectRemoteExtension,
    wakeRemoteDialForSession: remoteDialer.wakeRemoteDialForSession,
    releaseRemoteDialForSession: remoteDialer.releaseRemoteDialForSession,
    startSessionExecute: virtualization.startSessionExecute,
    endSessionExecute: virtualization.endSessionExecute,
    executingSessions: virtualization.executingSessions,
    savedSessionsFile: sessionStore.savedSessionsFile,
    savedSessions: sessionStore.savedSessions,
    humanInputBySession: sessionStore.humanInputBySession,
    sharedTabSessionIds: sessionStore.sharedTabSessionIds,
    deletingSessions: sessionStore.deletingSessions,
    getNextSessionNumber: sessionStore.getNextSessionNumber,
    allocateSessionId: sessionStore.allocateSessionId,
    ownershipKey: sessionStore.ownershipKey,
    getExecutorManager: sessionStore.getExecutorManager,
    assignedTabSession: sessionStore.assignedTabSession,
    notifyTabAssignments: sessionStore.notifyTabAssignments,
    releaseSessionAssignments: sessionStore.releaseSessionAssignments,
    saveSessionRecord: sessionStore.saveSessionRecord,
    removeSavedSessionOnDisk: sessionStore.removeSavedSessionOnDisk,
    forgetSavedSession: sessionStore.forgetSavedSession,
    takeRestoredSessionNotice: sessionStore.takeRestoredSessionNotice,
    rememberEndedSession: sessionStore.rememberEndedSession,
    sessionNotFoundMessage: sessionStore.sessionNotFoundMessage,
    getActionRecordingManagerPromise,
  })

  const commandRouter = createCommandRouter({
    store,
    emitter,
    timeouts,
    token,
    isTokenEqual,
    logger,
    humanInput,
    humanInputBySession: sessionStore.humanInputBySession,
    sharedTabSessionIds: sessionStore.sharedTabSessionIds,
    scopedRecorderClients,
    ownershipKey: sessionStore.ownershipKey,
    getExtensionConnection,
    canClientSeeTarget,
    sendToPlaywright,
    sendToExtension: extensionSocket.sendToExtension,
    logCdpJson,
    logCdpMessage,
    executionRuns: cliRoutes.executionRuns,
    setExecutionTarget: cliRoutes.setExecutionTarget,
    extensionDownloadBehavior: virtualization.extensionDownloadBehavior,
    applyDownloadBehaviorToTargets: virtualization.applyDownloadBehaviorToTargets,
    screencasts: virtualization.screencasts,
    nativeRecordings: virtualization.nativeRecordings,
    runtimes: virtualization.runtimes,
    persistentFocus: virtualization.persistentFocus,
    executingSessions: virtualization.executingSessions,
    screenshotQueues: virtualization.screenshotQueues,
    applyScreencast: virtualization.applyScreencast,
    releaseClientRecordings: virtualization.releaseClientRecordings,
    releaseClientScreencasts: virtualization.releaseClientScreencasts,
    releaseClientRuntimes: virtualization.releaseClientRuntimes,
    focusTab: virtualization.focusTab,
    enableRuntime: virtualization.enableRuntime,
  })

  commandRouter.registerCdpRoute(app, upgradeWebSocket)
  extensionSocket.registerExtensionRoute(app, upgradeWebSocket)
  cliRoutes.registerCliRoutes(app)

  // Headless sessions each hold a context in one shared local Chrome. Agents often never
  // run `session delete`, so delete idle ones; Chrome exits with the last headless session.
  const HEADLESS_IDLE_TIMEOUT_MS = 30 * 60 * 1000
  const headlessIdleInterval = setInterval(async () => {
    try {
      const deleted =
        (await sessionStore.getCurrentExecutorManager()?.deleteIdleHeadlessSessions({ idleTimeoutMs: HEADLESS_IDLE_TIMEOUT_MS })) ?? []
      for (const sessionId of deleted) {
        cliRoutes.executionRuns.deleteSession(sessionId)
        sessionStore.humanInputBySession.delete(sessionId)
        sessionStore.sharedTabSessionIds.delete(sessionId)
        sessionStore.rememberEndedSession(sessionId, 'deleted after 30 minutes without use')
        logger?.log(pc.yellow(`[Headless] Deleted idle session ${sessionId} (idle > 30 min)`))
      }
    } catch (error) {
      logger?.error('[Headless] Idle cleanup failed:', error)
    }
  }, 60_000)
  headlessIdleInterval.unref()

  const relayServer: RelayServer = {
    async close() {
      if (!stopping) diagnostics?.('relay.stop', 'ok')
      stopping = true
      const { extensions, playwrightClients } = store.getState()

      remoteDialer.closeAllRemoteDials()
      for (const client of playwrightClients.values()) {
        client.ws.close(1000, 'Server stopped')
      }

      for (const ext of extensions.values()) {
        if (ext.pingInterval) {
          clearInterval(ext.pingInterval)
        }
        for (const pending of ext.pendingRequests.values()) {
          pending.reject(new Error('Server stopped'), 'disconnected')
        }
        ext.ws?.close(1000, 'Server stopped')
      }

      const disposePromise = sessionStore.getCurrentExecutorManager()?.disposeAll()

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
