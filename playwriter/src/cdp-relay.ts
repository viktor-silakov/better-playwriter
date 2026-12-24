import {
  bucketRequestedTimeout, diagnosticHttpOutcome, extensionCommandDiagnosticFields, extensionResponseErrorCode,
  type DiagnosticRecorder, type DiagnosticOutcome, type ExecuteDiagnosticFields, type ExtensionLabel,
} from './local-diagnostics.js'
import { DEFAULT_RELAY_PORT } from './brand.js'
import { readEnv, dataPath, getRelayPort } from './runtime-config.js'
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
  type TabGroupColor,
  type TabAssignmentChoice,
} from './protocol.js'
import pc from 'picocolors'
import util from 'node:util'

// Prevent Buffers from dumping hex bytes in util.inspect output.
Buffer.prototype[util.inspect.custom] = function () {
  return `<Buffer ${this.length} bytes>`
}

import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { VERSION, EXTENSION_IDS, getCdpUrl } from './utils.js'
import { createCdpLogger, type CdpLogEntry, type CdpLogger } from './cdp-log.js'
import { appendSessionToWsUrl } from './chrome-discovery.js'
import * as relayState from './relay-state.js'
import { createHumanInput, isPacedInput, shouldHumanizeInput } from './human-input.js'
import { WebSocket as NodeWebSocket } from 'ws'
import { getRemoteDialRetryMs, getRemoteExtensionMethodRejection, parseRemoteControlUrl, REMOTE_DIAL_GIVE_UP_MS, shouldDropRemoteTunnelFrame, type RemoteHelloMessage } from './remote-control.js'
import { recordExecute, trackEvent, type SessionKind } from './telemetry.js'
import type { ExecutorManager } from './executor.js'
import { readSavedSessions, writeSavedSessions, type SavedSession } from './saved-sessions.js'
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

/** Session id counter of the relay daemon. One file per port, so relays on other ports never share it. */
export function defaultSessionCounterPath(port: number): string {
  const name = port === DEFAULT_RELAY_PORT ? 'session-counter.json' : `session-counter-${port}.json`
  return dataPath(name)
}

function readSessionCounter(filePath: string | undefined): number {
  if (!filePath) {
    return 1
  }
  try {
    const next = JSON.parse(fs.readFileSync(filePath, 'utf-8'))?.nextSessionNumber
    return Number.isInteger(next) && next > 0 ? next : 1
  } catch {
    return 1
  }
}

