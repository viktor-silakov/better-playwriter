import { CDPEventFor, ProtocolMapping } from './cdp-types.js'

export const VERSION = 1

export const INVENTORY_READY_CAPABILITY = 'inventory-ready-v1'
export const RECORDER_AUTH_CAPABILITY = 'recorder-auth'

// Browser WebSocket.close() only allows 1000 or 3000-4999. 1011 throws InvalidAccessError.
export const EXTENSION_INVENTORY_TIMEOUT_CLOSE = 4005
export const EXTENSION_INVENTORY_FAILED_CLOSE = 4006

export function isBrowserAllowedWebSocketCloseCode(code: number): boolean {
  return code === 1000 || (code >= 3000 && code <= 4999)
}

// ============================================================================
// Tab groups. Each CLI session can have a custom tab group title (default
// 'playwriter', or 'remote' for remote-control sessions). The title travels
// with Target.createTarget / createInitialTab messages; the extension stores it
// per tab and derives Chrome group membership from it. Pure planning helpers
// live here so they are testable from the playwriter package.
// ============================================================================

export const DEFAULT_TAB_GROUP_TITLE = 'playwriter'
export const REMOTE_TAB_GROUP_TITLE = 'remote'

/** Normalize a user-provided tab group title. Returns null when unusable. */
export function normalizeTabGroupTitle(title: unknown): string | null {
  if (typeof title !== 'string') {
    return null
  }
  // Strip control/format characters so a title can't forge relay log lines.
  const trimmed = title.replace(/\p{C}/gu, ' ').trim()
  if (!trimmed) {
    return null
  }
  // Chrome truncates long titles visually; cap to keep messages/storage sane.
  return trimmed.slice(0, 80)
}

/** Mirrors chrome.tabGroups.Color — protocol.ts must not depend on chrome types. */
export type TabGroupColor = 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange'

/** Every color Chrome tab groups support, for --tab-group-color validation. */
export const TAB_GROUP_ALL_COLORS: TabGroupColor[] = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
]

/** Normalize a user-provided tab group color. Returns null when not a Chrome color.
 *  Takes unknown because values arrive from JSON bodies (a number must 400, not throw). */
export function normalizeTabGroupColor(color: unknown): TabGroupColor | null {
  if (typeof color !== 'string') {
    return null
  }
  const lowered = color.trim().toLowerCase()
  return TAB_GROUP_ALL_COLORS.find((c) => c === lowered) || null
}

/** Hash palette excludes green so auto-colored custom groups stand out from the default. */
const TAB_GROUP_COLORS: TabGroupColor[] = ['grey', 'blue', 'red', 'yellow', 'pink', 'purple', 'cyan', 'orange']

/** Deterministic color per group title. Default group stays green so custom groups stand out. */
export function colorForTabGroupTitle(title: string): TabGroupColor {
  if (title === DEFAULT_TAB_GROUP_TITLE) {
    return 'green'
  }
  let hash = 0
  for (let i = 0; i < title.length; i++) {
    hash = (hash * 31 + title.charCodeAt(i)) | 0
  }
  return TAB_GROUP_COLORS[Math.abs(hash) % TAB_GROUP_COLORS.length]
}

export function shouldDisconnectAfterTabGroupChange(options: {
  currentGroupId: number
  /** Group ids of ALL playwriter-managed groups (default + per-session custom groups) */
  managedGroupIds: number[]
  tabState: 'connecting' | 'connected' | 'error' | undefined
}): boolean {
  const { currentGroupId, managedGroupIds, tabState } = options
  if (managedGroupIds.length === 0) {
    return false
  }
  if (tabState !== 'connected') {
    return false
  }
  return !managedGroupIds.includes(currentGroupId)
}

export function shouldUpdateTabGroupForTab({
  currentTitle,
  currentKey,
  from,
  key,
  ownedOnly = false,
}: {
  currentTitle: string
  currentKey?: string
  from: string
  key?: string
  /** Only move tabs the session owns (`key`), even for custom groups. Used for remote-control relays. */
  ownedOnly?: boolean
}): boolean {
  if (currentTitle !== from) {
    return false
  }
  if (from !== DEFAULT_TAB_GROUP_TITLE && !ownedOnly) {
    return true
  }
  return Boolean(key && currentKey === key)
}

export type TabGroupSyncInput = {
  /** Desired grouping: connected tab id → resolved group title (and optional windowId) */
  desiredTabs: Array<{ tabId: number; title: string; windowId?: number }>
  /** Live Chrome groups whose title is playwriter-managed, with member tab ids (and optional windowId).
   *  Order matters: the first group per (windowId, title) is kept, later ones are duplicates. */
  groups: Array<{ groupId: number; title: string; tabIds: number[]; windowId?: number }>
  /** Tab ids playwriter ever grouped (tracked + persisted from previous syncs).
   *  Only these may be ungrouped — a user group whose title collides with a
   *  session's group name must never lose the user's own tabs. */
  ownedTabIds: number[]
}

