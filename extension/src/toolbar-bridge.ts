declare const __BETTER_PLAYWRITER_REMOTE_URL__: string | null

import dedent from 'string-dedent'
import { initPlaywriterToolbar } from './toolbar/toolbar'
import { copyTextInOffscreenDocument } from './offscreen-client'
import { RELAY_HOST, RELAY_PORT, getExtensionIdentity, logger, store } from './runtime-state'

export type ToolbarBridgeDeps = {
  isRemoteActive: () => boolean
  toastTab: (tabId: number, message: string) => Promise<void>
}

let deps: ToolbarBridgeDeps = {
  isRemoteActive: () => false,
  toastTab: async () => {},
}

export function configureToolbarBridge(nextDeps: ToolbarBridgeDeps): void {
  deps = nextDeps
}

// The toolbar controls only the recording it started in this tab.
export const skillRecordings = new Map<string, string>()
export const skillRecordingStarts = new Set<string>()
let recorderAuthToken: string | null = null

export function setRecorderAuthToken(token: string | null): void {
  recorderAuthToken = token
}

// Inject the in-page toolbar into the ISOLATED world (best-effort: silently
// fails on restricted pages like chrome:// or about:blank)
export function injectToolbar(tabId: number): void {
  chrome.scripting
    .executeScript({
      target: { tabId, allFrames: false },
      world: 'ISOLATED',
      func: initPlaywriterToolbar,
      args: [__BETTER_PLAYWRITER_REMOTE_URL__],
    })
    .then(() => {
      syncToolbarState(tabId)
    })
    .catch((err: Error) => {
      logger.debug('Could not inject toolbar (restricted page):', err.message)
    })
}

// Sync service-worker state into the isolated toolbar after injection.
export function syncToolbarState(tabId: number): void {
  const targetId = store.getState().tabs.get(tabId)?.targetId
  chrome.scripting
    .executeScript({
      target: { tabId, allFrames: false },
      world: 'ISOLATED',
      func: (recording: boolean, remoteActive: boolean) => {
        window.__playwriterToolbarSetRecording?.(recording)
        window.__playwriterToolbarSetRemote?.(remoteActive)
      },
      args: [targetId ? skillRecordings.has(targetId) : false, deps.isRemoteActive()],
    })
    .catch(() => {})
}

function getConnectedTabIds(): number[] {
  return Array.from(store.getState().tabs.entries())
    .filter(([_, tab]) => {
      return tab.state === 'connected'
    })
    .map(([tabId]) => {
      return tabId
    })
}

export function updateTabRecorderToolbar(targetId: string): void {
  for (const [tabId, tab] of store.getState().tabs) {
    if (tab.targetId === targetId) {
      syncToolbarState(tabId)
      break
    }
  }
}

// Every connected tab shows Remote ON while sharing, so Stop works from any tab.
export function setRemoteStateInAllTabs(active: boolean): void {
  for (const tabId of getConnectedTabIds()) {
    chrome.scripting
      .executeScript({
        target: { tabId, allFrames: false },
        world: 'ISOLATED',
        func: (on: boolean) => {
          window.__playwriterToolbarSetRemote?.(on)
        },
        args: [active],
      })
      .catch(() => {})
  }
}

export function playToolbarSound(tabId: number, name: string): void {
  chrome.scripting
    .executeScript({
      target: { tabId, allFrames: false },
      world: 'ISOLATED',
      func: (soundName: string) => {
        window.__playwriterToolbarPlaySound?.(soundName)
      },
      args: [name],
    })
    .catch(() => {})
}

// Started from the toolbar, which only shows on attached tabs. The toolbar plays its own sound.
export async function startSkillRecording(tabId: number): Promise<void> {
  const targetId = store.getState().tabs.get(tabId)?.targetId
  if (!targetId) {
    syncToolbarState(tabId)
    await deps.toastTab(tabId, 'Reconnect this tab first')
    return
  }
  if (skillRecordingStarts.has(targetId) || skillRecordings.has(targetId)) {
    return
  }
  skillRecordingStarts.add(targetId)
  try {
    const { installId } = await getExtensionIdentity()
    const response = await fetch(`http://${RELAY_HOST}:${RELAY_PORT}/recorder/tab/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(recorderAuthToken ? { Authorization: `Bearer ${recorderAuthToken}` } : {}),
      },
      body: JSON.stringify({ installId, targetId }),
    })
    const result = (await response.json().catch(() => {
      return {}
    })) as { error?: string; recordingId?: string }
    if (!response.ok || !result.recordingId) {
      logger.error('Action recorder start failed:', result.error || response.status)
      const oldRelay = !result.error && (response.status === 404 || response.status === 403)
      // The toolbar shows "Starting…" until it hears a state. A failed start sends none, so reset it here.
      syncToolbarState(tabId)
      await deps.toastTab(tabId, result.error || (oldRelay ? 'Update Better Playwriter CLI' : 'Failed to start recording'))
    }
  } catch (error) {
    logger.error('Action recorder start failed:', error)
    syncToolbarState(tabId)
    await deps.toastTab(tabId, 'Failed to start recording')
  } finally {
    skillRecordingStarts.delete(targetId)
  }
}

export async function stopSkillRecording(tabId: number): Promise<void> {
  const targetId = store.getState().tabs.get(tabId)?.targetId
  const recordingId = targetId ? skillRecordings.get(targetId) : undefined
  if (!targetId || !recordingId) {
    syncToolbarState(tabId)
    return
  }
  try {
    const { installId } = await getExtensionIdentity()
    const response = await fetch(`http://${RELAY_HOST}:${RELAY_PORT}/recorder/tab/stop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(recorderAuthToken ? { Authorization: `Bearer ${recorderAuthToken}` } : {}),
      },
      body: JSON.stringify({ installId, targetId, recordingId }),
    })
    const result = (await response.json()) as { recordingId?: string; error?: string }
    if (!response.ok || result.recordingId !== recordingId) {
      if (response.status === 404 && skillRecordings.get(targetId) === recordingId) {
        skillRecordings.delete(targetId)
        syncToolbarState(tabId)
      }
      logger.error('Action recorder stop failed:', result.error || 'unknown')
      await deps.toastTab(tabId, result.error || 'Failed to stop recording')
      return
    }
    const prompt = dedent`
      I just recorded a browser workflow (recording ${result.recordingId}).
      Analyze it and create a reusable skill from it.

      First read how Better Playwriter works (do not skip):
      better-playwriter skill

      Then run:
      better-playwriter recorder events -r ${result.recordingId}
    `
    try {
      await copyTextInOffscreenDocument(prompt)
      await deps.toastTab(tabId, 'Copied prompt')
    } catch (error) {
      logger.error('Could not copy recorder prompt:', error)
      await deps.toastTab(tabId, `Copy failed. Run: better-playwriter recorder events -r ${result.recordingId}`)
    }
  } catch (error) {
    logger.error('Action recorder stop failed:', error)
    await deps.toastTab(tabId, 'Failed to stop recording')
  }
}

// Toolbar messages come from the isolated world of the top frame of an attached tab.
// Page scripts cannot call chrome.runtime, so they cannot send these.
export function getToolbarSenderTabId(sender: chrome.runtime.MessageSender): number | null {
  const tabId = sender.tab?.id
  if (!tabId || sender.frameId !== 0 || store.getState().tabs.get(tabId)?.state !== 'connected') {
    return null
  }
  return tabId
}
