import type { EventEmitter } from 'node:events'
import type { Hono } from 'hono'
import type { WSContext } from 'hono/ws'
import pc from 'picocolors'
import type { CdpLogEntry } from '../cdp-log.js'
import { PLAYWRITER_WORLD_NAME } from '../cdp-session.js'
import type { CDPCommand, CDPEventFor, CDPResponseBase, Protocol } from '../cdp-types.js'
import { EXECUTION_BADGE_CAPABILITY } from '../execution-protocol.js'
import type { ExecutionRun, ExecutionRuns } from '../execution-runs.js'
import { isPacedInput, shouldHumanizeInput, type HumanInput } from '../human-input.js'
import {
  REMOVED_GHOST_BROWSER_RESULT,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
} from '../protocol.js'
import * as relayState from '../relay-state.js'
import { getRemoteExtensionMethodRejection } from '../remote-control.js'
import { trackEvent } from '../telemetry.js'
import { EXTENSION_IDS } from '../utils.js'
import { HIDE_UI_FOR_SCREENSHOT, SHOW_UI_AFTER_SCREENSHOT, isRestrictedTarget } from './constants.js'
import {
  buildSafeAboutBlankNavigateExpression,
  findFrameInTree,
  isAboutBlankWithFragment,
  isSameDocumentAboutBlankFragmentNavigation,
} from './safe-blank-navigate.js'
import type {
  CanClientSeeTargetFn,
  GetExtensionConnectionFn,
  LogCdpMessageFn,
  RelayLogger,
  RelayTimeouts,
  ScopedRecorderClient,
  SendToExtensionFn,
  SendToPlaywrightFn,
} from './context.js'
import type { RelayAppEnv } from './http-security.js'

export type RelayCommandRouterDeps = {
  store: ReturnType<typeof relayState.createRelayStore>
  emitter: EventEmitter
  timeouts: RelayTimeouts
  token?: string
  isTokenEqual: (candidate: string | null) => boolean
  logger?: RelayLogger
  humanInput: HumanInput
  humanInputBySession: Map<string, boolean>
  sharedTabSessionIds: Set<string>
  scopedRecorderClients: Map<string, ScopedRecorderClient>
  ownershipKey: (sessionId: string) => string
  getExtensionConnection: GetExtensionConnectionFn
  canClientSeeTarget: CanClientSeeTargetFn
  sendToPlaywright: SendToPlaywrightFn
  sendToExtension: SendToExtensionFn
  logCdpJson: (entry: CdpLogEntry) => void
  logCdpMessage: LogCdpMessageFn
  executionRuns: ExecutionRuns
  setExecutionTarget: (run: ExecutionRun, target: NonNullable<ExecutionRun['target']>, waiting?: boolean) => void
  extensionDownloadBehavior: Map<string, Protocol.Browser.SetDownloadBehaviorRequest>
  applyDownloadBehaviorToTargets: (options: {
    extensionId: string
    behavior: Protocol.Browser.SetDownloadBehaviorRequest
    source?: CDPCommand['source']
  }) => Promise<void>
  screencasts: Map<string, { extensionId: string; sessionId: string; clients: Map<string, Protocol.Page.StartScreencastRequest> }>
  nativeRecordings: Map<string, { extensionId: string; sessionId: string; clientId: string; stream: string }>
  runtimes: Map<string, { enabled: Promise<unknown>; contexts: Map<number, Protocol.Runtime.ExecutionContextDescription>; holders: Set<string> }>
  persistentFocus: Map<string, Set<string>>
  executingSessions: Map<string, number>
  screenshotQueues: Map<string, Promise<unknown>>
  applyScreencast: (options: { extensionId: string; sessionId: string; source?: CDPCommand['source'] }) => Promise<void>
  releaseClientRecordings: (clientId: string) => void
  releaseClientScreencasts: (clientId: string) => void
  releaseClientRuntimes: (clientId: string) => void
  focusTab: (options: { extensionId: string; tabSessionId: string; cliSessionId: string }) => Promise<void>
  enableRuntime: (options: {
    extensionId: string
    sessionId: string
    method: string
    params: CDPCommand['params']
    source?: CDPCommand['source']
  }) => Promise<unknown>
}

