import type { HttpBindings } from '@hono/node-server'
import type { Hono } from 'hono'
import pc from 'picocolors'
import { appendSessionToWsUrl } from '../chrome-discovery.js'
import { EXECUTION_BADGE_CAPABILITY, type ExecutionBadgeMessage } from '../execution-protocol.js'
import {
  ExecutionRuns,
  createExecutionId,
  executionStatus,
  getExecutionRelayId,
  isExecutionId,
  sameExecutionTarget,
  type ExecutionRun,
} from '../execution-runs.js'
import type { ExecutorManager } from '../executor.js'
import {
  bucketRequestedTimeout,
  type DiagnosticRecorder,
  type ExtensionLabel,
} from '../local-diagnostics.js'
import {
  DEFAULT_TAB_GROUP_TITLE,
  REMOTE_TAB_GROUP_TITLE,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
  type CloseTabsForKeyResult,
  type UpdateTabGroupResult,
} from '../protocol.js'
import * as relayState from '../relay-state.js'
import { readEnv } from '../runtime-config.js'
import type { SavedSession } from '../saved-sessions.js'
import { recordExecute, trackEvent, type SessionKind } from '../telemetry.js'
import { normalizeSessionId } from './constants.js'
import type { GetExtensionConnectionFn, RelayLogger, SendToExtensionFn } from './context.js'
import type { RelayAppEnv } from './http-security.js'

type TabCleanup = { closeCreatedTabs?: boolean; releaseCreatedTabs?: boolean }

export type RelayCliRoutesDeps = {
  relayInstanceId: string
  store: ReturnType<typeof relayState.createRelayStore>
  labels: Map<string, ExtensionLabel>
  diagnostics?: DiagnosticRecorder
  logger?: RelayLogger
  onDrained?: () => void
  closeRelayServer: () => void
  getExtensionConnection: GetExtensionConnectionFn
  sendToExtension: SendToExtensionFn
  connectRemoteExtension: (options: { url: string; sessionId: string }) => Promise<relayState.ExtensionEntry>
  wakeRemoteDialForSession: (sessionId: string) => void
  releaseRemoteDialForSession: (sessionId: string) => void
  startSessionExecute: (sessionId: string) => void
  endSessionExecute: (sessionId: string) => void
  executingSessions: Map<string, number>
  savedSessionsFile?: string
  savedSessions: Map<string, SavedSession>
  humanInputBySession: Map<string, boolean>
  sharedTabSessionIds: Set<string>
  deletingSessions: Set<string>
  getNextSessionNumber: () => number
  allocateSessionId: () => string
  ownershipKey: (sessionId: string) => string
  getExecutorManager: () => Promise<ExecutorManager>
  assignedTabSession: (extension: relayState.ExtensionEntry, target: relayState.ConnectedTarget) => string | undefined
  notifyTabAssignments: (extensionKey: string) => void
  releaseSessionAssignments: (sessionId: string, extensionId: string) => void
  saveSessionRecord: (record: SavedSession) => void
  removeSavedSessionOnDisk: (sessionId: string) => void
  forgetSavedSession: (sessionId: string) => void
  takeRestoredSessionNotice: (sessionId: string) => string | undefined
  rememberEndedSession: (sessionId: string, reason: string) => void
  sessionNotFoundMessage: (sessionId: string) => string
  getActionRecordingManagerPromise: () => Promise<{ activeRecordingForSession: (sessionId: string) => unknown } | null> | null
}

export function createCliRoutes(deps: RelayCliRoutesDeps) {
  const {
    relayInstanceId,
    store,
    labels,
    diagnostics,
    logger,
    onDrained,
    closeRelayServer,
    getExtensionConnection,
    sendToExtension,
    connectRemoteExtension,
    wakeRemoteDialForSession,
    releaseRemoteDialForSession,
    startSessionExecute,
    endSessionExecute,
    executingSessions,
    savedSessionsFile,
    savedSessions,
    humanInputBySession,
    sharedTabSessionIds,
    deletingSessions,
    getNextSessionNumber,
    allocateSessionId,
    ownershipKey,
    getExecutorManager,
    assignedTabSession,
    notifyTabAssignments,
    releaseSessionAssignments,
    saveSessionRecord,
    removeSavedSessionOnDisk,
    forgetSavedSession,
    takeRestoredSessionNotice,
    rememberEndedSession,
    sessionNotFoundMessage,
    getActionRecordingManagerPromise,
  } = deps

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
      closeRelayServer()
    }
  }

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

  function registerCliRoutes(app: Hono<RelayAppEnv>) {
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
      let finished = false
      const finishOnce = () => {
        if (finished) return
        finished = true
        finishExecute()
      }
      const outgoing = (c.env as Partial<HttpBindings> | undefined)?.outgoing
      if (outgoing && !outgoing.closed) {
        outgoing.once('close', finishOnce)
      }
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
          return c.json(
            {
              text: sessionNotFoundMessage(sessionId),
              images: [],
              screenshots: [],
              isError: true,
              executionOutcome: requestRelayId ? 'unknown' : 'not_sent',
            },
            404,
          )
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
        if (!outgoing || outgoing.closed) {
          finishOnce()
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
      return c.json({
        sessions: manager.listSessions().map((session) => {
          if (!session.extensionId) {
            const pages = manager.getSession(session.id)?.getConnectedPages()
            return { ...session, tabs: pages?.length ?? null, tabUrls: includeTabs ? pages?.map((page) => page.url()) : undefined }
          }
          const connected = getExtensionConnection(session.extensionId)
          const tabs = connected?.inventoryReady
            ? [...connected.connectedTargets.values()].filter(
                (target) =>
                  target.targetInfo.type === 'page' &&
                  (target.ownerKey === ownershipKey(session.id) || assignedTabSession(connected, target) === session.id),
              )
            : null
          const profile = connected?.info
          return {
            ...session,
            tabs: tabs?.length ?? null,
            tabUrls: includeTabs ? tabs?.map((target) => target.targetInfo.url) : undefined,
            profile: profile ? { email: profile.email || '', id: profile.id || '', label: '' } : session.profile,
          }
        }),
      })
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
        const { resolveSessionCwd } = await import('../executor.js')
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
            warning = 'Your Better Playwriter extension is too old to update existing tabs. New tabs will still use the new group settings.'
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

    app.post('/cli/session/prune', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as TabCleanup & { idleMs?: number }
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
        if (
          !extensionId ||
          relayState.isRemoteExtensionKey(extensionId) ||
          sharedTabSessionIds.has(id) ||
          deletingSessions.has(id) ||
          executingSessions.has(id) ||
          recordings?.activeRecordingForSession(id) ||
          (manager.getSession(id)?.idleMs() ?? 0) < idleMs
        ) {
          continue
        }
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
  }

  return {
    executionRuns,
    publishExecutionBadge,
    setExecutionTarget,
    getActiveExecutes: () => activeExecutes,
    registerCliRoutes,
  }
}
