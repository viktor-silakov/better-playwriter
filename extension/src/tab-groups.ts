import type { TabInfo } from './types'
import {
  DEFAULT_TAB_GROUP_TITLE,
  colorForTabGroupTitle,
  computeTabGroupSyncPlan,
  normalizeTabGroupColor,
  normalizeTabGroupTitle,
  shouldDisconnectAfterTabGroupChange,
  shouldUpdateTabGroupForTab,
  type CloseTabsForKeyResult,
  type UpdateTabGroupResult,
} from 'better-playwriter/src/protocol'
import { namespaceRemoteTabGroupKey } from 'better-playwriter/src/remote-control'
import { isRestrictedUrl, isTruthy, logger, sleep, store } from './runtime-state'

export type TabGroupsDeps = {
  isRemoteActive: () => boolean
  isRemoteOwnedTab: (tabId: number) => boolean
  attachForRemote: <T>(tabId: number, attach: () => Promise<T>) => Promise<T>
  connectTab: (
    tabId: number,
    options?: {
      groupTitle?: string
      groupKey?: string
      groupColor?: chrome.tabGroups.ColorEnum
      skipGroup?: boolean
      signal?: AbortSignal
    },
  ) => Promise<void>
  detachTab: (tabId: number, shouldDetachDebugger: boolean) => void
  disconnectTab: (tabId: number) => Promise<void>
  getDebuggerCancellationSignal: () => AbortSignal
  isAutomaticTab: (tabId: number) => boolean
  pauseAutomaticTab: (tabId: number) => void
}

let deps: TabGroupsDeps = {
  isRemoteActive: () => false,
  isRemoteOwnedTab: () => false,
  attachForRemote: async (_tabId, attach) => attach(),
  connectTab: async () => {},
  detachTab: () => {},
  disconnectTab: async () => {},
  getDebuggerCancellationSignal: () => new AbortController().signal,
  isAutomaticTab: () => false,
  pauseAutomaticTab: () => {},
}

export function configureTabGroups(nextDeps: TabGroupsDeps): void {
  deps = nextDeps
}

let tabGroupQueue: Promise<void> = Promise.resolve()
let tabGroupSyncQueued = false
const pendingGroupRemovals = new Map<number, Promise<void>>()

// Track every new tab's source (opener) tab via webNavigation.
// chrome.tabs.Tab.openerTabId is unreliable for window.open popups — on
// Chromium 145 it is left null. onCreatedNavigationTarget gives a reliable
// source_tab_id → new_tab_id mapping for every window.open / target=_blank
// / cmd+click. Entries expire after 10s to cap memory for plain-new-tab
// cases that never trigger windows.onCreated.
export const popupSourceTabMap = new Map<number, number>()

export function getTabGroupQueue(): Promise<void> {
  return tabGroupQueue
}

