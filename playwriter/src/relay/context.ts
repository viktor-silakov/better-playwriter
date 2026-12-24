import type { CDPEventBase, CDPResponseBase } from '../cdp-types.js'
import type * as relayState from '../relay-state.js'
import type { DEFAULT_EXTENSION_TIMEOUTS } from './constants.js'

export type RelayLogger = {
  log(...args: any[]): void
  error(...args: any[]): void
}

export type RelayTimeouts = typeof DEFAULT_EXTENSION_TIMEOUTS

export type ScopedRecorderClient = {
  extensionKey: string
  targetId: string
  recordingId?: string
}

export type ExtensionSocketHandlers = {
  onOpen(ws: relayState.ExtensionSocket): void
  onMessage(data: string | ArrayBuffer | Buffer, ws: relayState.ExtensionSocket): Promise<void> | void
  onClose(event: { code?: number; reason?: string }): void
}

export type GetExtensionConnectionFn = (
  extensionId?: string | null,
  options?: { allowFallback?: boolean },
) => relayState.ExtensionEntry | null

export type CanClientSeeTargetFn = (options: {
  client: relayState.PlaywrightClient
  target: relayState.ConnectedTarget
}) => boolean

export type SendToPlaywrightFn = (options: {
  message: CDPResponseBase | CDPEventBase
  clientId?: string
  source?: 'extension' | 'server'
  extensionId?: string | null
  targetSessionId?: string
}) => void

export type SendToExtensionFn = (options: {
  extensionId?: string | null
  method: string
  params?: unknown
  timeout?: number
}) => Promise<unknown>

export type LogCdpMessageFn = (options: {
  direction: 'to-playwright' | 'from-playwright' | 'from-extension'
  clientId?: string
  method: string
  sessionId?: string
  params?: any
  id?: number
  source?: 'extension' | 'server'
}) => void
