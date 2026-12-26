import crypto from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Hono } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import pc from 'picocolors'
import type { CDPEventBase, Protocol } from '../cdp-types.js'
import type { CdpLogEntry } from '../cdp-log.js'
import { EXECUTION_BADGE_CAPABILITY, type CancelExecutionMessage } from '../execution-protocol.js'
import { isExecutionId, type ExecutionRun, type ExecutionRuns } from '../execution-runs.js'
import type { ExecutorManager } from '../executor.js'
import type { HumanInput } from '../human-input.js'
import {
  extensionCommandDiagnosticFields,
  extensionResponseErrorCode,
  type DiagnosticRecorder,
  type ExtensionLabel,
} from '../local-diagnostics.js'
import { RECORDER_AUTH_CAPABILITY, TAB_ASSIGNMENT_CAPABILITY, type ExtensionMessage } from '../protocol.js'
import * as relayState from '../relay-state.js'
import type { RemoteHelloMessage } from '../remote-control.js'
import { trackEvent } from '../telemetry.js'
import { EXTENSION_IDS } from '../utils.js'
import { DROPPED_CDP_EVENTS, NOISY_LOG_EVENTS, isRestrictedTarget } from './constants.js'
import type {
  CanClientSeeTargetFn,
  ExtensionSocketHandlers,
  GetExtensionConnectionFn,
  LogCdpMessageFn,
  RelayLogger,
  RelayTimeouts,
  SendToPlaywrightFn,
} from './context.js'
import { ALLOWED_HOSTS, isLoopbackRemoteAddress, parseHostname, type RelayAppEnv } from './http-security.js'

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