export function enqueueTabGroupOp<T>(op: () => Promise<T>): Promise<T> {
  const result = tabGroupQueue.then(op)
  tabGroupQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

// A queued group event can still see the old group in Chrome after detach.
// Wait for group cleanup before treating that membership as a new connection.
export function trackPendingGroupRemoval(tabId: number): void {
  const cleanup = tabGroupQueue
  pendingGroupRemovals.set(tabId, cleanup)
  const finished = () => {
    if (pendingGroupRemovals.get(tabId) === cleanup) pendingGroupRemovals.delete(tabId)
  }
  void cleanup.then(finished, finished)
}

export function hasPendingGroupRemoval(tabId: number): boolean {
  return pendingGroupRemovals.has(tabId)
}

export function resolveTabGroupKey({ key, remote }: { key: string | undefined; remote: boolean }): string | undefined {
  if (!key) {
    return undefined
  }
  return remote ? namespaceRemoteTabGroupKey(key) : key
}

// Managed tab groups persisted in storage.local (survives SW restarts). Needed
// for cleanup: when the last tab of a custom group disconnects (or the relay
// dies / the SW restarts), the tabs map no longer knows that title, but the
// group may still hold leftover tabs to ungroup. Also stores the tab ids
// playwriter grouped: ONLY those may ever be ungrouped, so a user group whose
// title collides with a session's group name never loses the user's own tabs.
// (Trade-off: after a full browser restart tab ids change, so restored leftover
// groups are not force-cleaned — safety over tidiness.)
// Overwritten on every sync with the currently active titles/tabs.
const MANAGED_TAB_GROUPS_STORAGE_KEY = 'playwriterManagedTabGroups'

type ManagedTabGroups = { titles: Set<string>; ownedTabIds: Set<number> }

export async function loadManagedTabGroups(): Promise<ManagedTabGroups> {
  try {
    const stored = await chrome.storage.local.get(MANAGED_TAB_GROUPS_STORAGE_KEY)
    // storage returns any; runtime filters below guard against corrupt data
    const value: { titles?: string[]; tabIds?: number[] } | undefined = stored[MANAGED_TAB_GROUPS_STORAGE_KEY]
    const titles: string[] = Array.isArray(value?.titles) ? value.titles.filter((t) => typeof t === 'string') : []
    const tabIds: number[] = Array.isArray(value?.tabIds) ? value.tabIds.filter((t) => typeof t === 'number') : []
    return {
      titles: new Set<string>([DEFAULT_TAB_GROUP_TITLE, ...titles]),
      ownedTabIds: new Set<number>(tabIds),
    }
  } catch {
    return { titles: new Set([DEFAULT_TAB_GROUP_TITLE]), ownedTabIds: new Set() }
  }
}

let lastSavedManagedTabGroups = ''

export function saveManagedTabGroups(value: ManagedTabGroups): void {
  const serialized = JSON.stringify({
    titles: Array.from(value.titles).sort(),
    tabIds: Array.from(value.ownedTabIds).sort((a, b) => a - b),
  })
  if (serialized === lastSavedManagedTabGroups) {
    return
  }
  lastSavedManagedTabGroups = serialized
  void chrome.storage.local.set({ [MANAGED_TAB_GROUPS_STORAGE_KEY]: JSON.parse(serialized) }).catch(() => {})
}

/** All titles playwriter currently manages: persisted set + titles on tracked tabs. */
export async function getManagedTabGroupTitles(): Promise<Set<string>> {
  const { titles } = await loadManagedTabGroups()
  for (const info of store.getState().tabs.values()) {
    if (info.groupTitle) {
      titles.add(info.groupTitle)
    }
  }
  return titles
}

/**
 * Queue one tab group sync. A sync reads the store when it starts, so one waiting sync covers every
 * change made before it runs: attaching N tabs used to queue about 2N full syncs.
 */
export function queueTabGroupSync(): void {
  if (tabGroupSyncQueued) {
    return
  }
  tabGroupSyncQueued = true
  tabGroupQueue = tabGroupQueue
    .then(() => {
      tabGroupSyncQueued = false
      return syncTabGroup()
    })
    .catch((e) => {
      tabGroupSyncQueued = false
      logger.debug('syncTabGroup error:', e)
    })
}

export async function syncTabGroup(): Promise<void> {
  try {
    // Include 'connecting' tabs in groups only when the relay is alive, so that
    // tabs the user drags into a group stay visible while attaching. When the relay
    // is dead all tabs are 'connecting' (waiting for reconnect) and the groups should
    // be cleaned up. onUpdated re-reads the live tab groups so a stale ungroup event
    // after reconnect cannot detach tabs that are already back in a playwriter group.
    const { connectionState } = store.getState()
    const isRelayConnected = connectionState === 'connected'
    const rawDesiredTabs = Array.from(store.getState().tabs.entries())
      .filter(
        ([_, info]) => !info.skipGroup && (info.state === 'connected' || (info.state === 'connecting' && isRelayConnected)),
      )
      .map(([tabId, info]) => ({ tabId, title: info.groupTitle || DEFAULT_TAB_GROUP_TITLE }))

    const persisted = await loadManagedTabGroups()
    const managedTitles = new Set(persisted.titles)
    const ownedTabIds = new Set(persisted.ownedTabIds)
    // Explicit --tab-group-color wins over the title-hash color. Any tracked
    // tab carrying an explicit color sets it for its whole group.
    const colorByTitle = new Map<string, chrome.tabGroups.ColorEnum>()
    for (const [tabId, info] of store.getState().tabs) {
      if (info.skipGroup) continue
      ownedTabIds.add(tabId)
      if (info.groupTitle) {
        managedTitles.add(info.groupTitle)
      }
      if (info.groupColor) {
        colorByTitle.set(info.groupTitle || DEFAULT_TAB_GROUP_TITLE, info.groupColor)
      }
    }
    const resolveGroupColor = (title: string): chrome.tabGroups.ColorEnum => {
      return colorByTitle.get(title) || colorForTabGroupTitle(title)
    }

    // Always query by title - no cached IDs that can go stale. Only groups whose
    // title is managed are ever touched; user-created groups are left alone.
    const allGroups = await chrome.tabGroups.query({})
    const managedGroups = allGroups.filter((group) => group.title && managedTitles.has(group.title))
    // One query for all normal-window tabs instead of one per group
    const normalTabs =
      rawDesiredTabs.length > 0 || managedGroups.length > 0 ? await chrome.tabs.query({ windowType: 'normal' }) : []
    const normalTabById = new Map<number, chrome.tabs.Tab>()
    for (const t of normalTabs) {
      if (t.id !== undefined) {
        normalTabById.set(t.id, t)
      }
    }

    const desiredTabs = rawDesiredTabs.flatMap(({ tabId, title }) => {
      const liveTab = normalTabById.get(tabId)
      if (!liveTab || liveTab.windowId === undefined) {
        return []
      }
      return [{ tabId, title, windowId: liveTab.windowId }]
    })

    const groups: Array<{ groupId: number; title: string; tabIds: number[]; windowId: number }> = managedGroups.map((group) => {
      const tabIds = normalTabs
        .filter((t) => t.groupId === group.id)
        .map((t) => t.id)
        .filter(isTruthy)
      return { groupId: group.id, title: group.title!, tabIds, windowId: group.windowId }
    })

    const plan = computeTabGroupSyncPlan({ desiredTabs, groups, ownedTabIds: Array.from(ownedTabIds) })

    // Groups holding tabs playwriter doesn't own are user groups the session
    // joined via title collision — never re-assert their title/color.
    const foreignGroupIds = new Set(
      groups.filter((group) => group.tabIds.some((tabId) => !ownedTabIds.has(tabId))).map((group) => group.groupId),
    )

    // Group ops run BEFORE ungroups: ungrouping first can empty the keeper
    // group, Chrome deletes it, and the group op then fails on a dead id.
    for (const op of plan.groupOps) {
      const color = resolveGroupColor(op.title)
      try {
        if (op.groupId === undefined) {
          const newGroupId = await chrome.tabs.group({
            tabIds: op.tabIds as [number, ...number[]],
            ...(op.windowId !== undefined ? { createProperties: { windowId: op.windowId } } : {}),
          })
          await chrome.tabGroups.update(newGroupId, { title: op.title, color })
          logger.debug('Created tab group:', op.title, newGroupId, 'with tabs:', op.tabIds)
        } else {
          // computeTabGroupSyncPlan already scopes keepers by windowId, so tabs
          // stay in their own browser window when added to an existing group.
          await chrome.tabs.group({ tabIds: op.tabIds as [number, ...number[]], groupId: op.groupId })
          if (!foreignGroupIds.has(op.groupId)) {
            await chrome.tabGroups.update(op.groupId, { title: op.title, color })
          }
          logger.debug('Added tabs to group:', op.title, op.tabIds)
        }
      } catch (e: any) {
        logger.debug('Failed to group tabs:', op.title, op.tabIds, e.message)
      }
    }

    // Chrome can reset title/color on group collapse/expand or tab moves.
    for (const op of plan.updateOps) {
      if (foreignGroupIds.has(op.groupId)) {
        continue
      }
      try {
        await chrome.tabGroups.update(op.groupId, { title: op.title, color: resolveGroupColor(op.title) })
      } catch (e: any) {
        logger.debug('Failed to update tab group:', op.title, e.message)
      }
    }

    // Keep ownership of tabs whose ungroup failed so a later sync can retry.
    let failedUngroupIds: number[] = []
    if (plan.ungroupTabIds.length > 0) {
      try {
        await chrome.tabs.ungroup(plan.ungroupTabIds)
        logger.debug('Removed tabs from managed groups:', plan.ungroupTabIds)
      } catch (e: any) {
        failedUngroupIds = plan.ungroupTabIds
        logger.debug('Failed to ungroup tabs:', plan.ungroupTabIds, e.message)
      }
    }

    // Persist only titles/tabs that are still active; stale leftovers were
    // drained above (empty Chrome groups disappear on their own).
    saveManagedTabGroups({
      titles: new Set([DEFAULT_TAB_GROUP_TITLE, ...desiredTabs.map((t) => t.title)]),
      ownedTabIds: new Set([...desiredTabs.map((t) => t.tabId), ...failedUngroupIds]),
    })
  } catch (error: any) {
    logger.debug('Failed to sync tab group:', error.message)
  }
}

export function haveTabsChanged(prev: Map<number, TabInfo>, next: Map<number, TabInfo>): boolean {
  if (prev === next) return false
  if (prev.size !== next.size) return true
  for (const [tabId, nextTab] of next) {
    const prevTab = prev.get(tabId)
    if (
      !prevTab ||
      prevTab.sessionId !== nextTab.sessionId ||
      prevTab.targetId !== nextTab.targetId ||
      prevTab.state !== nextTab.state ||
      prevTab.errorText !== nextTab.errorText ||
      prevTab.attachOrder !== nextTab.attachOrder ||
      prevTab.groupTitle !== nextTab.groupTitle ||
      prevTab.groupKey !== nextTab.groupKey ||
      prevTab.groupColor !== nextTab.groupColor ||
      prevTab.skipGroup !== nextTab.skipGroup
    ) {
      return true
    }
  }
  return false
}

// Release only this session's tabs, preserving their pages. Removing them from
// the store also prevents the next group sync from putting them back.
export function handleReleaseTabsForKey({
  id,
  params,
  remote,
  send,
}: {
  id: any
  params: { key?: string } | undefined
  remote: boolean
  send: (message: any) => void
}): void {
  const key = resolveTabGroupKey({ key: params?.key, remote })
  if (!key) {
    send({ id, error: 'releaseTabsForKey requires a key' })
    return
  }
  const release = enqueueTabGroupOp(async () => {
    const tabIds = [...store.getState().tabs].filter(([, info]) => info.groupKey === key).map(([tabId]) => tabId)
    for (const tabId of tabIds) deps.detachTab(tabId, true)
    const results = await Promise.allSettled(
      tabIds.map(async (tabId) => {
        const tab = await chrome.tabs.get(tabId)
        if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) await chrome.tabs.ungroup(tabId)
      }),
    )
    const errors = results
      .flatMap((result) => (result.status === 'rejected' ? [String(result.reason?.message ?? result.reason)] : []))
      .filter((error) => !error.startsWith('No tab with id'))
    if (errors.length) throw new Error(errors.join('; '))
    return tabIds.length
  })
  void release.then(
    (releasedTabs) => send({ id, result: { success: true, releasedTabs } }),
    (error: Error) => send({ id, error: error.message }),
  )
}

