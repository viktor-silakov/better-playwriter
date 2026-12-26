import crypto from 'node:crypto'
import type { Hono, MiddlewareHandler } from 'hono'
import type { GetConnInfo } from 'hono/conninfo'
import pc from 'picocolors'
import type {
  DiagnosticOutcome,
  DiagnosticRecorder,
  ExecuteDiagnosticFields,
  ExtensionLabel,
} from '../local-diagnostics.js'
import { RECORDER_AUTH_CAPABILITY } from '../protocol.js'
import * as relayState from '../relay-state.js'
import { EXTENSION_IDS, VERSION } from '../utils.js'

export type RelayAppEnv = {
  Variables: {
    diagnosticOutcome?: DiagnosticOutcome
    diagnosticExtension?: ExtensionLabel
    diagnosticExecute?: ExecuteDiagnosticFields
  }
}

// Host header validation to prevent DNS rebinding attacks.
// DNS rebinding is worse than a simple cross-origin request: the attacker
// serves a page from http://evil.com:19988, then rebinds the DNS to
// 127.0.0.1. The browser now considers requests to our relay as same-origin,
// so Sec-Fetch-Site is "same-origin", CORS doesn't apply, and JSON POSTs
// don't need preflight. This bypasses all our other defenses.
// By rejecting any Host that isn't a known localhost value we kill DNS
// rebinding at the root. When a valid token is provided (remote access), we
// allow through regardless of Host since remote clients use real hostnames.
export const ALLOWED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
])

// Parse the Host header into just the hostname, handling IPv6 brackets and
// port suffixes. Returns null for missing or malformed values.
export function parseHostname(hostHeader: string | undefined): string | null {
  const value = hostHeader?.trim().toLowerCase()
  if (!value) {
    return null
  }
  // IPv6 in brackets: [::1] or [::1]:19988
  if (value.startsWith('[')) {
    const closingBracket = value.indexOf(']')
    if (closingBracket === -1) {
      return null
    }
    const host = value.slice(0, closingBracket + 1)
    const rest = value.slice(closingBracket + 1)
    if (rest && !/^:\d+$/.test(rest)) {
      return null
    }
    return host
  }
  // Bare ::1 without brackets (uncommon but possible)
  if (value === '::1') {
    return '::1'
  }
  // hostname or hostname:port
  const colonIndex = value.indexOf(':')
  if (colonIndex === -1) {
    return value
  }
  const host = value.slice(0, colonIndex)
  const portPart = value.slice(colonIndex + 1)
  if (!/^\d+$/.test(portPart)) {
    return null
  }
  return host || null
}

export function isLoopbackRemoteAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

export function isOurExtensionOrigin(origin: string | undefined): boolean {
  if (!origin?.startsWith('chrome-extension://')) {
    return false
  }
  return EXTENSION_IDS.includes(origin.slice('chrome-extension://'.length))
}

