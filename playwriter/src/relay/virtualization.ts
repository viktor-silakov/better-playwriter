import type { EventEmitter } from 'node:events'
import pc from 'picocolors'
import type { CDPCommand, CDPEventBase, Protocol } from '../cdp-types.js'
import * as relayState from '../relay-state.js'

export type RelayVirtualizationDeps = {
  sendToExtension: (options: {
    extensionId?: string | null
    method: string
    params?: unknown
    timeout?: number
  }) => Promise<unknown>
  getPageTargetSessionIds: (options: { extensionId: string }) => string[]
  emitter: EventEmitter
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
}

export function createRelayVirtualization({
  sendToExtension,
  getPageTargetSessionIds,
  emitter,
  logger,
}: RelayVirtualizationDeps) {
  // Serialize Page.captureScreenshot per target so concurrent captures do not interleave HIDE/SHOW UI.
  const screenshotQueues = new Map<string, Promise<unknown>>()
  const extensionDownloadBehavior = new Map<string, Protocol.Browser.SetDownloadBehaviorRequest>()
  // Remember extension connections where Chrome rejects Page.setDownloadBehavior as a
  // browser-level command so later attaches skip the failing call and log noise.
  const unsupportedDownloadBehaviorExtensions = new Set<string>()
  const isBrowserLevelCommandDenied = (message: string) =>
    /cannot (?:not )?access browser-level commands/i.test(message)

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
    if (unsupportedDownloadBehaviorExtensions.has(extensionId)) {
      return
    }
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
        if (unsupportedDownloadBehaviorExtensions.has(extensionId)) {
          return
        }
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
          if (isBrowserLevelCommandDenied(message)) {
            unsupportedDownloadBehaviorExtensions.add(extensionId)
            return
          }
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

  // Runtime.enable is per tab, not per CDP client. The extension answers each one with
  // Runtime.disable + enable, which re-emits every context to all clients, and Playwright
  // then destroys the old ones: in-flight evaluates and handles of other clients fail.
  // So only the first enable per target session is forwarded. Later clients get the
  // contexts tracked from events, replayed to them only.
  // holders: clients that enabled Runtime and did not disable it. Runtime.disable reaches
  // Chrome only from the last holder (Patchright turns Runtime on only to read logs).
  // Disconnected clients stop holding it, and when the last holder disconnects,
  // Runtime.disable is sent to Chrome.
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

  function releaseClientTargets({
    clientId,
    extensionId,
    sessionIds,
  }: {
    clientId: string
    extensionId: string
    sessionIds: Iterable<string>
  }): void {
    for (const sid of sessionIds) {
      const key = `${extensionId}\0${sid}`

      const runtime = runtimes.get(key)
      if (runtime && runtime.holders.delete(clientId) && runtime.holders.size === 0) {
        runtimes.delete(key)
        runtime.enabled
          .then(() => {
            if (runtimes.has(key)) {
              return
            }
            return sendToExtension({
              extensionId,
              method: 'forwardCDPCommand',
              params: { sessionId: sid, method: 'Runtime.disable', params: {} },
            })
          })
          .catch((error) => {
            logger?.log(pc.yellow(`[Server] Failed to disable Runtime for ${sid}: ${String(error)}`))
          })
      }

      const screencast = screencasts.get(key)
      if (screencast && screencast.clients.delete(clientId)) {
        applyScreencast({ extensionId, sessionId: sid }).catch((error) => {
          logger?.log(pc.yellow(`[Server] Failed to update screencast for ${sid}: ${String(error)}`))
        })
      }

      const recording = nativeRecordings.get(key)
      if (recording && recording.clientId === clientId) {
        nativeRecordings.delete(key)
        const send = (method: string, params: object) => {
          return sendToExtension({ extensionId, method: 'forwardCDPCommand', params: { sessionId: sid, method, params } })
        }
        send('Page.stopScreenRecording', {})
          .then(() => send('IO.close', { handle: recording.stream }))
          .catch((error) => {
            logger?.log(pc.yellow(`[Server] Failed to stop native recording for ${sid}: ${String(error)}`))
          })
      }

      const focusHolders = persistentFocus.get(key)
      if (focusHolders && focusHolders.delete(clientId) && focusHolders.size === 0) {
        persistentFocus.delete(key)
      }
    }
  }

  function releaseClientRuntimes(clientId: string): void {
    for (const [key, runtime] of runtimes.entries()) {
      if (!runtime.holders.delete(clientId) || runtime.holders.size > 0) {
        continue
      }
      runtimes.delete(key)
      const [extensionId, sessionId] = key.split('\0')
      runtime.enabled
        .then(() => {
          if (runtimes.has(key)) {
            return
          }
          return sendToExtension({
            extensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method: 'Runtime.disable', params: {} },
          })
        })
        .catch((error) => {
          logger?.log(pc.yellow(`[Server] Failed to disable Runtime for ${sessionId}: ${String(error)}`))
        })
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
    unsupportedDownloadBehaviorExtensions.delete(extensionId)
    const prefix = `${extensionId}\0`
    const maps: Array<Map<string, unknown>> = [
      runtimes,
      persistentFocus,
      focusedTabs,
      focusUpdates,
      screenshotQueues,
    ]
    for (const map of maps) {
      for (const key of Array.from(map.keys())) {
        if (key.startsWith(prefix)) {
          map.delete(key)
        }
      }
    }
  }

  function forgetTargetSessions({
    extensionId,
    sessionIds,
  }: {
    extensionId: string
    sessionIds: Iterable<string>
  }): void {
    for (const sid of sessionIds) {
      const key = `${extensionId}\0${sid}`
      screencasts.delete(key)
      focusedTabs.delete(key)
      persistentFocus.delete(key)
      nativeRecordings.delete(key)
      focusUpdates.delete(key)
      screenshotQueues.delete(key)
      runtimes.delete(key)
    }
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

  return {
    extensionDownloadBehavior,
    screencasts,
    nativeRecordings,
    runtimes,
    focusedTabs,
    persistentFocus,
    executingSessions,
    focusUpdates,
    screenshotQueues,
    applyDownloadBehaviorToTargets,
    applyScreencast,
    releaseClientRecordings,
    releaseClientScreencasts,
    releaseClientTargets,
    setFocusEmulation,
    focusTab,
    startSessionExecute,
    endSessionExecute,
    releaseClientRuntimes,
    trackRuntimeEvent,
    forgetExtensionRuntimes,
    forgetTargetSessions,
    enableRuntime,
  }
}