// Close the tabs a session owns (groupKey === key): tabs it created and their popups.
// Toggled tabs and other sessions' tabs have another key or none, so they stay open.
export function handleCloseTabsForKey({
  id,
  params,
  remote,
  send,
}: {
  id: any
  params: { key?: string } | undefined
  remote: boolean
  send: (message: any) => void
}): void {
  const key = resolveTabGroupKey({ key: params?.key, remote })
  if (!key) {
    send({ id, error: 'closeTabsForKey requires a key' })
    return
  }
  const tabIds = [...store.getState().tabs].filter(([, info]) => info.groupKey === key).map(([tabId]) => tabId)
  // Ungroup owned tabs before closing them: closing the last grouped tab can
  // leave a saved group behind in Chrome. Serialize with group sync so it
  // cannot put these tabs straight back while they are being closed.
  const closeTabs = enqueueTabGroupOp(async () => {
    await Promise.allSettled(
      tabIds.map(async (tabId) => {
        const tab = await chrome.tabs.get(tabId)
        if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
          await chrome.tabs.ungroup(tabId)
        }
      }),
    )
    // One call per tab: a stale id must not prevent closing the other tabs.
    return await Promise.allSettled(tabIds.map((tabId) => chrome.tabs.remove(tabId)))
  })
  void closeTabs.then((results) => {
    const errors = results
      .flatMap((r) => (r.status === 'rejected' ? [String(r.reason?.message ?? r.reason)] : []))
      .filter((error) => !error.startsWith('No tab with id'))
    if (errors.length > 0) {
      send({ id, error: errors.join('; ') })
      return
    }
    const closedTabs = results.filter((r) => r.status === 'fulfilled').length
    send({ id, result: { success: true, closedTabs } satisfies CloseTabsForKeyResult })
  })
}

