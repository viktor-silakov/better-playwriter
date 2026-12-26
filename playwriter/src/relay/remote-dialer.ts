import crypto from 'node:crypto'
import dns from 'node:dns'
import type { ClientRequestArgs } from 'node:http'
import pc from 'picocolors'
import { WebSocket as NodeWebSocket } from 'ws'
import type { DiagnosticRecorder, ExtensionLabel } from '../local-diagnostics.js'
import * as relayState from '../relay-state.js'
import {
  getRemoteDialRetryMs,
  isBlockedRemoteIpAddress,
  matchesRemoteBaseOrigin,
  parseRemoteControlUrl,
  REMOTE_DIAL_GIVE_UP_MS,
} from '../remote-control.js'
import { readEnv } from '../runtime-config.js'

export function createRemoteDialLookup({
  wsUrl,
  allowedBaseUrl,
  dnsLookup = dns.lookup,
}: {
  wsUrl: string
  allowedBaseUrl?: string | null
  dnsLookup?: typeof dns.lookup
}): NonNullable<ClientRequestArgs['lookup']> {
  let allowPrivate = false
  try {
    allowPrivate = matchesRemoteBaseOrigin(new URL(wsUrl), allowedBaseUrl)
  } catch {
    allowPrivate = false
  }
  return ((
    hostname: string,
    optionsOrCallback: dns.LookupOptions | ((...args: any[]) => void),
    maybeCallback?: (...args: any[]) => void,
  ) => {
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
    if (allowPrivate) {
      dnsLookup(hostname, options, callback as any)
      return
    }
    dnsLookup(
      hostname,
      options,
      (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => {
        if (err) {
          callback(err)
          return
        }
        if (Array.isArray(address)) {
          const blocked = address.find((entry) => isBlockedRemoteIpAddress(entry.address))
          if (blocked) {
            callback(
              Object.assign(new Error(`Refusing remote dial to private or reserved IP address: ${blocked.address}`), {
                code: 'ERR_REMOTE_DIAL_BLOCKED_IP',
              }),
            )
            return
          }
          callback(null, address)
          return
        }
        if (isBlockedRemoteIpAddress(address)) {
          callback(
            Object.assign(new Error(`Refusing remote dial to private or reserved IP address: ${address}`), {
              code: 'ERR_REMOTE_DIAL_BLOCKED_IP',
            }),
          )
          return
        }
        callback(null, address, family)
      },
    )
  }) as NonNullable<ClientRequestArgs['lookup']>
}

// ============================================================================
// Remote control dials — outbound extension connections through traforo.
//
// The user's extension exposes its /extension protocol behind a unique tunnel
// URL (icon menu Share browser…). The relay dials that URL and registers
// the socket as a normal extension connection. Sessions reference it via
// Hashed `remote:` stable keys let sessions survive tunnel reconnects (extension
// service worker restarts, network blips). See remote-control.ts.
// ============================================================================

export type RemoteDial = {
  urlKey: string
  wsUrl: string
  stableKey: string
  ws: NodeWebSocket | null
  closed: boolean
  retryTimer: ReturnType<typeof setTimeout> | null
  sessionIds: Set<string>
  /** Consecutive dials that closed before any message. Drives the backoff. */
  failedAttempts: number
  /** When the current streak of failed dials started. */
  offlineSince: number | null
}

export type RemoteDialerExtensionSocketHandlers = {
  onOpen(ws: relayState.ExtensionSocket): void
  onMessage(data: string | ArrayBuffer | Buffer, ws: relayState.ExtensionSocket): Promise<void> | void
  onClose(event: { code?: number; reason?: string }): void
}

export type RemoteDialerDeps = {
  store: ReturnType<typeof relayState.createRelayStore>
  createExtensionSocketHandlers: (options: {
    connectionId: string
    initialInfo: relayState.ExtensionInfo
    initialCapabilities?: string[]
    stableKeyOverride?: string
  }) => RemoteDialerExtensionSocketHandlers
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
  diagnostics?: DiagnosticRecorder
  labels: Map<string, ExtensionLabel>
}

export function createRemoteDialer({
  store,
  createExtensionSocketHandlers,
  logger,
  diagnostics,
  labels,
}: RemoteDialerDeps) {
  const remoteDials = new Map<string, RemoteDial>()
  const sessionRemoteUrlKeys = new Map<string, string>()

  // A dial with no socket and no retry timer gave up. Every failed dial wakes
  // the tunnel's Durable Object, so offline ids back off and then stop.
  function startRemoteDial(dial: RemoteDial): void {
    if (dial.closed) {
      return
    }
    const connectionId = `remote_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const handlers = createExtensionSocketHandlers({
      connectionId,
      initialInfo: { browser: 'Remote browser' },
      stableKeyOverride: dial.stableKey,
    })
    logger?.log(pc.blue('Dialing remote extension'))
    const lookup = createRemoteDialLookup({
      wsUrl: dial.wsUrl,
      allowedBaseUrl: readEnv('REMOTE_URL') ?? null,
    })
    const socket = new NodeWebSocket(dial.wsUrl, { lookup })
    dial.ws = socket
    const adapter: relayState.ExtensionSocket = {
      send(payload) {
        socket.send(payload)
      },
      close(code, reason) {
        socket.close(code ?? 1000, reason)
      },
      ping() {
        if (socket.readyState === NodeWebSocket.OPEN) {
          socket.ping()
        }
      },
    }
    let opened = false
    // `open` fires even for 4008 (HTTP 101, then close), so only a message proves the tunnel works.
    let receivedMessage = false

    socket.on('open', () => {
      opened = true
      handlers.onOpen(adapter)
    })
    socket.on('message', (raw, isBinary) => {
      if (!receivedMessage) {
        receivedMessage = true
        dial.failedAttempts = 0
        dial.offlineSince = null
      }
      const payload = isBinary ? (raw as Buffer) : raw.toString()
      void handlers.onMessage(payload, adapter)
    })
    socket.on('error', () => {
      diagnostics?.('extension.open', 'failed', undefined, labels.get(connectionId))
      logger?.error('Remote extension dial error')
    })
    socket.on('close', (code, reason) => {
      dial.ws = null
      if (opened) {
        handlers.onClose({ code, reason: reason.toString() })
      }
      if (dial.closed) {
        return
      }
      if (!receivedMessage) {
        dial.failedAttempts++
        dial.offlineSince ??= Date.now()
      }
      if (dial.offlineSince !== null && Date.now() - dial.offlineSince >= REMOTE_DIAL_GIVE_UP_MS) {
        logger?.log(pc.yellow(`Remote extension unreachable since ${new Date(dial.offlineSince).toISOString()}, stopped dialing until a session uses it`))
        return
      }
      const retryMs = getRemoteDialRetryMs({ closeCode: code, failedAttempts: dial.failedAttempts })
      logger?.log(pc.yellow(`Remote extension dial closed (code=${code}), retrying in ${retryMs}ms`))
      dial.retryTimer = setTimeout(() => {
        dial.retryTimer = null
        startRemoteDial(dial)
      }, retryMs)
    })
  }

  async function connectRemoteExtension({ url, sessionId }: { url: string; sessionId: string }): Promise<relayState.ExtensionEntry> {
    const { wsUrl } = parseRemoteControlUrl(url, { baseUrl: readEnv('REMOTE_URL') ?? null })
    // Key by the dialed wsUrl: it is unique per tunnel id in every accepted input
    // form, so two shared browsers on one host never collapse into one dial.
    const urlKey = wsUrl
    const stableKey = `remote:${crypto.createHash('sha256').update(urlKey).digest('hex')}`

    let dial = remoteDials.get(urlKey)
    if (dial) {
      wakeRemoteDial(dial)
    } else {
      dial = {
        urlKey,
        wsUrl,
        stableKey,
        ws: null,
        closed: false,
        retryTimer: null,
        sessionIds: new Set(),
        failedAttempts: 0,
        offlineSince: null,
      }
      remoteDials.set(urlKey, dial)
      startRemoteDial(dial)
    }
    // Own the dial while waiting, so an overlapping failed request cannot close it.
    dial.sessionIds.add(sessionId)
    sessionRemoteUrlKeys.set(sessionId, urlKey)

    // Wait for the tunnel roundtrip: dial → traforo → extension hello + Target.attachedToTarget.
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const entry = relayState.findExtensionByStableKey(store.getState(), stableKey)
      if (entry?.ws && entry.connectedTargets.size > 0) {
        return entry
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    // A failed `session new` must not leave the dial redialing forever.
    releaseRemoteDialForSession(sessionId)
    const entry = relayState.findExtensionByStableKey(store.getState(), stableKey)
    if (entry?.ws) {
      // Connected but no tab announced yet — surface a clear error.
      throw new Error(
        'Connected to the remote browser but no tab was announced. The user may have revoked remote control. Ask them to click the Remote control button again and share a fresh id.',
      )
    }
    throw new Error(
      'Could not reach the remote browser. Check that the Remote control button is still active and that the id is correct. Sharing dies when the user clicks Stop sharing or closes the browser.',
    )
  }

  function releaseRemoteDialForSession(sessionId: string): void {
    const urlKey = sessionRemoteUrlKeys.get(sessionId)
    if (!urlKey) {
      return
    }
    sessionRemoteUrlKeys.delete(sessionId)
    const dial = remoteDials.get(urlKey)
    if (!dial) {
      return
    }
    dial.sessionIds.delete(sessionId)
    if (dial.sessionIds.size > 0) {
      return
    }
    logger?.log(pc.yellow('Closing remote extension dial because no sessions remain'))
    closeRemoteDial(dial, 'No sessions left')
  }

  /** Using a session dials now, with a fresh backoff, even if the dial gave up. */
  function wakeRemoteDialForSession(sessionId: string): void {
    const urlKey = sessionRemoteUrlKeys.get(sessionId)
    const dial = urlKey ? remoteDials.get(urlKey) : undefined
    if (dial) {
      wakeRemoteDial(dial)
    }
  }

  function wakeRemoteDial(dial: RemoteDial): void {
    if (dial.closed || dial.ws) {
      return
    }
    if (dial.retryTimer) {
      clearTimeout(dial.retryTimer)
      dial.retryTimer = null
    }
    dial.failedAttempts = 0
    dial.offlineSince = null
    startRemoteDial(dial)
  }

  function closeRemoteDial(dial: RemoteDial, reason: string): void {
    dial.closed = true
    if (dial.retryTimer) {
      clearTimeout(dial.retryTimer)
      dial.retryTimer = null
    }
    dial.ws?.close(1000, reason)
    if (remoteDials.get(dial.urlKey) === dial) {
      remoteDials.delete(dial.urlKey)
    }
  }

  function closeAllRemoteDials(): void {
    for (const dial of [...remoteDials.values()]) {
      closeRemoteDial(dial, 'Relay shutting down')
    }
    sessionRemoteUrlKeys.clear()
  }

  return {
    remoteDials,
    sessionRemoteUrlKeys,
    connectRemoteExtension,
    releaseRemoteDialForSession,
    wakeRemoteDialForSession,
    closeAllRemoteDials,
  }
}
