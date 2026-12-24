import {
  AUTO_ATTACH_STORAGE_KEY,
  autoAttachMaskForUrl,
  matchesAutoAttachMask,
  readAutoAttachSettings,
  type AutoAttachSettings,
} from 'better-playwriter/src/auto-attach-rules'
import { isRestrictedUrl, logger, store, withTimeout } from './runtime-state'

export type AutoAttachDeps = {
  isRemoteActive: () => boolean
  getTabGroupQueue: () => Promise<void>
  getManagedTabGroupTitles: () => Promise<Set<string>>
  connectTab: (tabId: number, options?: { signal?: AbortSignal; skipGroup?: boolean }) => Promise<void>
  disconnectTab: (tabId: number) => Promise<void>
}

let deps: AutoAttachDeps = {
  isRemoteActive: () => false,
  getTabGroupQueue: () => Promise.resolve(),
  getManagedTabGroupTitles: async () => new Set(),
  connectTab: async () => {},
  disconnectTab: async () => {},
}

export function configureAutoAttach(nextDeps: AutoAttachDeps): void {
  deps = nextDeps
}

const AUTO_ATTACH_PAUSED_TABS_KEY = 'playwriterAutoAttachPausedTabs'
export const pausedAutoAttachTabs = new Set<number>()
export const automaticTabs = new Map<number, { abort: AbortController; masks: string[] }>()
export const pendingAutoAttachMasks = new Map<number, string>()
export const autoAttachPausesReady = withTimeout(chrome.storage.session.get(AUTO_ATTACH_PAUSED_TABS_KEY), 2000, {})
  .then((stored: Record<string, unknown>) => {
    const tabIds = stored[AUTO_ATTACH_PAUSED_TABS_KEY]
    if (Array.isArray(tabIds)) {
      for (const tabId of tabIds) {
        if (typeof tabId === 'number') pausedAutoAttachTabs.add(tabId)
      }
    }
  })
export let autoAttachSettingsQueue: Promise<void> = Promise.resolve()
let cachedAutoAttachSettings: AutoAttachSettings | null = null

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === 'local' && AUTO_ATTACH_STORAGE_KEY in changes) {
    cachedAutoAttachSettings = readAutoAttachSettings(changes[AUTO_ATTACH_STORAGE_KEY]?.newValue)
  }
})

export async function loadAutoAttachSettings(): Promise<AutoAttachSettings> {
  if (cachedAutoAttachSettings !== null) {
    return cachedAutoAttachSettings
  }
  const values = await chrome.storage.local.get(AUTO_ATTACH_STORAGE_KEY)
  const parsed = readAutoAttachSettings(values[AUTO_ATTACH_STORAGE_KEY])
  if (cachedAutoAttachSettings === null) {
    cachedAutoAttachSettings = parsed
  }
  return cachedAutoAttachSettings
}

export function shouldCheckAutoAttachForUrl(url?: string): boolean {
  if (!url || isRestrictedUrl(url)) return false
  if (cachedAutoAttachSettings === null) return Boolean(autoAttachMaskForUrl(url))
  return matchesAutoAttachMask(url, cachedAutoAttachSettings.masks)
}

export function updateAutoAttachSettings(update: (settings: AutoAttachSettings) => AutoAttachSettings): Promise<void> {
  const write = autoAttachSettingsQueue.then(async () => {
    const current = await loadAutoAttachSettings()
    const next = update(current)
    if (next !== current) {
      try {
        await chrome.storage.local.set({ [AUTO_ATTACH_STORAGE_KEY]: next })
        cachedAutoAttachSettings = next
      } catch (error) {
        cachedAutoAttachSettings = null
        throw error
      }
    }
  })
  autoAttachSettingsQueue = write.catch(() => {})
  return write
}

export function saveAutoAttachPauses(): void {
  void autoAttachPausesReady
    .then(() => chrome.storage.session.set({ [AUTO_ATTACH_PAUSED_TABS_KEY]: [...pausedAutoAttachTabs] }))
    .catch(() => {})
}