// Update a session's tab group (rename and/or recolor): rewrite the stored
// groupTitle/groupColor on the tabs that should follow, update the physical
// group when safe, and let syncTabGroup converge. Runs on the tabGroupQueue
// to serialize with sync.
//
// Ownership rules (group titles are NOT identities):
// - Keys from tunneled relays are namespaced (resolveTabGroupKey), so a remote
//   session "1" never owns the tabs of local session "1".
// - Renaming FROM the shared default group only moves tabs created by the
//   requesting session (`key`), never manually toggled or other sessions' tabs.
// - Renaming a custom group moves everything currently titled `from` (that is
//   what "rename this group" means), including tabs the user dragged in.
// - A color-only update (to === from) recolors the group in place, including
//   the shared default group: an explicit color on any tab wins for the whole
//   group at sync time.
// - The physical update only happens for custom groups (never the shared
//   default group — sync recolors it) and matches titles EXACTLY:
//   chrome.tabGroups.query({title}) is a glob match, so a title like `*`
//   would otherwise hit user groups.
export function handleUpdateTabGroup({
  id,
  params,
  remote,
  send,
}: {
  id: any
  params: { from?: string; to?: string; key?: string; color?: string } | undefined
  remote: boolean
  send: (message: any) => void
}): void {
  tabGroupQueue = tabGroupQueue
    .then(async () => {
      try {
        const from = normalizeTabGroupTitle(params?.from)
        const to = normalizeTabGroupTitle(params?.to)
        const key = resolveTabGroupKey({ key: params?.key, remote })
        const color = normalizeTabGroupColor(params?.color) || undefined
        if (!from || !to) {
          send({ id, error: 'updateTabGroup requires non-empty from/to titles' })
          return
        }

        const fromIsDefault = from === DEFAULT_TAB_GROUP_TITLE
        const isRename = to !== from
        let movedTabs = 0
        store.setState((state) => {
          const newTabs = new Map(state.tabs)
          for (const [tabId, info] of newTabs) {
            if (
              !shouldUpdateTabGroupForTab({
                currentTitle: info.groupTitle || DEFAULT_TAB_GROUP_TITLE,
                currentKey: info.groupKey,
                from,
                key,
                ownedOnly: remote,
              })
            ) {
              continue
            }
            const changedTitle = isRename && info.groupTitle !== to
            const changedColor = color !== undefined && info.groupColor !== color
            if (!changedTitle && !changedColor) {
              continue
            }
            newTabs.set(tabId, {
              ...info,
              groupTitle: isRename ? to : info.groupTitle,
              groupColor: color ?? info.groupColor,
            })
            movedTabs++
          }
          return { tabs: newTabs }
        })

        // Update live custom groups directly so tabs move/recolor without an
        // ungroup/regroup flicker. syncTabGroup (triggered by the state
        // change above) then consolidates duplicates if a group named `to`
        // already existed. Default-group updates skip this: sync moves the
        // session's tabs out (rename) or recolors the group (color-only).
        // Remote updates skip it too: a physical group may hold local tabs.
        if (!fromIsDefault && !remote) {
          const managedTitles = await getManagedTabGroupTitles()
          if (managedTitles.has(from)) {
            const persisted = await loadManagedTabGroups()
            const ownedTabIds = new Set([...persisted.ownedTabIds, ...store.getState().tabs.keys()])
            // Preserve a previously chosen explicit color across a plain rename
            const explicitColor: chrome.tabGroups.ColorEnum | undefined =
              color ||
              Array.from(store.getState().tabs.values()).find((info) => {
                return (info.groupTitle || DEFAULT_TAB_GROUP_TITLE) === to && info.groupColor
              })?.groupColor
            const allGroups = await chrome.tabGroups.query({})
            for (const group of allGroups) {
              if (group.title !== from) {
                continue
              }
              // Never touch a group holding tabs playwriter doesn't own
              // (a user group the session joined via title collision). The
              // state rewrite above makes sync move our tabs into a fresh
              // group with the new name instead.
              const tabsInGroup = await chrome.tabs.query({ groupId: group.id })
              const hasForeignTabs = tabsInGroup.some((t) => t.id !== undefined && !ownedTabIds.has(t.id))
              if (hasForeignTabs) {
                continue
              }
              await chrome.tabGroups.update(group.id, {
                title: to,
                color: explicitColor || colorForTabGroupTitle(to),
              })
            }
            // Track the renamed title so leftover cleanup still finds the group
            // even when no state change triggers a sync (e.g. relay was down).
            if (isRename) {
              persisted.titles.delete(from)
              persisted.titles.add(to)
              saveManagedTabGroups(persisted)
            }
          }
        }

        send({ id, result: { success: true, movedTabs } satisfies UpdateTabGroupResult })
      } catch (error: any) {
        logger.error('Failed to update tab group:', error)
        send({ id, error: error.message })
      }
    })
    .catch((e) => {
      logger.debug('updateTabGroup queue error:', e)
    })
}

