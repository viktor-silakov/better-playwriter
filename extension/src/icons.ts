import type { ExecutionBadge } from 'better-playwriter/src/execution-protocol'
import { isOwnExtensionPage, isRestrictedUrl, store } from './runtime-state'
import type { ExtensionState, TabInfo } from './types'

export const executionBadges = new Map<number, { targetId: string; badge: ExecutionBadge }>()

// Each state has its own icon color, so states differ without a badge (extension/scripts/generate-icons.mjs).
// Badges are left for what needs attention: WAIT, errors and the connected tab count.
export const icons = {
  connected: {
    path: {
      '16': '/icons/icon-connected-16.png',
      '32': '/icons/icon-connected-32.png',
      '48': '/icons/icon-connected-48.png',
      '128': '/icons/icon-connected-128.png',
    },
    title: 'Connected - Click to disconnect',
    badgeText: '',
    badgeColor: [64, 64, 64, 255] as [number, number, number, number],
  },
  connecting: {
    path: {
      '16': '/icons/icon-connecting-16.png',
      '32': '/icons/icon-connecting-32.png',
      '48': '/icons/icon-connecting-48.png',
      '128': '/icons/icon-connecting-128.png',
    },
    title: 'Waiting for Better Playwriter…',
    badgeText: '',
    badgeColor: [64, 64, 64, 255] as [number, number, number, number],
  },
  idle: {
    path: {
      '16': '/icons/icon-idle-16.png',
      '32': '/icons/icon-idle-32.png',
      '48': '/icons/icon-idle-48.png',
      '128': '/icons/icon-idle-128.png',
    },
    title: 'Click to attach debugger',
    badgeText: '',
    badgeColor: [64, 64, 64, 255] as [number, number, number, number],
  },
  restricted: {
    path: {
      '16': '/icons/icon-restricted-16.png',
      '32': '/icons/icon-restricted-32.png',
      '48': '/icons/icon-restricted-48.png',
      '128': '/icons/icon-restricted-128.png',
    },
    title: 'Cannot attach to this page',
    badgeText: '',
    badgeColor: [64, 64, 64, 255] as [number, number, number, number],
  },
  extensionReplaced: {
    path: {
      '16': '/icons/icon-replaced-16.png',
      '32': '/icons/icon-replaced-32.png',
      '48': '/icons/icon-replaced-48.png',
      '128': '/icons/icon-replaced-128.png',
    },
    title: 'Another Better Playwriter extension connected - Click to retry',
    badgeText: '!',
    badgeColor: [220, 38, 38, 255] as [number, number, number, number],
  },
  tabError: {
    path: {
      '16': '/icons/icon-error-16.png',
      '32': '/icons/icon-error-32.png',
      '48': '/icons/icon-error-48.png',
      '128': '/icons/icon-error-128.png',
    },
    title: 'Error',
    badgeText: '!',
    badgeColor: [220, 38, 38, 255] as [number, number, number, number],
  },
  running: {
    path: {
      '16': '/icons/icon-running-16.png',
      '32': '/icons/icon-running-32.png',
      '48': '/icons/icon-running-48.png',
      '128': '/icons/icon-running-128.png',
    },
    title: 'Better Playwriter is running',
    badgeText: '',
    badgeColor: [64, 64, 64, 255] as [number, number, number, number],
  },
  waiting: {
    path: {
      '16': '/icons/icon-waiting-16.png',
      '32': '/icons/icon-waiting-32.png',
      '48': '/icons/icon-waiting-48.png',
      '128': '/icons/icon-waiting-128.png',
    },
    title: 'Better Playwriter is waiting for you',
    badgeText: 'WAIT',
    badgeColor: [219, 39, 119, 255] as [number, number, number, number],
  },
} as const

// Chrome shows the default action values (no tabId) on every tab without per-tab values, and
// clears a tab's values when it loads a new document. Title changes and pushState keep them.
export function setActionIcon({
  tabId,
  iconConfig,
  title,
  badgeText,
}: {
  tabId?: number
  iconConfig: (typeof icons)[keyof typeof icons]
  title: string
  badgeText: string | undefined
}): void {
  void chrome.action.setIcon({ tabId, path: iconConfig.path })
  void chrome.action.setTitle({ tabId, title })
  void chrome.action.setBadgeBackgroundColor({ tabId, color: iconConfig.badgeColor })
  // No text clears the tab's badge text so the default badge shows.
  // TODO: drop the cast after updating @types/chrome to 0.3, where text is optional.
  // https://developer.chrome.com/docs/extensions/reference/api/action#method-setBadgeText
  void chrome.action.setBadgeText({ tabId, text: badgeText } as chrome.action.BadgeTextDetails)
}

