import crypto from 'node:crypto'
import fs from 'node:fs'
import type { Hono } from 'hono'
import type { ActionRecordingManager } from '../action-recorder.js'
import type { ExecutorManager } from '../executor.js'
import * as relayState from '../relay-state.js'
import { getCdpUrl } from '../utils.js'
import { isRestrictedTarget, normalizeSessionId } from './constants.js'
import type { RelayAppEnv } from './http-security.js'

export type RecorderRoutesDeps = {
  port: number
  token?: string
  store: ReturnType<typeof relayState.createRelayStore>
  getExtensionConnection: (
    extensionId?: string | null,
    options?: { allowFallback?: boolean },
  ) => relayState.ExtensionEntry | null
  scopedRecorderClients: Map<string, { extensionKey: string; targetId: string; recordingId?: string }>
  getExecutorManager: () => Promise<ExecutorManager>
  assignedTabSession: (extension: relayState.ExtensionEntry, target: relayState.ConnectedTarget) => string | undefined
  ownershipKey: (sessionId: string) => string
  allocateSessionId: () => string
  sessionNotFoundMessage: (sessionId: string) => string
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
}

export function registerRecorderRoutes(
  app: Hono<RelayAppEnv>,
  {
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
  }: RecorderRoutesDeps,
) {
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
  let actionRecordingManagerPromise: Promise<ActionRecordingManager> | null = null
  const getActionRecordingManager = () => {
    if (!actionRecordingManagerPromise) {
      actionRecordingManagerPromise = import('../action-recorder.js').then(({ ActionRecordingManager }) => {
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
    let browser: import('../playwright-import.js').Browser | undefined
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
      const { getChromium } = await import('../playwright-import.js')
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
      const { pickRecorderStartSession } = await import('../action-recorder.js')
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
    const { recordingFilePath, latestRecordingId } = await import('../action-recorder.js')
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

  return {
    getActionRecordingManagerPromise: () => actionRecordingManagerPromise,
    notifyExtensionRecorderState,
    notifyTabRecorderState,
    recordingErrorStatus,
    getActionRecordingManager,
  }
}