export function handleTabGroupUpdated(tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab): void {
  // Chrome 155 can create child tabs inside the group without a later groupId change.
  // Recorded events: https://github.com/remorses/playwriter/issues/133#issuecomment-6278536708
  const isUntrackedGroupedTabLoading =
    changeInfo.status === 'loading' &&
    tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
    !store.getState().tabs.has(tabId)
  if (changeInfo.groupId === undefined && !isUntrackedGroupedTabLoading) {
    return
  }
  const signal = deps.getDebuggerCancellationSignal()
  // Queue tab group operations to serialize with syncTabGroup and disconnectEverything
  tabGroupQueue = tabGroupQueue
    .then(async () => {
      // Query managed groups by title - no stale cached IDs. The event is only
      // the trigger: this task runs later on the queue, so the live
      // group membership is re-read for every decision (a stale event id could
      // otherwise adopt a group the user already dragged the tab out of).
      const managedTitles = await getManagedTabGroupTitles()
      const readManagedGroups = async (): Promise<chrome.tabGroups.TabGroup[]> => {
        const allGroups = await chrome.tabGroups.query({})
        return allGroups.filter((g) => g.title && managedTitles.has(g.title))
      }
      const readCurrentTab = async (): Promise<chrome.tabs.Tab | undefined> => {
        return await chrome.tabs.get(tabId).catch(() => {
          return undefined
        })
      }

      const managedGroups = await readManagedGroups()
      if (managedGroups.length === 0) {
        return
      }
      const currentTab = await readCurrentTab()
      const currentGroupId = currentTab?.groupId ?? chrome.tabGroups.TAB_GROUP_ID_NONE
      const { tabs } = store.getState()
      const currentGroup = managedGroups.find((g) => g.id === currentGroupId)
      if (currentGroup) {
        const tabInfo = tabs.get(tabId)
        const targetUrl = currentTab?.pendingUrl || currentTab?.url || tab.pendingUrl || tab.url
        if (!tabInfo && !isRestrictedUrl(targetUrl)) {
          // Cancellation revokes group updates queued before the user stopped debugging.
          if (signal.aborted || pendingGroupRemovals.has(tabId)) return
          // Chrome puts window.open / target=_blank tabs into the opener's group. Those
          // popups belong to the opener's session, so they inherit its ownership key.
          const sourceTabId = popupSourceTabMap.get(tabId) ?? currentTab?.openerTabId ?? tab.openerTabId
          const sourceTabInfo = sourceTabId === undefined ? undefined : tabs.get(sourceTabId)
          const isRemoteChild =
            sourceTabId !== undefined && deps.isRemoteActive() && deps.isRemoteOwnedTab(sourceTabId)
          logger.debug('Tab added to managed group:', tabId, currentGroup.title, 'source:', sourceTabId)
          const attach = () =>
            deps.connectTab(tabId, {
              groupTitle: currentGroup.title,
              groupKey: sourceTabInfo?.groupKey,
              groupColor: sourceTabInfo?.groupColor,
            })
          await (isRemoteChild ? deps.attachForRemote(tabId, attach) : attach())
          return
        }
        // Tab dragged between managed groups: adopt the new title so sync
        // never fights the user by moving the tab back. Dragging tabs across
        // session groups is allowed — grouping is cosmetic.
        const currentTitle = currentGroup.title
        if (
          tabInfo &&
          currentTitle &&
          ((tabInfo.groupTitle || DEFAULT_TAB_GROUP_TITLE) !== currentTitle || tabInfo.skipGroup)
        ) {
          logger.debug('Tab moved between managed groups, adopting title:', tabId, currentTitle)
          store.setState((state) => {
            const newTabs = new Map(state.tabs)
            const existing = newTabs.get(tabId)
            if (!existing) {
              return state
            }
            newTabs.set(tabId, { ...existing, groupTitle: currentTitle, skipGroup: false })
            return { tabs: newTabs }
          })
        }
        return
      }

      const tabInfo = tabs.get(tabId)
      if (tabInfo?.skipGroup) return
      if (
        !shouldDisconnectAfterTabGroupChange({
          currentGroupId,
          managedGroupIds: managedGroups.map((g) => g.id),
          tabState: tabInfo?.state,
        })
      ) {
        logger.debug(
          'Ignoring stale tab group change:',
          tabId,
          'eventGroupId:',
          changeInfo.groupId,
          'currentGroupId:',
          currentGroupId,
          'state:',
          tabInfo?.state,
        )
        return
      }
      // "Move group to new window" fires transient groupId=NONE events while
      // Chrome detaches/reattaches the tabs. Re-check after a short delay with
      // FRESH group ids without holding tabGroupQueue asleep for 500ms.
      setTimeout(() => {
        tabGroupQueue = tabGroupQueue
          .then(async () => {
            const recheckedGroups = await readManagedGroups()
            const recheckedTab = await readCurrentTab()
            const recheckedGroupId = recheckedTab?.groupId ?? chrome.tabGroups.TAB_GROUP_ID_NONE
            const freshInfo = store.getState().tabs.get(tabId)
            if (freshInfo?.skipGroup) return
            if (
              !shouldDisconnectAfterTabGroupChange({
                currentGroupId: recheckedGroupId,
                managedGroupIds: recheckedGroups.map((g) => g.id),
                tabState: freshInfo?.state,
              })
            ) {
              logger.debug('Tab regrouped during recheck, keeping connection:', tabId)
              return
            }
            logger.debug('Tab manually removed from managed groups:', tabId)
            if (deps.isAutomaticTab(tabId)) deps.pauseAutomaticTab(tabId)
            await deps.disconnectTab(tabId)
          })
          .catch((e) => {
            logger.debug('onTabUpdated recheck error:', e)
          })
      }, 500)
    })
    .catch((e) => {
      logger.debug('onTabUpdated handler error:', e)
    })
}