export function clearAutomaticTab(tabId: number): void {
  pendingAutoAttachMasks.delete(tabId)
  automaticTabs.get(tabId)?.abort.abort(new Error('Automatic tab connection ended'))
  automaticTabs.delete(tabId)
}

export function rememberManuallyAttachedTab(tabId: number, url: string): void {
  const mask = pendingAutoAttachMasks.get(tabId)
  pendingAutoAttachMasks.delete(tabId)
  if (!mask || mask !== autoAttachMaskForUrl(url)) return
  void updateAutoAttachSettings((settings) => {
    if (!settings.remember || settings.masks.includes(mask)) return settings
    return { ...settings, masks: [...settings.masks, mask] }
  }).catch(() => logger.debug('Could not remember automatic tab connection'))
}

export async function connectManualTab(tabId: number, tab: chrome.tabs.Tab): Promise<void> {
  await autoAttachPausesReady
  if (pausedAutoAttachTabs.delete(tabId)) saveAutoAttachPauses()
  const mask = tab.incognito ? null : autoAttachMaskForUrl(tab.url)
  if (mask) pendingAutoAttachMasks.set(tabId, mask)
  await deps.connectTab(tabId)
}

export async function syncAutomaticTab(tabId: number, settings: AutoAttachSettings): Promise<void> {
  if (deps.isRemoteActive()) return
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!tab || tab.incognito || deps.isRemoteActive()) return

  const matches = !isRestrictedUrl(tab.url) && matchesAutoAttachMask(tab.url, settings.masks)
  if (automaticTabs.has(tabId)) {
    if (!matches) {
      await deps.disconnectTab(tabId)
      // The tab can return to a matching URL while Chrome is still removing its old
      // group. That navigation skips managed groups. Recheck the live tab and rules
      // once group cleanup finishes, unless another connection already claimed it.
      void deps.getTabGroupQueue().then(async () => {
        if (!automaticTabs.has(tabId) && !store.getState().tabs.has(tabId)) {
          await syncAutomaticTab(tabId, await loadAutoAttachSettings())
        }
      }).catch(() => logger.debug('Could not recheck automatic tab after group cleanup'))
    } else {
      const existing = store.getState().tabs.get(tabId)
      const nextSkipGroup = !settings.group
      if (existing && !existing.groupTitle && Boolean(existing.skipGroup) !== nextSkipGroup) {
        store.setState((state) => {
          const newTabs = new Map(state.tabs)
          const current = newTabs.get(tabId)
          if (!current) return state
          newTabs.set(tabId, { ...current, skipGroup: nextSkipGroup })
          return { tabs: newTabs }
        })
      }
    }
    return
  }
  if (!matches || tab.status !== 'complete' || pausedAutoAttachTabs.has(tabId) || store.getState().tabs.has(tabId)) return

  // Tabs opened in an agent's group inherit its session instead of becoming shared.
  if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
    const group = await chrome.tabGroups.get(tab.groupId).catch(() => undefined)
    if (group?.title && (await deps.getManagedTabGroupTitles()).has(group.title)) return
    if (deps.isRemoteActive() || pausedAutoAttachTabs.has(tabId) || store.getState().tabs.has(tabId)) return
  }
  const automatic = { abort: new AbortController(), masks: settings.masks }
  automaticTabs.set(tabId, automatic)
  await deps.connectTab(tabId, { signal: automatic.abort.signal, skipGroup: !settings.group })
  if (automaticTabs.get(tabId) === automatic) {
    const state = store.getState().tabs.get(tabId)?.state
    if (state === 'error') await deps.disconnectTab(tabId)
    else if (!state) clearAutomaticTab(tabId)
  }
}

export async function refreshAutomaticTabs(): Promise<void> {
  if (deps.isRemoteActive()) return
  await autoAttachPausesReady
  const settings = await loadAutoAttachSettings()
  if (settings.masks.length === 0 && automaticTabs.size === 0) return
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })
  for (const tab of tabs) {
    if (tab.id !== undefined) await syncAutomaticTab(tab.id, settings)
  }
}

export function pauseAutomaticTab(tabId: number): void {
  pausedAutoAttachTabs.add(tabId)
  saveAutoAttachPauses()
}
