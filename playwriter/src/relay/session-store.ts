import type { CDPEventBase, CDPResponseBase } from '../cdp-types.js'
import type { ExecutorManager } from '../executor.js'
import { TAB_ASSIGNMENT_CAPABILITY, type TabAssignmentChoice } from '../protocol.js'
import * as relayState from '../relay-state.js'
import { readSavedSessions, writeSavedSessions, type SavedSession } from '../saved-sessions.js'
import { readSessionCounter, writeSessionCounter } from './constants.js'

export type RelaySessionStoreDeps = {
  sessionCounterFile?: string
  relayInstanceId: string
  port: number
  token?: string
  store: ReturnType<typeof relayState.createRelayStore>
  getExtensionConnection: (
    extensionId?: string | null,
    options?: { allowFallback?: boolean },
  ) => relayState.ExtensionEntry | null
  scopedRecorderClients: Map<string, { extensionKey: string; targetId: string; recordingId?: string }>
  sendToPlaywright: (options: {
    message: CDPResponseBase | CDPEventBase
    clientId?: string
    source?: 'extension' | 'server'
    extensionId?: string | null
    targetSessionId?: string
  }) => void
  releaseClientTargets?: (options: {
    clientId: string
    extensionId: string
    sessionIds: Iterable<string>
  }) => void
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
}

export function createRelaySessionStore({
  sessionCounterFile,
  relayInstanceId,
  port,
  token,
  store,
  getExtensionConnection,
  scopedRecorderClients,
  sendToPlaywright,
  releaseClientTargets,
  logger,
}: RelaySessionStoreDeps) {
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
  // SDK sessions: scripts in several processes may share one tab (skill.md), so their tabs are never private
  const sharedTabSessionIds = new Set<string>()
  const deletingSessions = new Set<string>()
  // Why a session of this relay process ended, so a later call does not blame a restart.
  const endedSessions = new Map<string, string>()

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
      const { ExecutorManager } = await import('../executor.js')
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
    if (!assignedTabs.size || relayState.isRemoteExtension(extension)) return
    const visited = new Set<string>()
    let ancestor: relayState.ConnectedTarget | undefined = target
    while (ancestor) {
      if (visited.has(ancestor.sessionId)) return
      visited.add(ancestor.sessionId)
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
    const detachedSessionIds = relayState.findDetachedTargetSessionIds(store.getState(), {
      extensionId: extension.id,
      sessionId: target.sessionId,
    })
    const targetSessionIds = detachedSessionIds.length > 0 ? detachedSessionIds : [target.sessionId]
    for (const client of store.getState().playwrightClients.values()) {
      if (client.extensionId !== extension.id || scopedRecorderClients.has(client.id)) continue
      const sawTarget = !previous || client.sessionId === previous
      const seesTarget = !next || client.sessionId === next
      if (sawTarget === seesTarget) continue
      if (!seesTarget) {
        releaseClientTargets?.({
          clientId: client.id,
          extensionId: extension.id,
          sessionIds: targetSessionIds,
        })
      }
      sendToPlaywright({
        clientId: client.id,
        source: 'server',
        extensionId: extension.id,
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

  return {
    savedSessionsFile,
    savedSessions,
    savedOwners,
    restoredSessions,
    humanInputBySession,
    assignedTabs,
    sharedTabSessionIds,
    deletingSessions,
    endedSessions,
    getNextSessionNumber: () => nextSessionNumber,
    getCurrentExecutorManager: () => executorManager,
    allocateSessionId,
    ownershipKey,
    sessionForOwnerKey,
    getExecutorManager,
    assignedTabSession,
    assignedPageSnapshot,
    notifyTabAssignments,
    announceTabAssignment,
    changeTabAssignment,
    releaseSessionAssignments,
    saveSessionRecord,
    removeSavedSessionOnDisk,
    forgetSavedSession,
    takeRestoredSessionNotice,
    rememberEndedSession,
    sessionNotFoundMessage,
  }
}