export function trackNavigationTarget(details: chrome.webNavigation.WebNavigationSourceCallbackDetails): void {
  popupSourceTabMap.set(details.tabId, details.sourceTabId)
  setTimeout(() => {
    popupSourceTabMap.delete(details.tabId)
  }, 10000)
  void maybeAttachRemoteChildTab(details)
}

// While sharing, window.open / target=_blank tabs opened FROM a remote-owned tab
// (anchor or a tab the remote opened) attach so remote agent flows (OAuth
// redirects, payment popups, etc) keep working. Popup windows are handled by the relocation listener below instead:
// the debugger cannot attach to tabs still living in a separate popup window.
export async function maybeAttachRemoteChildTab(details: { tabId: number; sourceTabId: number }): Promise<void> {
  if (!deps.isRemoteActive() || !deps.isRemoteOwnedTab(details.sourceTabId)) {
    return
  }
  let tab: chrome.tabs.Tab
  try {
    tab = await chrome.tabs.get(details.tabId)
  } catch {
    return
  }
  if (isRestrictedUrl(tab.pendingUrl || tab.url)) {
    return
  }
  const win = await chrome.windows.get(tab.windowId).catch(() => {
    return null
  })
  if (!win || win.type !== 'normal') {
    return
  }
  if (store.getState().tabs.has(details.tabId)) {
    return
  }
  try {
    // Child tabs join the source tab's group so session tabs stay together
    const sourceTabInfo = store.getState().tabs.get(details.sourceTabId)
    await deps.attachForRemote(details.tabId, () => {
      return deps.connectTab(details.tabId, {
        groupTitle: sourceTabInfo?.groupTitle,
        groupKey: sourceTabInfo?.groupKey,
        groupColor: sourceTabInfo?.groupColor,
      })
    })
  } catch (error) {
    logger.debug('Failed to attach remote child tab:', details.tabId, error)
  }
}