export function getExtensionInfoFromRequest(c: {
  req: { query: (name: string) => string | undefined }
}): relayState.ExtensionInfo {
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

export function getExtensionCapabilitiesFromRequest(c: {
  req: { query: (name: string) => string | undefined }
}): string[] {
  return (c.req.query('capabilities') || '')
    .split(',')
    .filter((capability) => {
      return Boolean(capability)
    })
}

export function getPageTargetForFrameId({
  extensionState,
  frameId,
}: {
  extensionState: relayState.ExtensionEntry
  frameId: string
}): relayState.ConnectedTarget | undefined {
  return Array.from(extensionState.connectedTargets.values()).find((target) => {
    return target.targetInfo.type === 'page' && target.frameIds.has(frameId)
  })
}

export type RelayExtensionSocketDeps = {
  store: ReturnType<typeof relayState.createRelayStore>
  emitter: EventEmitter
  timeouts: RelayTimeouts
  extensionRecorderToken?: string
  labels: Map<string, ExtensionLabel>
  labelKey?: Buffer
  diagnostics?: DiagnosticRecorder
  logger?: RelayLogger
  humanInput: HumanInput
  isStopping: () => boolean
  getExtensionConnection: GetExtensionConnectionFn
  canClientSeeTarget: CanClientSeeTargetFn
  sendToPlaywright: SendToPlaywrightFn
  sendTargetInfoChanged: (options: { extensionId: string; sessionId: string }) => void
  logCdpJson: (entry: CdpLogEntry) => void
  logCdpMessage: LogCdpMessageFn
  trackRuntimeEvent: (options: { extensionId: string; event: CDPEventBase }) => void
  forgetExtensionRuntimes: (extensionId: string) => void
  forgetTargetSessions: (options: { extensionId: string; sessionIds: Iterable<string> }) => void
  extensionDownloadBehavior: Map<string, Protocol.Browser.SetDownloadBehaviorRequest>
  applyDownloadBehaviorToTargets: (options: {
    extensionId: string
    behavior: Protocol.Browser.SetDownloadBehaviorRequest
    targetSessionIds?: string[]
  }) => Promise<void>
  screencasts: Map<string, { extensionId: string; sessionId: string; clients: Map<string, Protocol.Page.StartScreencastRequest> }>
  nativeRecordings: Map<string, { extensionId: string; sessionId: string; clientId: string; stream: string }>
  getExecutorManager: () => Promise<ExecutorManager>
  notifyTabAssignments: (extensionKey: string) => void
  changeTabAssignment: (manager: ExecutorManager, extensionId: string, targetId: string, sessionId: string | null) => void
  getExecutionRuns: () => ExecutionRuns
  publishExecutionBadge: (target: NonNullable<ExecutionRun['target']>) => void
}

export function createRelayExtensionSocket(deps: RelayExtensionSocketDeps) {
  const {
    store,
    emitter,
    timeouts,
    extensionRecorderToken,
    labels,
    labelKey,
    diagnostics,
    logger,
    humanInput,
    isStopping,
    getExtensionConnection,
    canClientSeeTarget,
    sendToPlaywright,
    sendTargetInfoChanged,
    logCdpJson,
    logCdpMessage,
    trackRuntimeEvent,
    forgetExtensionRuntimes,
    forgetTargetSessions,
    extensionDownloadBehavior,
    applyDownloadBehaviorToTargets,
    screencasts,
    nativeRecordings,
    getExecutorManager,
    notifyTabAssignments,
    changeTabAssignment,
    getExecutionRuns,
    publishExecutionBadge,
  } = deps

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
      diagnostics?.(
        'extension.command',
        outcome,
        ms,
        conn ? labels.get(conn.id) : undefined,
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

  // Shared handlers for extension connections. Used by the inbound /extension
  // WebSocket route and by outbound dials to remote-control tunnels: the relay
  // dials the tunnel URL and the extension answers with the exact same protocol
  // — only the dial direction inverts.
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

        // Check for existing connection with same stableKey and prepare to replace it
        const existingExt = relayState.findExtensionByStableKey(store.getState(), stableKey)
        const replacedExtensionId = existingExt && existingExt.id !== connectionId ? existingExt.id : undefined

        // State transition: add extension with ws handle included, and immediately
        // rebind clients from the replaced extension so commands route to the new
        // socket without waiting for the old socket's onClose event.
        store.setState((s) => {
          const added = relayState.addExtension(s, {
            id: connectionId,
            info: initialInfo,
            stableKey,
            ws,
            capabilities: initialCapabilities,
          })
          if (!replacedExtensionId) {
            return added
          }
          return relayState.rebindClientsToExtension(added, {
            fromExtensionId: replacedExtensionId,
            toExtensionId: connectionId,
          })
        })

        if (replacedExtensionId) {
          const previousDownloadBehavior = extensionDownloadBehavior.get(replacedExtensionId)
          if (previousDownloadBehavior && !extensionDownloadBehavior.has(connectionId)) {
            extensionDownloadBehavior.set(connectionId, previousDownloadBehavior)
          }
          logger?.log(pc.yellow(`Replacing extension connection for ${stableKey} (${replacedExtensionId} -> ${connectionId})`))
          if (existingExt?.ws) {
            existingExt.ws.close(4001, 'Extension Replaced')
          }
        }

        if (diagnostics && labelKey) {
          openedAt = performance.now()
          const label = {
            instance: crypto.createHmac('sha256', labelKey).update(stableKey).digest('hex').slice(0, 12),
            version: initialInfo.version,
          }
          labels.set(connectionId, label)
          diagnostics('extension.open', 'ok', undefined, label)
          ready = store.getState().extensions.get(connectionId)?.inventoryReady === true
          if (ready) diagnostics('extension.ready', 'unconfirmed', undefined, label)
          else {
            waitTimer = setTimeout(() => {
              if (!isStopping()) diagnostics('extension.wait', 'timeout', performance.now() - openedAt, label)
            }, 10_000).unref()
          }
        }
        startExtensionPing(connectionId)
        const ext = store.getState().extensions.get(connectionId)
        if (
          ext &&
          !relayState.isRemoteExtension(ext) &&
          ext.capabilities.has(RECORDER_AUTH_CAPABILITY) &&
          extensionRecorderToken
        ) {
          try {
            ws.send(JSON.stringify({ method: 'recorderAuth', params: { token: extensionRecorderToken } }))
          } catch (error) {
            logger?.log(pc.yellow(`[Server] Failed to send recorderAuth to extension ${connectionId}: ${String(error)}`))
          }
        }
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
            for (const target of getExecutionRuns().targetsForExtension(ext.stableKey)) {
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
          const run = getExecutionRuns().forTarget({ extensionKey: ext.stableKey, targetId })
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
          if (level === 'error' || level === 'warn') {
            diagnostics?.('extension.log', level === 'error' ? 'failed' : 'warning', undefined, labels.get(connectionId))
          }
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
              store.setState((s) =>
                relayState.addTarget(s, {
                  extensionId: connectionId,
                  sessionId: targetParams.sessionId,
                  targetId: targetParams.targetInfo.targetId,
                  targetInfo: targetParams.targetInfo,
                  ownerKey: currentExtState?.connectedTargets.get(incomingSessionId)?.ownerKey,
                  parentSessionId: incomingSessionId,
                }),
              )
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
            // Remote extensions namespace incoming keys with `remote:` to isolate them from local tabs;
            // strip that prefix on the dialing relay so ownership matches this relay's session keys.
            const normalizedOwnerKey =
              currentExtState &&
              relayState.isRemoteExtension(currentExtState) &&
              typeof ownerKey === 'string' &&
              ownerKey.startsWith('remote:')
                ? ownerKey.slice('remote:'.length)
                : ownerKey
            const parentSessionId = iframeOwnerSessionId ?? incomingSessionId
            const targetOwnerKey =
              targetParams.targetInfo.type === 'iframe' && parentSessionId
                ? currentExtState?.connectedTargets.get(parentSessionId)?.ownerKey
                : normalizedOwnerKey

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
            const foundSessionIds = relayState.findDetachedTargetSessionIds(store.getState(), {
              extensionId: connectionId,
              sessionId: detachParams.sessionId,
            })
            const removedSessionIds = foundSessionIds.length > 0 ? foundSessionIds : [detachParams.sessionId]
            forgetTargetSessions({ extensionId: connectionId, sessionIds: removedSessionIds })
            for (const sid of removedSessionIds) {
              humanInput.forget({ extensionId: connectionId, sessionId: sid })
            }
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
            const crashedSessionIds = relayState.findCrashedTargetSessionIds(store.getState(), {
              extensionId: connectionId,
              targetId: crashParams.targetId,
            })
            forgetTargetSessions({ extensionId: connectionId, sessionIds: crashedSessionIds })
            for (const sid of crashedSessionIds) {
              humanInput.forget({ extensionId: connectionId, sessionId: sid })
            }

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
            // Chrome emits Page.frameNavigated with type: 'BackForwardCacheRestore' when
            // restoring a page from BFCache without re-emitting Page.lifecycleEvent for
            // DOMContentLoaded/load. Synthesize them so Playwright's goBack/goForward
            // waitUntil handlers resolve instead of timing out after the page is already open.
            if (frameParams.type === 'BackForwardCacheRestore' && sessionId) {
              const timestamp = Date.now() / 1000
              for (const name of ['DOMContentLoaded', 'load'] as const) {
                sendToPlaywright({
                  message: {
                    sessionId,
                    method: 'Page.lifecycleEvent',
                    params: {
                      frameId: frameParams.frame.id,
                      loaderId: frameParams.frame.loaderId,
                      name,
                      timestamp,
                    },
                  } as CDPEventBase,
                  source: 'extension',
                  extensionId: connectionId,
                })
              }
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
        if (!isStopping() && label) {
          if (!ready) diagnostics?.('extension.ready', 'not_ready', performance.now() - openedAt, label)
          diagnostics?.(
            'extension.close',
            event.code === 4001 ? 'replaced' : event.code === 1000 || event.code === 1001 ? 'ok' : 'disconnected',
            performance.now() - openedAt,
            label,
          )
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
        const successorExtension = closingExtension ? successorCandidates[0] : undefined

        forgetExtensionRuntimes(connectionId)
        const closingDownloadBehavior = extensionDownloadBehavior.get(connectionId)
        extensionDownloadBehavior.delete(connectionId)
        if (successorExtension && closingDownloadBehavior && !extensionDownloadBehavior.has(successorExtension.id)) {
          extensionDownloadBehavior.set(successorExtension.id, closingDownloadBehavior)
        }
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

  function registerExtensionRoute(
    app: Hono<RelayAppEnv>,
    upgradeWebSocket: (...args: any[]) => any,
  ) {
    app.get(
      '/extension',
      (c, next) => {
        // 1. Host Validation: The extension endpoint must ONLY be accessed from localhost.
        // This prevents attackers on the network from hijacking the browser session
        // even if the server is exposed via 0.0.0.0.
        const info = getConnInfo(c)
        const remoteAddress = info.remote.address
        const isLocalhost = isLoopbackRemoteAddress(remoteAddress)

        if (!isLocalhost) {
          logger?.log(pc.red(`Rejecting /extension WebSocket from remote IP: ${remoteAddress}`))
          diagnostics?.('extension.open', 'forbidden')
          return c.text('Forbidden - Extension must be local', 403)
        }

        const hasForwardingHeaders = Boolean(
          c.req.header('x-forwarded-for') ||
            c.req.header('x-forwarded-host') ||
            c.req.header('forwarded') ||
            c.req.header('cf-connecting-ip'),
        )
        if (hasForwardingHeaders) {
          logger?.log(pc.red('Rejecting /extension WebSocket: proxy forwarding headers are not allowed'))
          diagnostics?.('extension.open', 'forbidden')
          return c.text('Forbidden - Extension must be local', 403)
        }

        const hostHeader = c.req.header('host')
        if (hostHeader !== undefined) {
          const hostname = parseHostname(hostHeader)
          if (!hostname || !ALLOWED_HOSTS.has(hostname)) {
            logger?.log(pc.red(`Rejecting /extension WebSocket with unexpected Host header: ${hostHeader || 'none'}`))
            diagnostics?.('extension.open', 'forbidden')
            return c.text('Forbidden - Invalid Host header', 403)
          }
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
      upgradeWebSocket((c: any) => {
        const incomingExtensionInfo = getExtensionInfoFromRequest(c)
        const incomingCapabilities = getExtensionCapabilitiesFromRequest(c)
        const connectionId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
        const handlers = createExtensionSocketHandlers({
          connectionId,
          initialInfo: incomingExtensionInfo,
          initialCapabilities: incomingCapabilities,
        })
        return {
          onOpen(_event: unknown, ws: relayState.ExtensionSocket) {
            handlers.onOpen(ws)
          },
          async onMessage(event: { data: string | ArrayBuffer | Buffer }, ws: relayState.ExtensionSocket) {
            await handlers.onMessage(event.data, ws)
          },
          onClose(event: { code?: number; reason?: string }) {
            handlers.onClose(event)
          },
          onError(event: unknown) {
            diagnostics?.('extension.command', 'disconnected', undefined, labels.get(connectionId))
            logger?.error('Extension WebSocket error:', event)
          },
        }
      }),
    )
  }

  return {
    sendToExtension,
    getPageTargetSessionIds,
    createExtensionSocketHandlers,
    registerExtensionRoute,
  }
}