export function isTokenEqual(token: string | undefined, candidate: string | null): boolean {
  if (!token || candidate === null) {
    return false
  }
  const expected = Buffer.from(token)
  const actual = Buffer.from(candidate)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

export function hasValidToken(
  token: string | undefined,
  c: { req: { header: (name: string) => string | undefined; url: string } },
): boolean {
  const authHeader = c.req.header('authorization') || ''
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const queryToken = new URL(c.req.url, 'http://localhost').searchParams.get('token')
  return isTokenEqual(token, bearerToken) || isTokenEqual(token, queryToken)
}

export function createAuthMiddleware({
  token,
  extensionRecorderToken,
  store,
  getConnInfo,
  logger,
}: {
  token?: string
  extensionRecorderToken?: string
  store?: ReturnType<typeof relayState.createRelayStore>
  getConnInfo?: GetConnInfo
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
}) {
  const requireTokenWhenConfigured: MiddlewareHandler<RelayAppEnv> = async (c, next) => {
    if (!token || hasValidToken(token, c)) {
      return next()
    }
    logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
    return c.text('Unauthorized', 401)
  }

  const hostValidationMiddleware: MiddlewareHandler<RelayAppEnv> = async (c, next) => {
    const hostname = parseHostname(c.req.header('host'))
    if (hostname && ALLOWED_HOSTS.has(hostname)) {
      return next()
    }
    // Remote clients with a valid token are allowed regardless of Host
    if (hasValidToken(token, c)) {
      return next()
    }
    // Missing Host header from non-browser clients (curl without Host) is fine
    // in local mode since they're not browser-based DNS rebinding attacks
    if (!hostname && !token) {
      return next()
    }
    logger?.log(pc.red(`Rejecting request with unexpected Host header: ${c.req.header('host')} (DNS rebinding protection)`))
    return c.text('Forbidden - Invalid Host header', 403)
  }

  // ============================================================================
  // Security middleware for privileged HTTP routes (/cli/*, /recorder/*, /mcp-log)
  //
  // CORS alone does NOT prevent cross-origin POST attacks. Browsers skip the
  // preflight for "simple" requests (POST + Content-Type: text/plain), so a
  // malicious website can fire-and-forget a POST to localhost:19988/cli/execute
  // and the code executes before CORS even enters the picture.
  //
  // Three layers of defense:
  // 1. Sec-Fetch-Site: browsers set this forbidden header on every request.
  //    If present and not "same-origin"/"none", it's a cross-origin browser
  //    request → reject. Node.js clients don't send it → unaffected.
  // 2. Content-Type must be application/json on POST. This forces a CORS
  //    preflight as a fallback, which our CORS policy already blocks.
  // 3. When token mode is enabled (remote access), require the token on EVERY
  //    request, including loopback. Tunnel agents (traforo, ngrok, cloudflared)
  //    forward public traffic from 127.0.0.1, so a loopback bypass would be
  //    a full auth bypass. In-process callers attach the token themselves
  //    via PLAYWRITER_TOKEN env (set by the `serve` command at startup).
  // ============================================================================
  const privilegedRouteMiddleware: MiddlewareHandler<RelayAppEnv> = async (c, next) => {
    // Block cross-origin browser requests via Sec-Fetch-Site header.
    // Browsers always set this forbidden header; it cannot be spoofed.
    // Non-browser clients (Node.js, curl, MCP) don't send it.
    // Exception: recorder start and stop from our extension. The toolbar
    // service worker fetch is chrome-extension:// → 127.0.0.1, so Sec-Fetch-Site is
    // cross-site. Browsers always send Origin on POST, so websites cannot pass this.
    const secFetchSite = c.req.header('sec-fetch-site')
    const isRecorderToggle = /^\/recorder\/(?:tab\/)?(?:start|stop)$/.test(c.req.path)
    const isCrossOrigin = Boolean(secFetchSite) && secFetchSite !== 'same-origin' && secFetchSite !== 'none'
    if (isCrossOrigin && !(isRecorderToggle && isOurExtensionOrigin(c.req.header('origin')))) {
      logger?.log(pc.red(`Rejecting ${c.req.path}: cross-origin browser request (Sec-Fetch-Site: ${secFetchSite})`))
      return c.text('Forbidden - Cross-origin requests not allowed', 403)
    }

    // Require application/json on POST to force CORS preflight as backup defense.
    // Compare the exact media type: `text/plain;x=application/json` is still a
    // "simple request" that skips preflight.
    if (c.req.method === 'POST') {
      const contentType = c.req.header('content-type') || ''
      if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
        logger?.log(pc.red(`Rejecting ${c.req.path}: Content-Type must be application/json, got: ${contentType}`))
        return c.text('Content-Type must be application/json', 415)
      }
    }

    // When token mode is enabled (remote/serve mode), require authentication
    // on EVERY request, including loopback. Earlier versions bypassed the
    // check for 127.0.0.1/::1 to spare in-process callers, but that's unsafe:
    // when the relay is fronted by a tunnel agent (traforo, ngrok, cloudflared,
    // etc.) running as a local process, every public request reaches the relay
    // from 127.0.0.1 and would skip auth. In-process callers must instead
    // attach the token themselves — they read PLAYWRITER_TOKEN from env, which
    // the `serve` command sets at startup.
    if (token && !hasValidToken(token, c)) {
      const isTabRecorderToggle = c.req.path === '/recorder/tab/start' || c.req.path === '/recorder/tab/stop'
      if (isTabRecorderToggle && isOurExtensionOrigin(c.req.header('origin'))) {
        if (extensionRecorderToken && hasValidToken(extensionRecorderToken, c)) {
          return next()
        }
        const hostAllowed = ALLOWED_HOSTS.has(parseHostname(c.req.header('host')) ?? '')
        let remoteAddress: string | undefined
        try {
          remoteAddress = getConnInfo?.(c)?.remote?.address
        } catch {
          remoteAddress = undefined
        }
        const isLoopback = isLoopbackRemoteAddress(remoteAddress)
        const hasForwardingHeaders = Boolean(
          c.req.header('x-forwarded-for') ||
            c.req.header('x-forwarded-host') ||
            c.req.header('forwarded') ||
            c.req.header('cf-connecting-ip'),
        )
        if (hostAllowed && isLoopback && !hasForwardingHeaders && store) {
          const body = (await c.req.raw.clone().json().catch(() => null)) as { installId?: unknown } | null
          const installId = typeof body?.installId === 'string' && body.installId ? body.installId : null
          const matchedExt = installId
            ? relayState
                .getLocalExtensions(store.getState())
                .find((entry) => entry.info.installId === installId && entry.ws)
            : undefined
          if (matchedExt && !matchedExt.capabilities.has(RECORDER_AUTH_CAPABILITY)) {
            return next()
          }
        }
      }
      logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
      return c.text('Unauthorized', 401)
    }

    return next()
  }

  return {
    requireTokenWhenConfigured,
    hostValidationMiddleware,
    privilegedRouteMiddleware,
  }
}