// Relocate popup windows opened by a Better Playwriter-connected tab into the
// source tab's window as a regular tab, since Better Playwriter cannot attach
// its debugger to separate popup windows. When the source tab is NOT
// connected, leave the popup alone so unrelated sites keep normal Chrome
// popup behavior. After relocation, auto-attach Better Playwriter to the new
// tab so it appears in context.pages().
export async function handlePopupWindowCreated(popupWindow: chrome.windows.Window): Promise<void> {
  if (popupWindow.type !== 'popup' || popupWindow.id === undefined) {
    return
  }
  try {
    // Retry tab discovery — windows.onCreated can fire before
    // chrome.tabs.query({ windowId }) sees the new popup tab.
    let popupTabs: chrome.tabs.Tab[] = []
    for (let attempt = 0; attempt < 5; attempt++) {
      popupTabs = await chrome.tabs.query({ windowId: popupWindow.id })
      if (popupTabs.length > 0) break
      await sleep(20)
    }
    const tabIds = popupTabs.map((t) => t.id).filter(isTruthy)
    if (tabIds.length === 0) {
      logger.debug(`Popup window ${popupWindow.id} has no tabs after retry, skipping`)
      return
    }

    const { tabs: connectedTabs } = store.getState()
    let sourceTabId: number | undefined
    for (const tabId of tabIds) {
      const candidate = popupSourceTabMap.get(tabId)
      if (candidate !== undefined && connectedTabs.has(candidate)) {
        sourceTabId = candidate
        break
      }
    }
    for (const tabId of tabIds) {
      popupSourceTabMap.delete(tabId)
    }
    if (sourceTabId === undefined) {
      logger.debug(
        `Popup window ${popupWindow.id} not opened by a Better Playwriter-connected tab, leaving alone (tabs=${JSON.stringify(tabIds)})`,
      )
      return
    }

    let destinationWindowId: number
    try {
      const sourceTab = await chrome.tabs.get(sourceTabId)
      if (sourceTab.windowId === undefined) {
        const focused = await chrome.windows.getLastFocused({ populate: false })
        if (focused.id === undefined || focused.id === popupWindow.id) {
          return
        }
        destinationWindowId = focused.id
      } else {
        destinationWindowId = sourceTab.windowId
      }
    } catch (e) {
      logger.debug(`Source tab ${sourceTabId} no longer exists, skipping relocation:`, e)
      return
    }

    logger.debug(
      `Relocating ${tabIds.length} popup tab(s) from window ${popupWindow.id} into source window ${destinationWindowId} (sourceTabId=${sourceTabId})`,
    )
    await chrome.tabs.move(tabIds, { windowId: destinationWindowId, index: -1 })
    try {
      await chrome.windows.remove(popupWindow.id)
    } catch {
      // Chrome may have already closed the empty popup window.
    }
    // Popups join the opener tab's group so session tabs stay together
    const sourceTabInfo = connectedTabs.get(sourceTabId)
    // Popups of remote-owned tabs are remote work: Stop sharing detaches them.
    const isRemotePopup = deps.isRemoteActive() && deps.isRemoteOwnedTab(sourceTabId)
    for (const tabId of tabIds) {
      if (connectedTabs.has(tabId)) continue
      const attach = () => {
        return deps.connectTab(tabId, {
          groupTitle: sourceTabInfo?.groupTitle,
          groupKey: sourceTabInfo?.groupKey,
          groupColor: sourceTabInfo?.groupColor,
        })
      }
      try {
        await (isRemotePopup ? deps.attachForRemote(tabId, attach) : attach())
      } catch (e) {
        logger.warn(`Failed to auto-connect relocated popup tab ${tabId}:`, e)
      }
    }
  } catch (e) {
    logger.warn('Failed to relocate popup window:', e)
  }
}