export function countConnectedTabs(tabs: Map<number, TabInfo>): number {
  return Array.from(tabs.values()).filter((t) => t.state === 'connected').length
}

export function updateDefaultIcon(): void {
  const { connectionState, tabs, errorText } = store.getState()
  if (connectionState === 'extension-replaced') {
    const iconConfig = icons.extensionReplaced
    setActionIcon({ iconConfig, title: errorText || iconConfig.title, badgeText: iconConfig.badgeText })
    return
  }
  const connectedCount = countConnectedTabs(tabs)
  setActionIcon({
    iconConfig: icons.idle,
    title: icons.idle.title,
    badgeText: connectedCount > 0 ? String(connectedCount) : '',
  })
}

export function updateTabIcon({ tabId, tabUrl }: { tabId: number; tabUrl: string | undefined }): void {
  const { connectionState, tabs, errorText } = store.getState()
  const tabInfo = tabs.get(tabId)

  const iconConfig = (() => {
    if (connectionState === 'extension-replaced') return icons.extensionReplaced
    if (isRestrictedUrl(tabUrl) && !isOwnExtensionPage(tabUrl)) return icons.restricted
    if (tabInfo?.state === 'error') return icons.tabError
    if (tabInfo?.state === 'connecting') return icons.connecting
    if (tabInfo?.state === 'connected') return icons.connected
    return icons.idle
  })()

  const title = (() => {
    if (connectionState === 'extension-replaced' && errorText) return errorText
    if (tabInfo?.errorText) return tabInfo.errorText
    return iconConfig.title
  })()

  const activity = iconConfig === icons.connected ? getExecutionBadge(tabId) : undefined
  const activityIcon = activity ? (activity.badge.state === 'waiting' ? icons.waiting : icons.running) : undefined
  setActionIcon({
    tabId,
    iconConfig: activityIcon ?? iconConfig,
    title: activityIcon?.title ?? title,
    badgeText: (activityIcon ?? iconConfig).badgeText || undefined,
  })
}

export function getExecutionBadge(tabId: number) {
  const activity = executionBadges.get(tabId)
  const tab = store.getState().tabs.get(tabId)
  return activity && tab?.targetId === activity.targetId && tab.state === 'connected' ? activity : undefined
}

export function setExecutionBadge(tabId: number, targetId: string, badge: ExecutionBadge): void {
  executionBadges.set(tabId, { targetId, badge })
  refreshExecutionBadge(tabId)
}

export function clearExecutionBadge(tabId: number, refresh = true): void {
  executionBadges.delete(tabId)
  if (refresh) {
    refreshExecutionBadge(tabId)
  }
}

export function clearAllExecutionBadges(): void {
  for (const tabId of executionBadges.keys()) {
    executionBadges.delete(tabId)
    refreshExecutionBadge(tabId)
  }
}

export function pruneExecutionBadges(tabs: Map<number, TabInfo>): void {
  for (const [tabId, activity] of executionBadges) {
    if (tabs.get(tabId)?.targetId !== activity.targetId) {
      executionBadges.delete(tabId)
    }
  }
}

export function refreshExecutionBadge(tabId: number): void {
  void chrome.tabs.get(tabId).then(
    (tab) => updateTabIcon({ tabId, tabUrl: tab.url }),
    () => {},
  )
}

/** Sets the default icon and every tab's icon. Runs at startup and when extension-replaced toggles. */
export async function updateAllIcons(): Promise<void> {
  updateDefaultIcon()
  for (const tab of await chrome.tabs.query({})) {
    if (tab.id !== undefined) updateTabIcon({ tabId: tab.id, tabUrl: tab.url })
  }
}

export function updateIconsForStoreChange({ state, prevState }: { state: ExtensionState; prevState: ExtensionState }): void {
  const isReplaced = state.connectionState === 'extension-replaced'
  if (isReplaced !== (prevState.connectionState === 'extension-replaced')) {
    void updateAllIcons()
    return
  }
  if (countConnectedTabs(state.tabs) !== countConnectedTabs(prevState.tabs) || state.errorText !== prevState.errorText) {
    updateDefaultIcon()
  }
  for (const tabId of new Set([...prevState.tabs.keys(), ...state.tabs.keys()])) {
    const prev = prevState.tabs.get(tabId)
    const next = state.tabs.get(tabId)
    if (prev?.state === next?.state && prev?.errorText === next?.errorText && prev?.targetId === next?.targetId) continue
    // The URL decides the restricted icon. A closed tab rejects and needs no icon
    chrome.tabs.get(tabId).then(
      (tab) => updateTabIcon({ tabId, tabUrl: tab.url }),
      () => {},
    )
  }
}