export type TabGroupSyncPlan = {
  /** Tabs to remove from managed groups (disconnected leftovers) */
  ungroupTabIds: number[]
  /** Group these tabs under the title within a single window.
   *  groupId set = add to existing group in that window,
   *  groupId undefined = create a new group (in windowId when provided). */
  groupOps: Array<{ title: string; tabIds: number[]; groupId?: number; windowId?: number }>
  /** Existing groups that need their title/color enforced (Chrome can reset them) */
  updateOps: Array<{ groupId: number; title: string }>
}

/**
 * Pure planner for tab group sync. Data in, operations out — no chrome.* calls.
 * Invariants:
 * - Never touches tabs outside the provided managed groups.
 * - Never ungroups tabs playwriter didn't group itself (ownedTabIds) so user
 *   groups with a colliding title keep their own tabs.
 * - Scopes groups by (windowId, title) when windowId is provided so tabs are
 *   never yanked across Chrome windows into another window's group.
 * - Duplicate groups with the same (windowId, title) are drained (first group wins).
 * - A tab desired under title A but sitting in managed group B is moved via a
 *   single group op (no intermediate ungroup, avoids flicker).
 * - Execute groupOps BEFORE ungroupTabIds: ungrouping first can empty the
 *   keeper group, Chrome deletes it, and the group op fails on a dead id.
 */
export function computeTabGroupSyncPlan(input: TabGroupSyncInput): TabGroupSyncPlan {
  const scopeKey = (title: string, windowId?: number): string => `${windowId ?? ''}\0${title}`
  const ownedTabIds = new Set(input.ownedTabIds)
  const desiredByScope = new Map<string, { title: string; windowId?: number; tabIds: number[] }>()
  const desiredScopeByTab = new Map<number, string>()
  for (const { tabId, title, windowId } of input.desiredTabs) {
    const scope = scopeKey(title, windowId)
    desiredScopeByTab.set(tabId, scope)
    const entry = desiredByScope.get(scope)
    if (entry) {
      entry.tabIds.push(tabId)
    } else {
      desiredByScope.set(scope, { title, windowId, tabIds: [tabId] })
    }
  }

  const keeperByScope = new Map<string, { groupId: number; tabIds: number[] }>()
  const ungroupTabIds: number[] = []
  for (const group of input.groups) {
    const groupScope = scopeKey(group.title, group.windowId)
    const keeper = keeperByScope.get(groupScope)
    const isDuplicate = keeper !== undefined
    if (!isDuplicate) {
      keeperByScope.set(groupScope, { groupId: group.groupId, tabIds: group.tabIds })
    }
    for (const tabId of group.tabIds) {
      const desiredScope = desiredScopeByTab.get(tabId)
      // Tab desired in this exact window+title group: keep it (unless it sits in a duplicate,
      // then the group op below moves it into the keeper).
      if (desiredScope === groupScope && !isDuplicate) {
        continue
      }
      // Tab desired under another managed group (or in its window's keeper): the group op moves it.
      if (desiredScope !== undefined) {
        continue
      }
      // A user's own tab in a colliding group: hands off.
      if (!ownedTabIds.has(tabId)) {
        continue
      }
      // Not desired anywhere: leftover from a disconnected tab.
      ungroupTabIds.push(tabId)
    }
  }

  const groupOps: TabGroupSyncPlan['groupOps'] = []
  const updateOps: TabGroupSyncPlan['updateOps'] = []
  for (const [scope, { title, windowId, tabIds }] of desiredByScope) {
    const keeper = keeperByScope.get(scope)
    const alreadyInKeeper = new Set(keeper?.tabIds || [])
    const toAdd = tabIds.filter((tabId) => {
      return !alreadyInKeeper.has(tabId)
    })
    if (toAdd.length > 0) {
      groupOps.push({
        title,
        tabIds: toAdd,
        ...(keeper ? { groupId: keeper.groupId } : {}),
        ...(windowId !== undefined ? { windowId } : {}),
      })
    } else if (keeper) {
      updateOps.push({ groupId: keeper.groupId, title })
    }
  }

  return { ungroupTabIds, groupOps, updateOps }
}