export function createCommandRouter(deps: RelayCommandRouterDeps) {
  const {
    store,
    emitter,
    timeouts,
    token,
    isTokenEqual,
    logger,
    humanInput,
    humanInputBySession,
    sharedTabSessionIds,
    scopedRecorderClients,
    ownershipKey,
    getExtensionConnection,
    canClientSeeTarget,
    sendToPlaywright,
    sendToExtension,
    logCdpJson,
    logCdpMessage,
    executionRuns,
    setExecutionTarget,
    extensionDownloadBehavior,
    applyDownloadBehaviorToTargets,
    screencasts,
    nativeRecordings,
    runtimes,
    persistentFocus,
    executingSessions,
    screenshotQueues,
    applyScreencast,
    releaseClientRecordings,
    releaseClientScreencasts,
    releaseClientRuntimes,
    focusTab,
    enableRuntime,
  } = deps

  const pendingFrameTrees = new Map<string, Promise<unknown>>()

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
    const outerSessionTarget = sessionId ? connectedTargets.get(sessionId) : undefined
    const paramSessionTarget =
      typeof targetParams?.sessionId === 'string' ? connectedTargets.get(targetParams.sessionId) : undefined
    const paramTarget =
      typeof commandTargetId === 'string'
        ? Array.from(connectedTargets.values()).find((target) => {
            return target.targetId === commandTargetId
          })
        : undefined
    for (const candidate of [outerSessionTarget, paramSessionTarget, paramTarget]) {
      if (candidate && !canSee(candidate)) {
        throw new Error(`Tab ${candidate.targetId} belongs to another Better Playwriter session`)
      }
    }
    const commandTarget = paramSessionTarget ?? outerSessionTarget ?? paramTarget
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
        const tab = visibleTargets().find((target) => {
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

      case 'Page.getFrameTree': {
        if (!sessionId || !resolvedExtensionId) {
          break
        }
        const key = `${resolvedExtensionId}\0${sessionId}`
        const request = sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { sessionId, method, params, source },
          timeout: timeouts.command,
        })
        const settled = request.then(
          () => undefined,
          () => undefined,
        )
        pendingFrameTrees.set(key, settled)
        void settled.finally(() => {
          if (pendingFrameTrees.get(key) === settled) {
            pendingFrameTrees.delete(key)
          }
        })
        return await request
      }

      case 'Page.setLifecycleEventsEnabled': {
        if (!sessionId || !resolvedExtensionId) {
          break
        }
        const enabled = Boolean((params as { enabled?: boolean } | undefined)?.enabled)
        if (enabled) {
          const key = `${resolvedExtensionId}\0${sessionId}`
          const pending = pendingFrameTrees.get(key)
          if (pending) {
            await pending
            // Yield one turn so the Page.getFrameTree response is sent to Playwright
            // before Chrome emits initial Page.lifecycleEvent("load") for this frame.
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
        }
        break
      }

      case 'Page.navigate': {
        const navParams = params as Protocol.Page.NavigateRequest | undefined
        const targetUrl = typeof navParams?.url === 'string' ? navParams.url : ''
        if (!isAboutBlankWithFragment(targetUrl)) {
          return await sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method, params, source },
          })
        }
        // Avoid Chromium 159/160 CrBrowserMain SIGTRAP in NavigationRequest::BeginNavigationImpl
        // when an extension initiates a same-document fragment navigation on about:blank.
        // Never fall back to Page.navigate if inspection or evaluation fails while the target
        // could still be same-document about:blank#<fragment>.
        const sendCommand = (cdpMethod: string, cdpParams?: object) => {
          return sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method: cdpMethod, params: cdpParams, source },
          })
        }
        const { frameTree } = (await sendCommand('Page.getFrameTree')) as Protocol.Page.GetFrameTreeResponse
        const targetFrameId = navParams?.frameId || frameTree.frame.id
        const targetFrame = findFrameInTree(frameTree, targetFrameId)
        if (!targetFrame) {
          throw new Error(`Could not resolve frame ${targetFrameId} for safe about:blank fragment navigation`)
        }
        const currentUrl = `${targetFrame.url}${targetFrame.urlFragment ?? ''}`
        if (!isSameDocumentAboutBlankFragmentNavigation(currentUrl, targetUrl)) {
          return await sendCommand(method, params)
        }
        const world = (await sendCommand('Page.createIsolatedWorld', {
          frameId: targetFrameId,
          worldName: PLAYWRITER_WORLD_NAME,
        })) as Protocol.Page.CreateIsolatedWorldResponse
        const evalResult = (await sendCommand('Runtime.evaluate', {
          contextId: world.executionContextId,
          expression: buildSafeAboutBlankNavigateExpression(targetUrl),
          returnByValue: true,
        })) as Protocol.Runtime.EvaluateResponse
        if (evalResult.exceptionDetails) {
          const message =
            evalResult.exceptionDetails.exception?.description || evalResult.exceptionDetails.text || 'Navigation failed'
          throw new Error(`Failed safe about:blank fragment navigation: ${message}`)
        }
        if (evalResult.result?.value === false) {
          // Document base URL changed before evaluation (now cross-document, safe for CDP).
          return await sendCommand(method, params)
        }
        return { frameId: targetFrameId, isDownload: false } satisfies Protocol.Page.NavigateResponse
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

  function registerCdpRoute(
    app: Hono<RelayAppEnv>,
    upgradeWebSocket: (...args: any[]) => any,
  ) {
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
      upgradeWebSocket((c: any) => {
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

        let registered = false
        let registeredWs: WSContext | null = null

        return {
          async onOpen(_event: unknown, ws: WSContext) {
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
            registered = true
            registeredWs = ws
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

          async onMessage(event: { data: { toString(): string } }) {
            if (!registered || store.getState().playwrightClients.get(clientId)?.ws !== registeredWs) {
              return
            }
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
            const currentClient = store.getState().playwrightClients.get(clientId)
            if (!registered || (currentClient && currentClient.ws !== registeredWs)) {
              return
            }
            registered = false
            scopedRecorderClients.delete(clientId)
            releaseClientScreencasts(clientId)
            releaseClientRecordings(clientId)
            releaseClientRuntimes(clientId)
            for (const [key, holders] of persistentFocus) {
              holders.delete(clientId)
              if (holders.size === 0) persistentFocus.delete(key)
            }
            if (currentClient?.ws === registeredWs) {
              store.setState((s) => relayState.removePlaywrightClient(s, { clientId }))
            }
            logger?.log(pc.yellow(`Playwright client disconnected: ${clientId} (${store.getState().playwrightClients.size} remaining)`))
          },

          onError(event: unknown) {
            logger?.error(`Playwright WebSocket error [${clientId}]:`, event)
          },
        }
      }),
    )
  }

  return {
    routeCdpCommand,
    registerCdpRoute,
  }
}