export function registerDiscoveryAndStatusRoutes(
  app: Hono<RelayAppEnv>,
  deps: {
    host: string
    port: number
    relayInstanceId: string
    getActiveExecutes: () => number
    store: ReturnType<typeof relayState.createRelayStore>
    getExtensionConnection: (
      extensionId?: string | null,
      options?: { allowFallback?: boolean },
    ) => relayState.ExtensionEntry | null
    assignedTabSession: (
      extension: relayState.ExtensionEntry,
      target: relayState.ConnectedTarget,
    ) => string | undefined
    requireTokenWhenConfigured: MiddlewareHandler<RelayAppEnv>
  },
): void {
  const {
    host,
    port,
    relayInstanceId,
    getActiveExecutes,
    store,
    getExtensionConnection,
    assignedTabSession,
    requireTokenWhenConfigured,
  } = deps

  const getCdpWsUrl = (c: { req: { header: (name: string) => string | undefined } }) => {
    const hostHeader = c.req.header('host') || `${host}:${port}`
    return `ws://${hostHeader}/cdp`
  }

  app.get('/', (c) => {
    return c.text('OK')
  })

  // pid, instanceId and activeExecutes were added later. Old clients only read version.
  app.get('/version', (c) => {
    return c.json({ version: VERSION, pid: process.pid, instanceId: relayInstanceId, activeExecutes: getActiveExecutes() })
  })

  // Public boolean-only probe so a secondary extension can wait for the local slot without auth.
  app.get('/extension/slot', (c) => {
    return c.json({ connected: relayState.getLocalExtensions(store.getState()).length > 0 })
  })

  app.use('/extension/status', requireTokenWhenConfigured)
  app.use('/extensions/status', requireTokenWhenConfigured)
  app.use('/json', requireTokenWhenConfigured)
  app.use('/json/*', requireTokenWhenConfigured)

  function browserDiscoveryTargets(): relayState.ConnectedTarget[] {
    const extension = getExtensionConnection(null, { allowFallback: true })
    if (!extension) return []
    return [...extension.connectedTargets.values()].filter((target) => !assignedTabSession(extension, target))
  }

  app.get('/extension/status', (c) => {
    const defaultExtension = getExtensionConnection(null, { allowFallback: true })
    const connected = relayState.getLocalExtensions(store.getState()).length > 0
    const activeTargets = defaultExtension?.connectedTargets.size || 0
    const info = defaultExtension?.info

    return c.json({
      connected,
      activeTargets,
      browser: info?.browser || null,
      profile: info ? { email: info.email || '', id: info.id || '' } : null,
      playwriterVersion: info?.version || null,
      inventoryReady: defaultExtension?.inventoryReady ?? false,
    })
  })

  app.get('/extensions/status', (c) => {
    const extensions = Array.from(store.getState().extensions.values()).map((ext) => {
      return {
        extensionId: ext.id,
        stableKey: ext.stableKey,
        browser: ext.info.browser || null,
        profile: ext.info ? { email: ext.info.email || '', id: ext.info.id || '', label: '' } : null,
        activeTargets: ext.connectedTargets.size,
        activeTabs: [...ext.connectedTargets.values()].filter((target) => target.targetInfo.type === 'page').length,
        playwriterVersion: ext.info?.version || null,
        inventoryReady: ext.inventoryReady,
      }
    })
    return c.json({ extensions })
  })

  // CDP Discovery Endpoints - Standard Chrome DevTools Protocol HTTP API
  // Allows tools like Playwright to discover the WebSocket URL via http://host:port
  // Spec: https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/devtools_http_handler.cc

  app
    .on(['GET', 'PUT'], '/json/version', (c) => {
      return c.json({
        Browser: `Better Playwriter/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/version/', (c) => {
      return c.json({
        Browser: `Better Playwriter/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/list', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json/list/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
    .on(['GET', 'PUT'], '/json/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      return c.json(
        browserDiscoveryTargets().map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
        })),
      )
    })
}

export function registerMcpLogRoute(
  app: Hono<RelayAppEnv>,
  deps: {
    diagnostics?: DiagnosticRecorder
    logger?: { log(...args: any[]): void; error(...args: any[]): void }
  },
): void {
  const { diagnostics, logger } = deps
  app.post('/mcp-log', async (c) => {
    try {
      const body = await c.req.json()
      const level = typeof body?.level === 'string' ? body.level : 'log'
      const args = Array.isArray(body?.args) ? body.args : []
      if (level === 'error' || level === 'warn') diagnostics?.('mcp.log', level === 'error' ? 'failed' : 'warning')
      const logFn = level === 'error' ? logger?.error : logger?.log
      const prefix = pc.red(`[MCP] [${level.toUpperCase()}]`)
      logFn?.(prefix, ...args)
      return c.json({ ok: true })
    } catch {
      return c.json({ ok: false }, 400)
    }
  })
}
