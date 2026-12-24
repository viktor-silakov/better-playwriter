import { logger } from './runtime-state'
import type { OffscreenCopyTextResult, OffscreenPlaySoundResult, SoundName } from './offscreen-types'

// Offscreen document: clipboard writes and menu sounds (service workers have neither)
export let offscreenDocumentCreating: Promise<void> | null = null

export async function ensureOffscreenDocument(): Promise<void> {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL('src/offscreen.html')],
  })
  if (existingContexts.length > 0) {
    return
  }
  if (offscreenDocumentCreating) {
    return offscreenDocumentCreating
  }
  offscreenDocumentCreating = chrome.offscreen.createDocument({
    url: 'src/offscreen.html',
    reasons: [chrome.offscreen.Reason.CLIPBOARD, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification: 'Copy prompts to the clipboard and play menu action sounds',
  })
  try {
    await offscreenDocumentCreating
  } finally {
    offscreenDocumentCreating = null
  }
}

export async function copyTextInOffscreenDocument(text: string): Promise<void> {
  await writeClipboardInOffscreenDocument(text)
  playSound('success')
}

// Silent: the toolbar plays its own copy sound.
export async function writeClipboardInOffscreenDocument(text: string): Promise<void> {
  await ensureOffscreenDocument()
  const result: OffscreenCopyTextResult = await chrome.runtime.sendMessage({ action: 'copyText', text })
  if (!result.success) {
    throw new Error('Could not copy to clipboard', { cause: new Error(result.error) })
  }
}

// Fire and forget: a missing sound must never fail the action.
export function playSound(sound: SoundName): void {
  void ensureOffscreenDocument()
    .then(async () => {
      const result: OffscreenPlaySoundResult = await chrome.runtime.sendMessage({ action: 'playSound', sound })
      if (!result.success) {
        logger.debug('Could not play sound:', sound, result.error)
      }
    })
    .catch((error: Error) => {
      logger.debug('Could not play sound:', sound, error.message)
    })
}