/** Atomic write, so a crash mid-write never resets the counter. Never throws. */
function writeSessionCounter({
  filePath,
  next,
  logger,
}: {
  filePath: string | undefined
  next: number
  logger?: { error(...args: any[]): void }
}): void {
  if (!filePath) {
    return
  }
  const tmpFile = `${filePath}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(tmpFile, JSON.stringify({ nextSessionNumber: next }) + '\n')
    fs.renameSync(tmpFile, filePath)
  } catch (error) {
    logger?.error(`Could not write session counter ${filePath}:`, error)
  }
}
import { PLAYWRITER_WORLD_NAME } from './cdp-session.js'

const SCREENSHOT_CSS = [
  '[data-playwriter-toolbar], [data-playwriter-overlay], #__playwriter_ghost_cursor__ { display: none !important; }',
  '::-webkit-scrollbar { display: none !important; }',
  '* { scrollbar-width: none !important; caret-color: transparent !important; }',
].join('\n')
// Run in the isolated world, where the sheet global is private. The adopted sheet leaves no node or attribute.
const HIDE_UI_FOR_SCREENSHOT = `(() => {
  const sheet = globalThis.__playwriterScreenshotSheet ??= new CSSStyleSheet()
  sheet.replaceSync(${JSON.stringify(SCREENSHOT_CSS)})
  if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
})()`
const SHOW_UI_AFTER_SCREENSHOT = `(() => {
  const sheet = globalThis.__playwriterScreenshotSheet
  if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet)
})()`

/**
 * Checks if a target should be filtered out (not exposed to Playwright).
 * Filters extension pages, service workers, and other restricted targets,
 * but allows our own extension pages for debugging purposes.
 */
function isRestrictedTarget(targetInfo: Protocol.Target.TargetInfo): boolean {
  const { url, type } = targetInfo

  // Filter by type - allow pages and iframe targets (OOPIFs)
  if (type !== 'page' && type !== 'iframe') {
    return true
  }

  // Filter by URL - block extension and chrome internal pages
  if (!url) {
    return false
  }

  // Allow our own extension pages
  if (url.startsWith('chrome-extension://')) {
    const extensionId = url.replace('chrome-extension://', '').split('/')[0]
    if (EXTENSION_IDS.includes(extensionId)) {
      return false
    }
    return true
  }

  // Block other restricted URLs
  const blockedPrefixes = ['chrome://', 'devtools://', 'edge://']
  return blockedPrefixes.some((prefix) => url.startsWith(prefix))
}

// CDP events dropped entirely (not forwarded to Playwright clients, not logged).
// Only events that no Playwright API depends on. See: https://github.com/remorses/playwriter/issues/96
// NOTE: *ExtraInfo events feed Playwright's ResponseExtraInfoTracker for request/response.allHeaders().
// webSocketFrame* events feed page.on('websocket') frame events. Both must be forwarded.
const DEFAULT_EXTENSION_TIMEOUTS = {
  command: 60_000,
  // page.evaluate() and waitForFunction() await a page promise that can take minutes
  awaitPromise: 5 * 60_000,
}

const DROPPED_CDP_EVENTS = new Set([
  'Network.dataReceived',
  'Network.resourceChangedPriority',
])

// Events filtered from human-readable logs and cdp.jsonl (superset of dropped events).
// These are still forwarded to Playwright but excluded from disk logs to reduce I/O.
const NOISY_LOG_EVENTS = new Set([
  ...DROPPED_CDP_EVENTS,
  'Page.screencastFrame',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceivedExtraInfo',
  'Network.requestServedFromCache',
  'Network.webSocketFrameSent',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameError',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
])

// Console output of the page. The text log prints one line per event without its text, in both
// directions, and a chat app sends thousands. The texts stay in cdp.jsonl.
const TEXT_LOG_SKIPPED_EVENTS = new Set(['Log.entryAdded', 'Runtime.consoleAPICalled'])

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
  // Serialize Page.captureScreenshot per target so concurrent captures do not interleave HIDE/SHOW UI.
  const screenshotQueues = new Map<string, Promise<unknown>>()
  const emitter = new EventEmitter()
  // Lets a client tell this relay apart from one that replaced it on the same port. Also part of tab ownership keys.
  const relayInstanceId = crypto.randomUUID()
  const store = relayState.createRelayStore()
  const extensionDownloadBehavior = new Map<string, Protocol.Browser.SetDownloadBehaviorRequest>()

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

  const normalizeSessionId = (value: string | number | null | undefined): string | null => {
    if (value === undefined || value === null) {
      return null
    }
    const normalized = String(value)
    return normalized ? normalized : null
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

  // A dedicated recorder client sees only the tab explicitly selected in Chrome and its frames/workers.
  const scopedRecorderClients = new Map<string, { extensionKey: string; targetId: string; recordingId?: string }>()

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
      !(savedSessions.has(ownerSessionId) || executorManager?.getSession(ownerSessionId))
  }
  // SDK sessions: scripts in several processes may share one tab (skill.md), so their tabs are never private
  const sharedTabSessionIds = new Set<string>()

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

  async function applyDownloadBehaviorToTargets({
    extensionId,
    behavior,
    source,
    targetSessionIds,
  }: {
    extensionId: string
    behavior: Protocol.Browser.SetDownloadBehaviorRequest
    source?: CDPCommand['source']
    targetSessionIds?: string[]
  }): Promise<void> {
    const pageBehavior: Protocol.Page.SetDownloadBehaviorRequest['behavior'] =
      behavior.behavior === 'allowAndName' ? 'allow' : behavior.behavior
    const pageParams: Protocol.Page.SetDownloadBehaviorRequest = (() => {
      if (pageBehavior === 'allow' && behavior.downloadPath) {
        return { behavior: pageBehavior, downloadPath: behavior.downloadPath }
      }
      return { behavior: pageBehavior }
    })()
    const sessions = targetSessionIds || getPageTargetSessionIds({ extensionId })
    if (sessions.length === 0) {
      return
    }
    await Promise.all(
      sessions.map(async (targetSessionId) => {
        try {
          await sendToExtension({
            extensionId,
            method: 'forwardCDPCommand',
            params: {
              sessionId: targetSessionId,
              method: 'Page.setDownloadBehavior',
              params: pageParams,
              source,
            },
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger?.log(pc.yellow(`[Server] Failed to apply Page.setDownloadBehavior to ${targetSessionId}: ${message}`))
        }
      }),
    )
  }

  // Page.startScreencast is per tab, not per CDP client. Without merging, one
  // client's stopScreencast (video recording, skill recorder) silently stops
  // the others' frames. Each client keeps its params; Chrome gets the merged set,
  // and stop is forwarded only when no client is left.
  // Remote-control viewers talk to the extension directly and are not merged.
  const screencasts = new Map<
    string,
    { extensionId: string; sessionId: string; clients: Map<string, Protocol.Page.StartScreencastRequest> }
  >()

  async function applyScreencast({
    extensionId,
    sessionId,
    source,
  }: {
    extensionId: string
    sessionId: string
    source?: CDPCommand['source']
  }): Promise<void> {
    const key = `${extensionId}\0${sessionId}`
    const clients = screencasts.get(key)?.clients
    if (!clients || clients.size === 0) {
      screencasts.delete(key)
      await sendToExtension({
        extensionId,
        method: 'forwardCDPCommand',
        params: { sessionId, method: 'Page.stopScreencast', params: {}, source },
      })
      return
    }
    await sendToExtension({
      extensionId,
      method: 'forwardCDPCommand',
      params: {
        sessionId,
        method: 'Page.startScreencast',
        params: relayState.mergeScreencastParams([...clients.values()]),
        source,
      },
    })
  }

  // Native Page.startScreenRecording outlives the client that started it, and
  // blocks every screencast on that tab. Stop the ones a disconnected client
  // left running (executor reset or crash).
  const nativeRecordings = new Map<string, { extensionId: string; sessionId: string; clientId: string; stream: string }>()

  function releaseClientRecordings(clientId: string): void {
    Array.from(nativeRecordings.entries())
      .filter(([, entry]) => {
        return entry.clientId === clientId
      })
      .forEach(([key, { extensionId, sessionId, stream }]) => {
        nativeRecordings.delete(key)
        const send = (method: string, params: object) => {
          return sendToExtension({ extensionId, method: 'forwardCDPCommand', params: { sessionId, method, params } })
        }
        send('Page.stopScreenRecording', {})
          .then(() => send('IO.close', { handle: stream }))
          .catch((error) => {
            logger?.log(pc.yellow(`[Server] Failed to stop native recording for ${sessionId}: ${String(error)}`))
          })
      })
  }

  function releaseClientScreencasts(clientId: string): void {
    Array.from(screencasts.values())
      .filter((entry) => {
        return entry.clients.delete(clientId)
      })
      .forEach(({ extensionId, sessionId }) => {
        applyScreencast({ extensionId, sessionId }).catch((error) => {
          logger?.log(pc.yellow(`[Server] Failed to update screencast for ${sessionId}: ${String(error)}`))
        })
      })
  }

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

  // Runtime.enable is per tab, not per CDP client. The extension answers each one with
  // Runtime.disable + enable, which re-emits every context to all clients, and Playwright
  // then destroys the old ones: in-flight evaluates and handles of other clients fail.
  // So only the first enable per target session is forwarded. Later clients get the
  // contexts tracked from events, replayed to them only.
  // holders: clients that enabled Runtime and did not disable it. Runtime.disable reaches
  // Chrome only from the last holder (Patchright turns Runtime on only to read logs).
  // Disconnected clients stop holding it, but Runtime stays on until someone disables it.
  const runtimes = new Map<
    string,
    {
      enabled: Promise<unknown>
      contexts: Map<number, Protocol.Runtime.ExecutionContextDescription>
      holders: Set<string>
    }
  >()

  // Focus emulation makes document.hasFocus() true in a background tab. Like a person switching tabs, a tab
  // reports focus only while an execute of a CLI session sends it commands, then has its real focus again.
  // Ported from anomalyco/browse cdp/tab-activity.ts. MCP and SDK clients keep Playwright's always-on emulation.
  const executingSessions = new Map<string, number>()
  // `${extensionId}\0${tabSessionId}` -> CLI sessions whose running execute uses the tab
  const focusedTabs = new Map<string, Set<string>>()
  // MCP/SDK clients request persistent emulation. CLI cleanup must not undo their setting.
  const persistentFocus = new Map<string, Set<string>>()
  const focusUpdates = new Map<string, Promise<unknown>>()

  async function setFocusEmulation({ extensionId, tabSessionId, enabled }: { extensionId: string; tabSessionId: string; enabled: boolean }) {
    const key = `${extensionId}\0${tabSessionId}`
    const update = (focusUpdates.get(key) ?? Promise.resolve()).then(() => sendToExtension({
      extensionId,
      method: 'forwardCDPCommand',
      params: { sessionId: tabSessionId, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: enabled || (persistentFocus.get(key)?.size ?? 0) > 0 } },
    })).catch((error) => {
      logger?.log(pc.yellow(`[Focus] setFocusEmulationEnabled ${enabled} failed: ${String(error)}`))
    })
    focusUpdates.set(key, update)
    await update
    if (focusUpdates.get(key) === update) focusUpdates.delete(key)
  }

  async function focusTab({ extensionId, tabSessionId, cliSessionId }: { extensionId: string; tabSessionId: string; cliSessionId: string }) {
    const key = `${extensionId}\0${tabSessionId}`
    const sessions = focusedTabs.get(key) ?? new Set<string>()
    if (sessions.has(cliSessionId)) {
      return
    }
    focusedTabs.set(key, sessions.add(cliSessionId))
    if (sessions.size === 1) {
      await setFocusEmulation({ extensionId, tabSessionId, enabled: true })
    }
  }

  function startSessionExecute(cliSessionId: string): void {
    executingSessions.set(cliSessionId, (executingSessions.get(cliSessionId) ?? 0) + 1)
  }

  function endSessionExecute(cliSessionId: string): void {
    const running = (executingSessions.get(cliSessionId) ?? 1) - 1
    if (running > 0) {
      executingSessions.set(cliSessionId, running)
      return
    }
    executingSessions.delete(cliSessionId)
    for (const [key, sessions] of focusedTabs) {
      if (!sessions.delete(cliSessionId) || sessions.size > 0) {
        continue
      }
      focusedTabs.delete(key)
      const [extensionId, tabSessionId] = key.split('\0')
      void setFocusEmulation({ extensionId, tabSessionId, enabled: false })
    }
  }

  function releaseClientRuntimes(clientId: string): void {
    for (const runtime of runtimes.values()) {
      runtime.holders.delete(clientId)
    }
  }

  function trackRuntimeEvent({ extensionId, event }: { extensionId: string; event: CDPEventBase }): void {
    if (event.method === 'Target.detachedFromTarget') {
      const params = event.params as Protocol.Target.DetachedFromTargetEvent
      runtimes.delete(`${extensionId}\0${params.sessionId}`)
      return
    }
    const contexts = runtimes.get(`${extensionId}\0${event.sessionId}`)?.contexts
    if (!contexts) {
      return
    }
    if (event.method === 'Runtime.executionContextCreated') {
      const { context } = event.params as Protocol.Runtime.ExecutionContextCreatedEvent
      contexts.set(context.id, context)
    } else if (event.method === 'Runtime.executionContextDestroyed') {
      const params = event.params as Protocol.Runtime.ExecutionContextDestroyedEvent
      contexts.delete(params.executionContextId)
    } else if (event.method === 'Runtime.executionContextsCleared') {
      contexts.clear()
    }
  }

  function forgetExtensionRuntimes(extensionId: string): void {
    Array.from(runtimes.keys())
      .filter((key) => {
        return key.startsWith(`${extensionId}\0`)
      })
      .forEach((key) => {
        runtimes.delete(key)
      })
  }

  async function enableRuntime({
    extensionId,
    sessionId,
    method,
    params,
    source,
  }: {
    extensionId: string
    sessionId: string
    method: string
    params: CDPCommand['params']
    source?: CDPCommand['source']
  }): Promise<unknown> {
    // Wait for the main frame context, so the page is usable when the enable returns
    let cancelWait = () => {}
    const contextCreatedPromise = new Promise<void>((resolve) => {
      const handler = ({ event }: { event: CDPEventBase }) => {
        if (event.method === 'Runtime.executionContextCreated' && event.sessionId === sessionId) {
          const params = event.params as Protocol.Runtime.ExecutionContextCreatedEvent | undefined
          // A worker has one context and no frame, so its context carries no isDefault flag.
          const auxData = params?.context?.auxData
          if (auxData?.isDefault === true || (params?.context && !auxData?.frameId)) {
            clearTimeout(timeout)
            emitter.off('cdp:event', handler)
            resolve()
          }
        }
      }
      const timeout = setTimeout(() => {
        emitter.off('cdp:event', handler)
        logger?.log(
          pc.yellow(
            `IMPORTANT: Runtime.enable timed out waiting for main frame executionContextCreated (sessionId: ${sessionId}). This may cause pages to not be visible immediately.`,
          ),
        )
        resolve()
      }, 3000)
      emitter.on('cdp:event', handler)
      cancelWait = () => {
        clearTimeout(timeout)
        emitter.off('cdp:event', handler)
        resolve()
      }
    })

    // A target that is gone before the enable arrives (a short-lived worker) answers with an error.
    // Stop waiting for its context, or the log reports a timeout three seconds later.
    const result = await sendToExtension({
      extensionId,
      method: 'forwardCDPCommand',
      params: { sessionId, method, params, source },
    }).catch((error: unknown) => {
      cancelWait()
      throw error
    })

    await contextCreatedPromise

    return result
  }

  const app = new Hono<{ Variables: {
    diagnosticOutcome?: DiagnosticOutcome
    diagnosticExtension?: ExtensionLabel
    diagnosticExecute?: ExecuteDiagnosticFields
  } }>()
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
  // Host header validation to prevent DNS rebinding attacks.
  // DNS rebinding is worse than a simple cross-origin request: the attacker
  // serves a page from http://evil.com:19988, then rebinds the DNS to
  // 127.0.0.1. The browser now considers requests to our relay as same-origin,
  // so Sec-Fetch-Site is "same-origin", CORS doesn't apply, and JSON POSTs
  // don't need preflight. This bypasses all our other defenses.
  // By rejecting any Host that isn't a known localhost value we kill DNS
  // rebinding at the root. When a valid token is provided (remote access), we
  // allow through regardless of Host since remote clients use real hostnames.
  const ALLOWED_HOSTS = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    '::1',
  ])

  // Parse the Host header into just the hostname, handling IPv6 brackets and
  // port suffixes. Returns null for missing or malformed values.
  function parseHostname(hostHeader: string | undefined): string | null {
    const value = hostHeader?.trim().toLowerCase()
    if (!value) {
      return null
    }
    // IPv6 in brackets: [::1] or [::1]:19988
    if (value.startsWith('[')) {
      const closingBracket = value.indexOf(']')
      if (closingBracket === -1) {
        return null
      }
      const host = value.slice(0, closingBracket + 1)
      const rest = value.slice(closingBracket + 1)
      if (rest && !/^:\d+$/.test(rest)) {
        return null
      }
      return host
    }
    // Bare ::1 without brackets (uncommon but possible)
    if (value === '::1') {
      return '::1'
    }
    // hostname or hostname:port
    const colonIndex = value.indexOf(':')
    if (colonIndex === -1) {
      return value
    }
    const host = value.slice(0, colonIndex)
    const portPart = value.slice(colonIndex + 1)
    if (!/^\d+$/.test(portPart)) {
      return null
    }
    return host || null
  }

  function isOurExtensionOrigin(origin: string | undefined): boolean {
    if (!origin?.startsWith('chrome-extension://')) {
      return false
    }
    return EXTENSION_IDS.includes(origin.slice('chrome-extension://'.length))
  }

  function isTokenEqual(candidate: string | null): boolean {
    if (!token || candidate === null) {
      return false
    }
    const expected = Buffer.from(token)
    const actual = Buffer.from(candidate)
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  }

  function hasValidToken(c: { req: { header: (name: string) => string | undefined; url: string } }): boolean {
    const authHeader = c.req.header('authorization') || ''
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    const queryToken = new URL(c.req.url, 'http://localhost').searchParams.get('token')
    return isTokenEqual(bearerToken) || isTokenEqual(queryToken)
  }

  const requireTokenWhenConfigured = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    if (!token || hasValidToken(c)) {
      return next()
    }
    logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
    return c.text('Unauthorized', 401)
  }

  app.use('*', async (c, next) => {
    const hostname = parseHostname(c.req.header('host'))
    if (hostname && ALLOWED_HOSTS.has(hostname)) {
      return next()
    }
    // Remote clients with a valid token are allowed regardless of Host
    if (hasValidToken(c)) {
      return next()
    }
    // Missing Host header from non-browser clients (curl without Host) is fine
    // in local mode since they're not browser-based DNS rebinding attacks
    if (!hostname && !token) {
      return next()
    }
    logger?.log(pc.red(`Rejecting request with unexpected Host header: ${c.req.header('host')} (DNS rebinding protection)`))
    return c.text('Forbidden - Invalid Host header', 403)
  })

  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

  const getCdpWsUrl = (c: { req: { header: (name: string) => string | undefined } }) => {
    const hostHeader = c.req.header('host') || `${host}:${port}`
    return `ws://${hostHeader}/cdp`
  }

  app.get('/', (c) => {
    return c.text('OK')
  })

  // pid, instanceId and activeExecutes were added later. Old clients only read version.
  app.get('/version', (c) => {
    return c.json({ version: VERSION, pid: process.pid, instanceId: relayInstanceId, activeExecutes })
  })

  app.use('/extension/status', requireTokenWhenConfigured)
  app.use('/extensions/status', requireTokenWhenConfigured)
  app.use('/json', requireTokenWhenConfigured)
  app.use('/json/*', requireTokenWhenConfigured)

  function browserDiscoveryTargets(): relayState.ConnectedTarget[] {
    const extension = getExtensionConnection(null, { allowFallback: true })
    if (!extension) return []
    return [...extension.connectedTargets.values()].filter((target) => !assignedTabSession(extension, target))
  }

  app.get('/extension/status', (c) => {
    const defaultExtension = getExtensionConnection(null, { allowFallback: true })
    const connected = relayState.getLocalExtensions(store.getState()).length > 0
    const activeTargets = defaultExtension?.connectedTargets.size || 0
    const info = defaultExtension?.info

    return c.json({
      connected,
      activeTargets,
      browser: info?.browser || null,
      profile: info ? { email: info.email || '', id: info.id || '' } : null,
      playwriterVersion: info?.version || null,
      inventoryReady: defaultExtension?.inventoryReady ?? false,
    })
  })

  app.get('/extensions/status', (c) => {
    const extensions = Array.from(store.getState().extensions.values()).map((ext) => {
      return {
        extensionId: ext.id,
        stableKey: ext.stableKey,
        browser: ext.info.browser || null,
        profile: ext.info ? { email: ext.info.email || '', id: ext.info.id || '', label: '' } : null,
        activeTargets: ext.connectedTargets.size,
        activeTabs: [...ext.connectedTargets.values()].filter((target) => target.targetInfo.type === 'page').length,
        playwriterVersion: ext.info?.version || null,
        inventoryReady: ext.inventoryReady,
      }
    })
    return c.json({ extensions })
  })

  // CDP Discovery Endpoints - Standard Chrome DevTools Protocol HTTP API
  // Allows tools like Playwright to discover the WebSocket URL via http://host:port
  // Spec: https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/devtools_http_handler.cc

  app
    .on(['GET', 'PUT'], '/json/version', (c) => {
      return c.json({
        Browser: `Better Playwriter/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/version/', (c) => {
      return c.json({
        Browser: `Better Playwriter/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/list', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json/list/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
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

  // ============================================================================
  // Remote control dials — outbound extension connections through traforo.
  //
  // The user's extension exposes its /extension protocol behind a unique tunnel
  // URL (icon menu Share browser…). The relay dials that URL and registers
  // the socket as a normal extension connection. Sessions reference it via
  // Hashed `remote:` stable keys let sessions survive tunnel reconnects (extension
  // service worker restarts, network blips). See remote-control.ts.
  // ============================================================================

  type RemoteDial = {
    urlKey: string
    wsUrl: string
    stableKey: string
    ws: NodeWebSocket | null
    closed: boolean
    retryTimer: ReturnType<typeof setTimeout> | null
    sessionIds: Set<string>
    /** Consecutive dials that closed before any message. Drives the backoff. */
    failedAttempts: number
    /** When the current streak of failed dials started. */
    offlineSince: number | null
  }
  const remoteDials = new Map<string, RemoteDial>()
  const sessionRemoteUrlKeys = new Map<string, string>()

  // A dial with no socket and no retry timer gave up. Every failed dial wakes
  // the tunnel's Durable Object, so offline ids back off and then stop.
  function startRemoteDial(dial: RemoteDial): void {
    if (dial.closed) {
      return
    }
    const connectionId = `remote_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const handlers = createExtensionSocketHandlers({
      connectionId,
      initialInfo: { browser: 'Remote browser' },
      stableKeyOverride: dial.stableKey,
    })
    logger?.log(pc.blue('Dialing remote extension'))
    const socket = new NodeWebSocket(dial.wsUrl)
    dial.ws = socket
    const adapter: relayState.ExtensionSocket = {
      send(payload) {
        socket.send(payload)
      },
      close(code, reason) {
        socket.close(code ?? 1000, reason)
      },
      ping() {
        if (socket.readyState === NodeWebSocket.OPEN) {
          socket.ping()
        }
      },
    }
    let opened = false
    // `open` fires even for 4008 (HTTP 101, then close), so only a message proves the tunnel works.
    let receivedMessage = false

    socket.on('open', () => {
      opened = true
      handlers.onOpen(adapter)
    })
    socket.on('message', (raw, isBinary) => {
      if (!receivedMessage) {
        receivedMessage = true
        dial.failedAttempts = 0
        dial.offlineSince = null
      }
      const payload = isBinary ? (raw as Buffer) : raw.toString()
      void handlers.onMessage(payload, adapter)
    })
    socket.on('error', () => {
      diagnostics?.('extension.open', 'failed', undefined, labels.get(connectionId))
      logger?.error('Remote extension dial error')
    })
    socket.on('close', (code, reason) => {
      dial.ws = null
      if (opened) {
        handlers.onClose({ code, reason: reason.toString() })
      }
      if (dial.closed) {
        return
      }
      if (!receivedMessage) {
        dial.failedAttempts++
        dial.offlineSince ??= Date.now()
      }
      if (dial.offlineSince !== null && Date.now() - dial.offlineSince >= REMOTE_DIAL_GIVE_UP_MS) {
        logger?.log(pc.yellow(`Remote extension unreachable since ${new Date(dial.offlineSince).toISOString()}, stopped dialing until a session uses it`))
        return
      }
      const retryMs = getRemoteDialRetryMs({ closeCode: code, failedAttempts: dial.failedAttempts })
      logger?.log(pc.yellow(`Remote extension dial closed (code=${code}), retrying in ${retryMs}ms`))
      dial.retryTimer = setTimeout(() => {
        dial.retryTimer = null
        startRemoteDial(dial)
      }, retryMs)
    })
  }

  async function connectRemoteExtension({ url, sessionId }: { url: string; sessionId: string }): Promise<relayState.ExtensionEntry> {
    const { wsUrl } = parseRemoteControlUrl(url, { baseUrl: readEnv('REMOTE_URL') ?? null })
    // Key by the dialed wsUrl: it is unique per tunnel id in every accepted input
    // form, so two shared browsers on one host never collapse into one dial.
    const urlKey = wsUrl
    const stableKey = `remote:${crypto.createHash('sha256').update(urlKey).digest('hex')}`

    let dial = remoteDials.get(urlKey)
    if (dial) {
      wakeRemoteDial(dial)
    } else {
      dial = {
        urlKey,
        wsUrl,
        stableKey,
        ws: null,
        closed: false,
        retryTimer: null,
        sessionIds: new Set(),
        failedAttempts: 0,
        offlineSince: null,
      }
      remoteDials.set(urlKey, dial)
      startRemoteDial(dial)
    }
    // Own the dial while waiting, so an overlapping failed request cannot close it.
    dial.sessionIds.add(sessionId)
    sessionRemoteUrlKeys.set(sessionId, urlKey)

    // Wait for the tunnel roundtrip: dial → traforo → extension hello + Target.attachedToTarget.
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const entry = relayState.findExtensionByStableKey(store.getState(), stableKey)
      if (entry?.ws && entry.connectedTargets.size > 0) {
        return entry
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    // A failed `session new` must not leave the dial redialing forever.
    releaseRemoteDialForSession(sessionId)
    const entry = relayState.findExtensionByStableKey(store.getState(), stableKey)
    if (entry?.ws) {
      // Connected but no tab announced yet — surface a clear error.
      throw new Error(
        'Connected to the remote browser but no tab was announced. The user may have revoked remote control. Ask them to click the Remote control button again and share a fresh id.',
      )
    }
    throw new Error(
      'Could not reach the remote browser. Check that the Remote control button is still active and that the id is correct. Sharing dies when the user clicks Stop sharing or closes the browser.',
    )
  }

  function releaseRemoteDialForSession(sessionId: string): void {
    const urlKey = sessionRemoteUrlKeys.get(sessionId)
    if (!urlKey) {
      return
    }
    sessionRemoteUrlKeys.delete(sessionId)
    const dial = remoteDials.get(urlKey)
    if (!dial) {
      return
    }
    dial.sessionIds.delete(sessionId)
    if (dial.sessionIds.size > 0) {
      return
    }
    logger?.log(pc.yellow('Closing remote extension dial because no sessions remain'))
    closeRemoteDial(dial, 'No sessions left')
  }

  /** Using a session dials now, with a fresh backoff, even if the dial gave up. */
  function wakeRemoteDialForSession(sessionId: string): void {
    const urlKey = sessionRemoteUrlKeys.get(sessionId)
    const dial = urlKey ? remoteDials.get(urlKey) : undefined
    if (dial) {
      wakeRemoteDial(dial)
    }
  }

  function wakeRemoteDial(dial: RemoteDial): void {
    if (dial.closed || dial.ws) {
      return
    }
    if (dial.retryTimer) {
      clearTimeout(dial.retryTimer)
      dial.retryTimer = null
    }
    dial.failedAttempts = 0
    dial.offlineSince = null
    startRemoteDial(dial)
  }

  function closeRemoteDial(dial: RemoteDial, reason: string): void {
    dial.closed = true
    if (dial.retryTimer) {
      clearTimeout(dial.retryTimer)
      dial.retryTimer = null
    }
    dial.ws?.close(1000, reason)
    if (remoteDials.get(dial.urlKey) === dial) {
      remoteDials.delete(dial.urlKey)
    }
  }

  function closeAllRemoteDials(): void {
    for (const dial of [...remoteDials.values()]) {
      closeRemoteDial(dial, 'Relay shutting down')
    }
    sessionRemoteUrlKeys.clear()
  }

  // ============================================================================
  // CLI Execute Endpoints - For stateful code execution via CLI
  // ============================================================================

  const savedSessionsFile = sessionCounterFile ? sessionCounterFile.replace(/(\.json)?$/, '.sessions.json') : undefined
  const savedSessions = readSavedSessions(savedSessionsFile)
  /** --human-input of each session that set it; other sessions follow their browser (see shouldHumanizeInput) */
  const humanInputBySession = new Map<string, boolean>()
  for (const record of savedSessions.values()) {
    if (record.humanInput !== undefined) humanInputBySession.set(record.id, record.humanInput)
  }
  const restoredSessions = new Set(savedSessions.keys())
  const savedOwners = new Map([...savedSessions.values()].map((session) => [session.ownerKey, session.id]))
  const assignedTabs = new Map<string, string>()
  const assignmentKey = (extensionKey: string, targetId: string) => extensionKey + '\0' + targetId
  for (const record of savedSessions.values()) {
    for (const targetId of record.assignedTargets ?? []) assignedTabs.set(assignmentKey(record.extensionKey, targetId), record.id)
  }
  let nextSessionNumber = readSessionCounter(sessionCounterFile)
  for (const id of savedSessions.keys()) nextSessionNumber = Math.max(nextSessionNumber, Number(id) + 1)

  function saveSessionRecord(record: SavedSession): void {
    if (!savedSessionsFile) return
    const next = new Map(savedSessions).set(record.id, record)
    writeSavedSessions(savedSessionsFile, [...next.values()].filter((session) => !deletingSessions.has(session.id)))
    savedSessions.set(record.id, record)
    savedOwners.set(record.ownerKey, record.id)
  }

  function removeSavedSessionOnDisk(sessionId: string): void {
    const record = savedSessions.get(sessionId)
    if (!savedSessionsFile || !record) return
    writeSavedSessions(savedSessionsFile, [...savedSessions.values()].filter((session) => !deletingSessions.has(session.id)))
  }

  function forgetSavedSession(sessionId: string): void {
    const record = savedSessions.get(sessionId)
    if (!record) return
    savedSessions.delete(sessionId)
    savedOwners.delete(record.ownerKey)
    restoredSessions.delete(sessionId)
  }

  function takeRestoredSessionNotice(sessionId: string): string | undefined {
    if (restoredSessions.delete(sessionId)) {
      return '[Session restored] The relay restarted. Your session ID was kept and JavaScript state was cleared. Check context.pages() for the tabs still connected in Chrome.'
    }
  }

  function allocateSessionId(): string {
    const sessionId = String(nextSessionNumber++)
    writeSessionCounter({ filePath: sessionCounterFile, next: nextSessionNumber, logger })
    return sessionId
  }

  // Why a session of this relay process ended, so a later call does not blame a restart.
  const endedSessions = new Map<string, string>()
  function rememberEndedSession(sessionId: string, reason: string): void {
    endedSessions.set(sessionId, reason)
    if (endedSessions.size > 500) endedSessions.delete(endedSessions.keys().next().value!)
  }

  function sessionNotFoundMessage(sessionId: string): string {
    const ended = endedSessions.get(sessionId)
    if (ended) {
      return `Session ${sessionId} was ${ended}. Run 'better-playwriter session new' to get a new one.`
    }
    if (Number(sessionId) < nextSessionNumber) {
      return `Session ${sessionId} ended or was lost when the relay restarted. Run 'better-playwriter session new' to get a new one.`
    }
    return `Session ${sessionId} not found. Run 'better-playwriter session new' first.`
  }

  /** Persisted sessions retain their original key. Other sessions are unique to this relay process. */
  const ownershipKey = (sessionId: string) => savedSessions.get(sessionId)?.ownerKey ?? `${relayInstanceId}:${sessionId}`
  function sessionForOwnerKey(key: string): string | undefined {
    return savedOwners.get(key) ?? (key.startsWith(relayInstanceId + ':') ? key.slice(relayInstanceId.length + 1) : undefined)
  }


  // Lazy-load ExecutorManager to avoid circular imports and only when needed
  let executorManager: ExecutorManager | null = null

  const getExecutorManager = async () => {
    if (!executorManager) {
      const { ExecutorManager } = await import('./executor.js')
      // Pass config instead of URL so executor can generate unique client IDs for each connection
      if (!executorManager) {
        const manager = new ExecutorManager({
          cdpConfig: { host: '127.0.0.1', port, token },
          logger: logger || { log: console.error, error: console.error },
        })
        for (const record of savedSessions.values()) {
          manager.getExecutor({
            sessionId: record.id,
            cwd: record.cwd ?? undefined,
            tabGroup: record.tabGroup ?? undefined,
            tabGroupColor: record.tabGroupColor ?? undefined,
            patchright: record.patchright,
            sessionMetadata: { extensionId: record.extensionKey, browser: record.browser, profile: null },
          })
        }
        executorManager = manager
      }
    }
    return executorManager
  }

  function assignedTabSession(extension: relayState.ExtensionEntry, target: relayState.ConnectedTarget): string | undefined {
    if (!assignedTabs.size) return
    let ancestor: relayState.ConnectedTarget | undefined = target
    while (ancestor) {
      const sessionId = assignedTabs.get(assignmentKey(extension.stableKey, ancestor.targetId))
      if (sessionId) return sessionId
      const { parentSessionId, targetInfo: { openerId } } = ancestor
      if (parentSessionId && parentSessionId !== ancestor.sessionId) {
        ancestor = extension.connectedTargets.get(parentSessionId)
      } else if (openerId && openerId !== ancestor.targetId) {
        ancestor = [...extension.connectedTargets.values()].find((candidate) => candidate.targetId === openerId)
      } else {
        return
      }
    }
  }

  function assignedPageSnapshot(extension: relayState.ExtensionEntry) {
    return [...extension.connectedTargets.values()]
      .filter((target) => target.targetInfo.type === 'page')
      .map((target) => ({ target, owner: assignedTabSession(extension, target) }))
  }

  function notifyTabAssignments(extensionKey: string): void {
    const extension = getExtensionConnection(extensionKey)
    if (!extension?.capabilities.has(TAB_ASSIGNMENT_CAPABILITY) || relayState.isRemoteExtension(extension)) return
    const choices: TabAssignmentChoice[] = (executorManager?.listSessions() ?? [])
      .filter((session) => session.extensionId === extensionKey && !sharedTabSessionIds.has(session.id) && !deletingSessions.has(session.id))
      .map(({ id, tabGroup }) => ({ sessionId: id, label: tabGroup ? `${tabGroup} (${id})` : `Session ${id}` }))
    const prefix = assignmentKey(extensionKey, '')
    const assignments = [...assignedTabs].flatMap(([key, sessionId]) =>
      key.startsWith(prefix) ? [{ targetId: key.slice(prefix.length), sessionId }] : [],
    )
    try {
      extension.ws?.send(JSON.stringify({ method: 'tabAssignmentOptions', params: { choices, assignments } }))
    } catch (error) {
      logger?.error('Could not send tab assignment options:', error)
    }
  }

  function announceTabAssignment(
    extension: relayState.ExtensionEntry,
    target: relayState.ConnectedTarget,
    previous: string | undefined,
    next: string | null,
  ): void {
    for (const client of store.getState().playwrightClients.values()) {
      if (client.extensionId !== extension.id || scopedRecorderClients.has(client.id)) continue
      const sawTarget = !previous || client.sessionId === previous
      const seesTarget = !next || client.sessionId === next
      if (sawTarget === seesTarget) continue
      sendToPlaywright({
        clientId: client.id,
        source: 'server',
        message: seesTarget
          ? { method: 'Target.attachedToTarget', params: {
            sessionId: target.sessionId,
            targetInfo: { ...target.targetInfo, attached: true },
            waitingForDebugger: false,
          } }
          : { method: 'Target.detachedFromTarget', params: { sessionId: target.sessionId, targetId: target.targetId } },
      })
    }
  }

  function changeTabAssignment(manager: ExecutorManager, connectionId: string, targetId: string, sessionId: string | null): void {
    const extension = store.getState().extensions.get(connectionId)
    if (!extension || getExtensionConnection(extension.stableKey)?.id !== connectionId) {
      throw new Error('The browser disconnected. Try again.')
    }
    const target = [...extension.connectedTargets.values()].find((candidate) => candidate.targetId === targetId)
    if (!target || target.targetInfo.type !== 'page' || target.ownerKey) {
      throw new Error('Connect a tab you opened in Chrome to assign it to a session.')
    }
    if (sessionId && (manager.getSession(sessionId)?.getSessionMetadata().extensionId !== extension.stableKey ||
      sharedTabSessionIds.has(sessionId) || deletingSessions.has(sessionId))) {
      throw new Error('The selected session is unavailable in this Chrome profile.')
    }
    const key = assignmentKey(extension.stableKey, targetId)
    const previous = assignedTabs.get(key)
    if ((previous ?? null) === sessionId) return
    if (savedSessionsFile && ((previous && savedSessions.has(previous)) || (sessionId && savedSessions.has(sessionId)))) {
      const records = new Map(savedSessions)
      for (const id of [previous, sessionId]) {
        if (!id) continue
        const record = records.get(id)
        if (!record) continue
        const tabs = (record.assignedTargets ?? []).filter((tab) => tab !== targetId)
        if (id === sessionId) tabs.push(targetId)
        records.set(id, { ...record, assignedTargets: tabs })
      }
      writeSavedSessions(savedSessionsFile, [...records.values()].filter((record) => !deletingSessions.has(record.id)))
      for (const [id, record] of records) savedSessions.set(id, record)
    }
    const pages = assignedPageSnapshot(extension)
    if (sessionId) assignedTabs.set(key, sessionId)
    else assignedTabs.delete(key)
    for (const { target, owner } of pages) {
      const next = assignedTabSession(extension, target)
      if (owner !== next) announceTabAssignment(extension, target, owner, next ?? null)
    }
    notifyTabAssignments(extension.stableKey)
  }

  function releaseSessionAssignments(sessionId: string, extensionKey: string): void {
    const extension = getExtensionConnection(extensionKey)
    const pages = extension ? assignedPageSnapshot(extension) : []
    for (const [key, owner] of assignedTabs) {
      if (owner === sessionId) assignedTabs.delete(key)
    }
    if (extension) {
      for (const { target, owner } of pages) {
        const next = assignedTabSession(extension, target)
        if (owner !== next) announceTabAssignment(extension, target, owner, next ?? null)
      }
    }
    notifyTabAssignments(extensionKey)
  }

  // ============================================================================
  // Security middleware for privileged HTTP routes (/cli/*, /recorder/*, /mcp-log)
  //
  // CORS alone does NOT prevent cross-origin POST attacks. Browsers skip the
  // preflight for "simple" requests (POST + Content-Type: text/plain), so a
  // malicious website can fire-and-forget a POST to localhost:19988/cli/execute
  // and the code executes before CORS even enters the picture.
  //
  // Three layers of defense:
  // 1. Sec-Fetch-Site: browsers set this forbidden header on every request.
  //    If present and not "same-origin"/"none", it's a cross-origin browser
  //    request → reject. Node.js clients don't send it → unaffected.
  // 2. Content-Type must be application/json on POST. This forces a CORS
  //    preflight as a fallback, which our CORS policy already blocks.
  // 3. When token mode is enabled (remote access), require the token on EVERY
  //    request, including loopback. Tunnel agents (traforo, ngrok, cloudflared)
  //    forward public traffic from 127.0.0.1, so a loopback bypass would be
  //    a full auth bypass. In-process callers attach the token themselves
  //    via PLAYWRITER_TOKEN env (set by the `serve` command at startup).
  // ============================================================================
  const privilegedRouteMiddleware = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    // Block cross-origin browser requests via Sec-Fetch-Site header.
    // Browsers always set this forbidden header; it cannot be spoofed.
    // Non-browser clients (Node.js, curl, MCP) don't send it.
    // Exception: recorder start and stop from our extension. The toolbar
    // service worker fetch is chrome-extension:// → 127.0.0.1, so Sec-Fetch-Site is
    // cross-site. Browsers always send Origin on POST, so websites cannot pass this.
    const secFetchSite = c.req.header('sec-fetch-site')
    const isRecorderToggle = /^\/recorder\/(?:tab\/)?(?:start|stop)$/.test(c.req.path)
    const isCrossOrigin = Boolean(secFetchSite) && secFetchSite !== 'same-origin' && secFetchSite !== 'none'
    if (isCrossOrigin && !(isRecorderToggle && isOurExtensionOrigin(c.req.header('origin')))) {
      logger?.log(pc.red(`Rejecting ${c.req.path}: cross-origin browser request (Sec-Fetch-Site: ${secFetchSite})`))
      return c.text('Forbidden - Cross-origin requests not allowed', 403)
    }

    // Require application/json on POST to force CORS preflight as backup defense.
    // Compare the exact media type: `text/plain;x=application/json` is still a
    // "simple request" that skips preflight.
    if (c.req.method === 'POST') {
      const contentType = c.req.header('content-type') || ''
      if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
        logger?.log(pc.red(`Rejecting ${c.req.path}: Content-Type must be application/json, got: ${contentType}`))
        return c.text('Content-Type must be application/json', 415)
      }
    }

    // When token mode is enabled (remote/serve mode), require authentication
    // on EVERY request, including loopback. Earlier versions bypassed the
    // check for 127.0.0.1/::1 to spare in-process callers, but that's unsafe:
    // when the relay is fronted by a tunnel agent (traforo, ngrok, cloudflared,
    // etc.) running as a local process, every public request reaches the relay
    // from 127.0.0.1 and would skip auth. In-process callers must instead
    // attach the token themselves — they read PLAYWRITER_TOKEN from env, which
    // the `serve` command sets at startup.
    if (token && !hasValidToken(c)) {
      logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
      return c.text('Unauthorized', 401)
    }

    return next()
  }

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

  app.post('/mcp-log', async (c) => {
    try {
      const body = await c.req.json()
      const level = typeof body?.level === 'string' ? body.level : 'log'
      const args = Array.isArray(body?.args) ? body.args : []
      if (level === 'error' || level === 'warn') diagnostics?.('mcp.log', level === 'error' ? 'failed' : 'warning')
      const logFn = level === 'error' ? logger?.error : logger?.log
      const prefix = pc.red(`[MCP] [${level.toUpperCase()}]`)
      logFn?.(prefix, ...args)
      return c.json({ ok: true })
    } catch {
      return c.json({ ok: false }, 400)
    }
  })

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
    return c.json({ next: nextSessionNumber })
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
  const deletingSessions = new Set<string>()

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

  // Push a fire-and-forget notification to all connected extensions.
  // No `id` field = no response expected; the extension handles it as a one-way event.
  function notifyExtensionRecorderState(recording: boolean): void {
    const message = JSON.stringify({ method: 'setRecorderState', params: { recording } })
    for (const ext of store.getState().extensions.values()) {
      ext.ws?.send(message)
    }
  }

  // ============================================================================
  // Action Record Endpoints - Record user interactions as a JSON array for skill
  // generation (playwriter recorder start/stop). Runs inside the relay daemon so
  // recording survives CLI exits. Events persist in ~/.better-playwriter/recordings/.
  // ============================================================================

  // Memoized as a promise so concurrent first calls share one manager instance
  let actionRecordingManagerPromise: Promise<import('./action-recorder.js').ActionRecordingManager> | null = null
  const getActionRecordingManager = () => {
    if (!actionRecordingManagerPromise) {
      actionRecordingManagerPromise = import('./action-recorder.js').then(({ ActionRecordingManager }) => {
        return new ActionRecordingManager({
          logger: logger || { log: console.error, error: console.error },
          onActiveChanged: (active) => {
            notifyExtensionRecorderState(active)
          },
        })
      })
      // Don't cache a rejected import forever; allow the next call to retry
      actionRecordingManagerPromise.catch(() => {
        actionRecordingManagerPromise = null
      })
    }
    return actionRecordingManagerPromise
  }

  // RecordingError carries an HTTP status code hint (409 duplicate, 404 missing, 400 ambiguous)
  const recordingErrorStatus = (error: unknown): 400 | 404 | 409 | 500 => {
    const statusCode = (error as { statusCode?: number }).statusCode
    if (statusCode === 400 || statusCode === 404 || statusCode === 409) {
      return statusCode
    }
    return 500
  }

  function notifyTabRecorderState({ extensionKey, targetId, recordingId }: {
    extensionKey: string
    targetId: string
    recordingId: string | null
  }) {
    try {
      getExtensionConnection(extensionKey)?.ws?.send(JSON.stringify({
        method: 'setTabRecorderState',
        params: { targetId, recordingId },
      }))
    } catch (error) {
      logger?.error('Could not notify extension of recording state:', error)
    }
  }

  // A distinct route ensures a new extension never silently falls back to recording
  // a whole browser context when it is paired with an older relay.
  app.post('/recorder/tab/start', async (c) => {
    const body = await c.req.json<{ installId?: string; targetId?: string }>().catch(() => null)
    if (!body || typeof body.installId !== 'string' || !body.installId || typeof body.targetId !== 'string' || !body.targetId) {
      return c.json({ error: 'The Chrome profile and tab are required.' }, 400)
    }
    const { installId, targetId } = body
    const extension = relayState.getLocalExtensions(store.getState()).find((entry) => entry.info.installId === installId && entry.ws)
    const target = [...(extension?.connectedTargets.values() ?? [])].find((entry) => {
      return entry.targetId === targetId && entry.targetInfo.type === 'page' && !isRestrictedTarget(entry.targetInfo)
    })
    if (!extension || !target) {
      return c.json({ error: 'The selected tab is no longer connected. Reconnect it and try again.' }, 404)
    }
    const extensionKey = extension.stableKey
    if ([...scopedRecorderClients.values()].some((entry) => entry.extensionKey === extensionKey && entry.targetId === targetId)) {
      return c.json({ error: 'This tab already has an active recording.' }, 409)
    }

    const url = new URL(getCdpUrl({ port, token, extensionId: extensionKey }))
    const clientId = crypto.randomUUID()
    url.pathname = `/cdp/${clientId}`
    const scope: { extensionKey: string; targetId: string; recordingId?: string } = { extensionKey, targetId }
    scopedRecorderClients.set(clientId, scope)
    let browser: import('./playwright-import.js').Browser | undefined
    let closing: Promise<void> | undefined
    const closeConnection = () => {
      closing ??= (async () => {
        if (scope.recordingId) {
          scope.recordingId = undefined
          notifyTabRecorderState({ extensionKey, targetId, recordingId: null })
        }
        try {
          await browser?.close()
        } catch (error) {
          logger?.error('Could not disconnect the tab recorder:', error)
        } finally {
          scopedRecorderClients.delete(clientId)
        }
      })()
      return closing
    }
    try {
      const { getChromium } = await import('./playwright-import.js')
      const chromium = await getChromium()
      browser = await chromium.connectOverCDP(url.toString(), { timeout: 10_000, noDefaults: true })
      const context = browser.contexts()[0]
      const page = context?.pages().find((candidate) => candidate.targetId() === targetId)
      if (!page || page.isClosed()) {
        await closeConnection()
        return c.json({ error: 'The selected tab is no longer connected. Reconnect it and try again.' }, 404)
      }
      const manager = await getExecutorManager()
      const recordingManager = await getActionRecordingManager()
      const sameProfile = manager.listSessions().filter((session) => session.extensionId === extensionKey)
      const chosenSession = assignedTabSession(extension, target)
      const owningSession = sameProfile.find((session) => session.id === chosenSession || ownershipKey(session.id) === target.ownerKey)
      const existingSession = owningSession || sameProfile.find((session) => !recordingManager.activeRecordingForSession(session.id))
      let sessionId = existingSession && !recordingManager.activeRecordingForSession(existingSession.id) ? existingSession.id : null
      if (!sessionId) {
        sessionId = allocateSessionId()
        manager.getExecutor({
          sessionId,
          sessionMetadata: {
            extensionId: extensionKey,
            browser: extension.info.browser || null,
            profile: { email: extension.info.email || '', id: extension.info.id || '', label: '' },
          },
        })
      }
      const recorder = await recordingManager.start({ context, page, sessionId, onDidStop: closeConnection })
      if (!closing) {
        scope.recordingId = recorder.recordingId
        notifyTabRecorderState({ extensionKey, targetId, recordingId: recorder.recordingId })
      }
      return c.json({ recordingId: recorder.recordingId, sessionId, file: recorder.filePath })
    } catch (error) {
      await closeConnection()
      logger?.error('Tab recorder start failed:', error)
      return c.json({ error: (error as Error).message }, recordingErrorStatus(error))
    }
  })

  app.post('/recorder/tab/stop', async (c) => {
    const body = await c.req.json<{ installId?: string; targetId?: string; recordingId?: string }>().catch(() => null)
    if (!body || typeof body.installId !== 'string' || !body.installId || typeof body.targetId !== 'string' || !body.targetId || typeof body.recordingId !== 'string' || !body.recordingId) {
      return c.json({ error: 'The Chrome profile, tab and recording ID are required.' }, 400)
    }
    const extension = relayState.getLocalExtensions(store.getState()).find((entry) => entry.info.installId === body.installId && entry.ws)
    const scope = [...scopedRecorderClients.values()].find((entry) => {
      return entry.extensionKey === extension?.stableKey && entry.targetId === body.targetId && entry.recordingId === body.recordingId
    })
    if (!scope) {
      return c.json({ error: 'This tab is no longer recording.' }, 404)
    }
    try {
      const recordingManager = await getActionRecordingManager()
      return c.json(await recordingManager.stop({ recordingId: body.recordingId }))
    } catch (error) {
      return c.json({ error: (error as Error).message }, recordingErrorStatus(error))
    }
  })

  app.post('/recorder/start', async (c) => {
    let body: { sessionId?: string | number }
    try {
      body = await c.req.json()
    } catch {
      body = {}
    }
    try {
      const manager = await getExecutorManager()
      const recordingManager = await getActionRecordingManager()
      const { pickRecorderStartSession } = await import('./action-recorder.js')
      // Toolbar sends no sessionId. Never fail on many sessions: reuse a free
      // extension session, or create one. Session pick does not matter for
      // playback; the agent chooses the recording at stop time by page URL.
      const pick = pickRecorderStartSession({
        explicitSessionId: normalizeSessionId(body.sessionId) || undefined,
        sessions: manager.listSessions(),
        busySessionIds: recordingManager.list().map((recording) => {
          return recording.sessionId
        }),
      })
      const sessionId: string = (() => {
        if (pick.kind === 'use') {
          return pick.sessionId
        }
        const conn = getExtensionConnection(null, {
          allowFallback: relayState.getLocalExtensions(store.getState()).length === 1,
        })
        if (!conn) {
          throw new Error('Extension is not connected. Enable Better Playwriter on a tab first.')
        }
        const createdId = allocateSessionId()
        manager.getExecutor({
          sessionId: createdId,
          sessionMetadata: {
            extensionId: conn.stableKey,
            browser: conn.info.browser || null,
            profile: conn.info ? { email: conn.info.email || '', id: conn.info.id || '', label: '' } : null,
          },
        })
        return createdId
      })()
      const executor = manager.getSession(sessionId)
      if (!executor) {
        return c.json({ error: sessionNotFoundMessage(sessionId) }, 404)
      }
      const recorder = await executor.withBrowserContext({
        operation: async (context) => {
          return recordingManager.start({ context, sessionId })
        },
      })
      return c.json({ recordingId: recorder.recordingId, sessionId, file: recorder.filePath })
    } catch (error: any) {
      logger?.error('Record start endpoint error:', error)
      return c.json({ error: error.message }, recordingErrorStatus(error))
    }
  })

  app.post('/recorder/stop', async (c) => {
    try {
      const body: { recordingId?: string | number } = await c.req.json().catch(() => ({}))
      const recordingId = normalizeSessionId(body.recordingId)
      const recordingManager = await getActionRecordingManager()
      const result = await recordingManager.stop({ recordingId: recordingId || undefined })
      return c.json(result)
    } catch (error: any) {
      const recordings = (error as { recordings?: unknown }).recordings
      return c.json(
        recordings ? { error: error.message, recordings } : { error: error.message },
        recordingErrorStatus(error),
      )
    }
  })

  app.get('/recorder/status', async (c) => {
    const recordingManager = await getActionRecordingManager()
    return c.json({ recordings: recordingManager.list() })
  })

  // Serve recorded events so `recorder events` works against a remote relay
  // (the events file lives on the relay's machine, not the CLI's)
  app.get('/recorder/events/:id', async (c) => {
    const { recordingFilePath, latestRecordingId } = await import('./action-recorder.js')
    // 'latest' resolves to the most recent recording so the CLI can omit the id
    const param = c.req.param('id')
    if (param !== 'latest' && !/^\d+$/.test(param)) {
      return c.json({ error: 'Invalid recording id' }, 400)
    }
    const recordingId = param === 'latest' ? latestRecordingId() : param
    if (!recordingId) {
      return c.json({ error: 'No recordings found' }, 404)
    }
    const filePath = recordingFilePath(recordingId)
    try {
      const content = await fs.promises.readFile(filePath, 'utf-8')
      return c.text(content)
    } catch {
      return c.json({ error: `Recording ${recordingId} not found` }, 404)
    }
  })

  // Headless sessions each hold a context in one shared local Chrome. Agents often never
  // run `session delete`, so delete idle ones; Chrome exits with the last headless session.
  const HEADLESS_IDLE_TIMEOUT_MS = 30 * 60 * 1000
  const headlessIdleInterval = setInterval(async () => {
    try {
      const deleted = (await executorManager?.deleteIdleHeadlessSessions({ idleTimeoutMs: HEADLESS_IDLE_TIMEOUT_MS })) ?? []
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

      const disposePromise = executorManager?.disposeAll()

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