type ForwardCDPCommand = {
  [K in keyof ProtocolMapping.Commands]: {
    id: number
    method: 'forwardCDPCommand'
    params: {
      method: K
      sessionId?: string
      params?: ProtocolMapping.Commands[K]['paramsType'][0]
      source?: 'playwriter'
      /** Tab group title for Target.createTarget — which group the new tab joins.
       *  Old extensions ignore this field (tab lands in the default group). */
      tabGroup?: string
      /** Opaque session ownership key for Target.createTarget. Group titles are not
       *  identities — the key scopes `updateTabGroup` renames to the session's
       *  own tabs (a default-group rename must not steal manually toggled tabs). */
      tabGroupKey?: string
      /** Explicit tab group color chosen with --tab-group-color. When absent
       *  the group color is derived from the title hash (default group: green). */
      tabGroupColor?: TabGroupColor
    }
  }
}[keyof ProtocolMapping.Commands]

export type ExtensionCommandMessage = ForwardCDPCommand

export type ExtensionResponseMessage = {
  id: number
  method?: undefined
  result?: any
  error?: string
}

/**
 * This produces a discriminated union for narrowing, similar to ForwardCDPCommand,
 * but for forwarded CDP events. Uses CDPEvent to maintain proper type extraction.
 */
export type ExtensionEventMessage = {
  [K in keyof ProtocolMapping.Events]: {
    id?: undefined
    method: 'forwardCDPEvent'
    params: {
      method: CDPEventFor<K>['method']
      sessionId?: string
      params?: CDPEventFor<K>['params']
      /** Target.attachedToTarget for a tab: the ownership key of the session that created it (or opened its opener).
       *  Missing for tabs the user toggled and from old extensions, which makes the tab shared by all sessions. */
      ownerKey?: string
    }
  }
}[keyof ProtocolMapping.Events]

export type ExtensionLogMessage = {
  id?: undefined
  method: 'log'
  params: {
    level: 'log' | 'debug' | 'info' | 'warn' | 'error'
    args: string[]
  }
}

export type ExtensionPongMessage = {
  id?: undefined
  method: 'pong'
}

export type ServerPingMessage = {
  method: 'ping'
  id?: undefined
}

export type ExtensionHelloMessage = {
  id?: undefined
  method: 'hello'
  params: {
    browser?: string
    email?: string
    id?: string
    installId?: string
    /** Legacy field accepted on the wire. User-assigned labels are ignored. */
    profileLabel?: string
    version?: string
    remote?: boolean
  }
}

export type ExtensionReadyMessage = {
  id?: undefined
  method: 'ready'
}

export const TAB_ASSIGNMENT_CAPABILITY = 'tab-assignment-1'

export type TabAssignmentChoice = { sessionId: string; label: string }

export type ExtensionTabAssignmentMessage = {
  id?: undefined
  method: 'assignLocalTab'
  params: { targetId: string; sessionId: string | null }
}

export type ExtensionMessage =
  | ExtensionResponseMessage
  | ExtensionEventMessage
  | ExtensionLogMessage
  | ExtensionPongMessage
  | ExtensionHelloMessage
  | ExtensionReadyMessage
  | ExtensionTabAssignmentMessage

// Tab group command messages (relay -> extension)

/** Sent by the relay when a session's tab group is renamed via
 *  `playwriter session update`. Old extensions fall through their CDP handler
 *  and reply `{id}` with no result — the relay treats a missing `success` as
 *  "extension too old" and warns (the new name still applies to future tabs). */
export type UpdateTabGroupMessage = {
  id: number
  method: 'updateTabGroup'
  params: {
    from: string
    /** New title. Equal to `from` when only the color changes. */
    to: string
    /** Opaque session ownership key. Required to move default-group tabs: only tabs
     *  created by this session follow the rename out of the shared default group. */
    key?: string
    /** New explicit color for the group. Absent = keep the current color rule. */
    color?: TabGroupColor
  }
}

export type UpdateTabGroupResult = {
  success: boolean
  /** Number of tracked tabs whose group title was rewritten */
  movedTabs: number
}

/** Sent by the relay on `/cli/session/delete` with `closeCreatedTabs` (SDK `connection.close()`).
 *  Closes tabs whose groupKey is `key`: tabs the session created and popups they opened.
 *  Old extensions reply `{id}` with no result; the relay then warns and tabs stay open. */
export type CloseTabsForKeyMessage = {
  id: number
  method: 'closeTabsForKey'
  params: {
    /** Opaque session ownership key */
    key: string
  }
}

export type CloseTabsForKeyResult = {
  success: boolean
  closedTabs: number
}

export type CreateInitialTabParams = {
  /** Tab group title the auto-created tab joins (default 'playwriter') */
  tabGroup?: string
  /** Opaque session ownership key (see ForwardCDPCommand.tabGroupKey) */
  tabGroupKey?: string
  /** Explicit tab group color (see ForwardCDPCommand.tabGroupColor) */
  tabGroupColor?: TabGroupColor
}

// Keep the response shape expected by older relays and executors.
export const REMOVED_GHOST_BROWSER_RESULT = {
  success: false,
  error: 'Ghost Browser APIs are no longer supported by Better Playwriter.',
} as const
