/**
 * Remote control: share the browser through Playwriter's Cloudflare tunnel.
 *
 * The extension acts as the "upstream" client (the thing being exposed).
 * A client dials wss://playwriter.dev/tunnel/{tunnelId}/extension. That is a
 * Playwriter-owned Durable Object which forwards the connection to the extension.
 * The extension treats it as a normal relay connection speaking the exact same
 * extension WS protocol. The tunnel id lives in the URL path, so it is covered
 * by TLS and never leaks through DNS queries or TLS SNI the way a subdomain
 * would.
 *
 * Agents connect with the tunnel id, not a viewer URL:
 *
 *     better-playwriter session new --remote {tunnelId}
 *
 * The viewer page still exists (hash carries the id) but is not advertised: playback
 * is too slow. parseRemoteControlUrl accepts a bare id or a leftover viewer/tunnel URL.
 *
 * This module is shared between the extension (browser), the relay (node), and the
 * website viewer: keep it dependency-free and runtime-agnostic.
 */
import dedent from 'string-dedent'

export const REMOTE_TUNNEL_BASE_DOMAIN = 'playwriter.dev'
export const REMOTE_VIEWER_BASE_URL = 'https://playwriter.dev'
export const REMOTE_VIEWER_PATH = '/remote-control'
export const REMOTE_TUNNEL_MAX_BUFFERED_BYTES = 2 * 1024 * 1024

export function shouldDropRemoteTunnelFrame({
  bufferedAmount,
  isScreencastFrame,
}: {
  bufferedAmount: number
  isScreencastFrame: boolean
}): boolean {
  return isScreencastFrame && bufferedAmount >= REMOTE_TUNNEL_MAX_BUFFERED_BYTES
}

// ---------------------------------------------------------------------------
// Remote tunnel protocol (JSON over one WebSocket). This is the small Trafóro wire
// subset retained for extension compatibility; the worker lives in website/src.
// ---------------------------------------------------------------------------

export type TraforoHttpRequestMessage = {
  type: 'http_request'
  id: string
  method: string
  path: string
  headers: Record<string, string>
  body: string | null
}

export type TraforoWsOpenMessage = {
  type: 'ws_open'
  connId: string
  path: string
  headers: Record<string, string>
}

export type TraforoWsFrameMessage = {
  type: 'ws_frame'
  connId: string
  data: string
  binary: boolean
}

export type TraforoWsCloseMessage = {
  type: 'ws_close'
  connId: string
  code: number
  reason: string
}

/** Messages the tunnel DO sends to the upstream client (the extension). */
export type TraforoUpstreamMessage =
  | TraforoHttpRequestMessage
  | TraforoWsOpenMessage
  | TraforoWsFrameMessage
  | TraforoWsCloseMessage
  | { type: 'upstream_accepted' }

/** Messages the upstream client (the extension) sends back to the tunnel DO. */
export type TraforoDownstreamMessage =
  | { type: 'http_response'; id: string; status: number; headers: Record<string, string>; body: string | null }
  | { type: 'ws_opened'; connId: string }
  | { type: 'ws_frame'; connId: string; data: string; binary: boolean }
  | { type: 'ws_closed'; connId: string; code: number; reason: string }
  | { type: 'ws_error'; connId: string; error: string }
  /** Same string as the relay JSON ping, so one DO auto-response answers both. */
  | { method: 'ping' }

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/** 128 bits of entropy, 32 hex chars. Fits the tunnel host id charset. */
export function generateTunnelId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes)
    .map((b) => {
      return b.toString(16).padStart(2, '0')
    })
    .join('')
}

/** The link the user shares. Anyone holding it can drive the shared browser. */
export function buildRemoteControlUrl({
  tunnelId,
  baseUrl = REMOTE_VIEWER_BASE_URL,
}: {
  tunnelId: string
  baseUrl?: string
}): string {
  return `${baseUrl}${REMOTE_VIEWER_PATH}#${tunnelId}`
}

/** Origin Playwriter serves this tunnel from. */
export function buildTunnelOrigin({
  baseDomain = REMOTE_TUNNEL_BASE_DOMAIN,
}: {
  tunnelId?: string
  baseDomain?: string
}): string {
  return `https://${baseDomain}`
}

/** WebSocket URL the extension dials to register itself as the tunnel upstream. */
export function buildRemoteUpstreamWsUrl({
  tunnelId,
  baseDomain = REMOTE_TUNNEL_BASE_DOMAIN,
}: {
  tunnelId: string
  baseDomain?: string
}): string {
  return `wss://${baseDomain}/tunnel/${encodeURIComponent(tunnelId)}/upstream`
}

/** Tunnel id carried in the hash of a viewer link, or null for any other URL. */
export function extractViewerTunnelId(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.pathname.replace(/\/$/, '') !== REMOTE_VIEWER_PATH) {
    return null
  }
  const id = parsed.hash.slice(1)
  return /^[a-z0-9-]{1,63}$/.test(id) ? id : null
}

function normalizeOriginProtocol(protocol: string): string {
  if (protocol === 'ws:') return 'http:'
  if (protocol === 'wss:') return 'https:'
  return protocol
}

/**
 * Checks whether a parsed URL matches the operator-configured baseUrl origin,
 * treating http<->ws and https<->wss as equivalent schemes.
 */
export function matchesRemoteBaseOrigin(parsed: URL, baseUrl: string | null | undefined): boolean {
  if (!baseUrl) {
    return false
  }
  let base: URL
  try {
    base = new URL(baseUrl)
  } catch {
    return false
  }
  return (
    normalizeOriginProtocol(parsed.protocol) === normalizeOriginProtocol(base.protocol) &&
    parsed.host.toLowerCase() === base.host.toLowerCase()
  )
}

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const match = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!match) {
    return null
  }
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return null
  }
  return [a, b, c, d]
}

function isBlockedIpv4Octets(a: number, b: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 unspecified
    a === 10 || // 10.0.0.0/8 private
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 127 || // 127.0.0.0/8 loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 168) // 192.168.0.0/16 private
  )
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase()
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1)
  }
  const zoneIndex = addr.indexOf('%')
  if (zoneIndex !== -1) {
    addr = addr.slice(0, zoneIndex)
  }
  if (!addr.includes(':')) {
    return null
  }
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':')
    const ipv4 = parseIpv4Octets(addr.slice(lastColon + 1))
    if (!ipv4) {
      return null
    }
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16)
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const doubleColonParts = addr.split('::')
  if (doubleColonParts.length > 2) {
    return null
  }
  const parsePart = (part: string): number[] | null => {
    if (!part) {
      return []
    }
    const segments = part.split(':')
    const groups: number[] = []
    for (const seg of segments) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) {
        return null
      }
      groups.push(parseInt(seg, 16))
    }
    return groups
  }
  if (doubleColonParts.length === 2) {
    const left = parsePart(doubleColonParts[0])
    const right = parsePart(doubleColonParts[1])
    if (!left || !right || left.length + right.length >= 8) {
      return null
    }
    return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
  }
  const groups = parsePart(addr)
  return groups && groups.length === 8 ? groups : null
}

/**
 * Returns true for loopback, unspecified, link-local/metadata, private, and CGNAT
 * IPv4/IPv6 addresses (including IPv4-mapped IPv6 forms).
 */
export function isBlockedRemoteIpAddress(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase()
  const ipv4 = parseIpv4Octets(trimmed)
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4[0], ipv4[1])
  }
  const ipv6 = parseIpv6Groups(trimmed)
  if (!ipv6) {
    return false
  }
  const firstSixZero = ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0 && ipv6[5] === 0
  // :: (unspecified) and ::1 (loopback)
  if (firstSixZero && ipv6[6] === 0 && (ipv6[7] === 0 || ipv6[7] === 1)) {
    return true
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0 && ipv6[5] === 0xffff) {
    return isBlockedIpv4Octets(ipv6[6] >> 8, ipv6[6] & 0xff)
  }
  // fe80::/10 (link-local)
  if ((ipv6[0] & 0xffc0) === 0xfe80) {
    return true
  }
  // fc00::/7 (unique local / private)
  if ((ipv6[0] & 0xfe00) === 0xfc00) {
    return true
  }
  return false
}

export function isBlockedRemoteHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (!normalized) {
    return true
  }
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true
  }
  return isBlockedRemoteIpAddress(normalized)
}

/**
 * Normalize a tunnel id or leftover remote-control URL to the /extension
 * WebSocket URL a client must dial. The returned wsUrl is unique per tunnel id
 * in every accepted input form, so relays can key dials by it.
 *
 * Accepted inputs:
 *   {tunnelId}                                          current (what the prompt copies)
 *   wss://playwriter.dev/tunnel/{id}/extension          path-form tunnel URL
 *   leftover viewer or tunnel-host URLs from older prompts
 *
 * The tunnel host form keeps using the host verbatim, so older and self-hosted
 * tunnel domains still work; a bare id or viewer form derives a host from the id.
 */
export function parseRemoteControlUrl(
  url: string,
  { baseUrl = REMOTE_VIEWER_BASE_URL }: { baseUrl?: string | null } = {},
): { wsUrl: string; host: string } {
  const trimmed = url.trim()
  const isBareId = /^[a-z0-9-]{1,63}$/.test(trimmed)
  if (isBareId && !baseUrl) {
    throw new Error('Set BETTER_PLAYWRITER_REMOTE_URL or pass the full remote control URL.')
  }
  const resolved = isBareId && baseUrl ? buildRemoteControlUrl({ tunnelId: trimmed, baseUrl }) : trimmed
  let parsed: URL
  try {
    parsed = new URL(resolved)
  } catch {
    throw new Error(`Invalid remote control id: ${url}`)
  }
  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:'
  const isPlaintext = parsed.protocol === 'http:' || parsed.protocol === 'ws:'
  const matchesBaseUrl = matchesRemoteBaseOrigin(parsed, baseUrl)
  if (!isSecure && !(isPlaintext && matchesBaseUrl)) {
    throw new Error(`Invalid remote control URL protocol: ${parsed.protocol} (expected https:// or wss://)`)
  }
  if (!matchesBaseUrl && isBlockedRemoteHost(parsed.hostname)) {
    throw new Error(`Remote control host is not allowed: ${parsed.hostname}`)
  }

  if (parsed.pathname.replace(/\/$/, '') === REMOTE_VIEWER_PATH && !parsed.hash) {
    throw new Error(
      `Remote control id is missing. Pass the id from the copied prompt, for example:\n  better-playwriter session new --remote your-id`,
    )
  }

  const viewerTunnelId = extractViewerTunnelId(resolved)
  if (viewerTunnelId) {
    return resolvePathFormTunnel(viewerTunnelId, { host: parsed.host, isSecure })
  }

  // A pasted path-form tunnel URL round-trips instead of losing the id.
  const pathMatch = parsed.pathname.match(/^\/tunnel\/([a-z0-9-]{1,63})\/(?:upstream|extension)\/?$/)
  if (pathMatch) {
    return resolvePathFormTunnel(pathMatch[1], { host: parsed.host, isSecure })
  }

  const wsProtocol = isSecure ? 'wss:' : 'ws:'
  return {
    wsUrl: `${wsProtocol}//${parsed.host}/extension`,
    host: parsed.host,
  }
}

/** Path-form resolution: the id travels in the URL path, never in DNS or TLS SNI. */
function resolvePathFormTunnel(
  tunnelId: string,
  { host = REMOTE_TUNNEL_BASE_DOMAIN, isSecure = true }: { host?: string; isSecure?: boolean } = {},
): { wsUrl: string; host: string } {
  const wsProtocol = isSecure ? 'wss:' : 'ws:'
  return {
    wsUrl: `${wsProtocol}//${host}/tunnel/${tunnelId}/extension`,
    host,
  }
}

// ---------------------------------------------------------------------------
// Extension CDP transport codec
// ---------------------------------------------------------------------------
// The tunnel speaks the extension WS protocol, not raw CDP. Commands are wrapped
// in `forwardCDPCommand`, events arrive as `forwardCDPEvent`, and errors come back
// as a plain string instead of the raw-CDP `{ message }` object. The viewer page
// on playwriter.dev uses these helpers so it can drive the shared tab with the same
// screencast code it uses for raw-CDP cloud browsers.

export function encodeExtensionCdpCommand({
  id,
  method,
  params,
  sessionId,
}: {
  id: number
  method: string
  params?: Record<string, unknown>
  sessionId?: string
}): string {
  return JSON.stringify({
    id,
    method: 'forwardCDPCommand',
    params: { method, sessionId, params: params || {} },
  })
}

export type DecodedExtensionMessage =
  | { kind: 'response'; id: number; result?: unknown; error?: string }
  | { kind: 'event'; method: string; sessionId: string; params: unknown }
  | { kind: 'hello'; browser?: string; version?: string }
  | { kind: 'ping' }
  | { kind: 'ignored' }

export function decodeExtensionCdpMessage(raw: string): DecodedExtensionMessage {
  let msg: object
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return { kind: 'ignored' }
    }
    msg = parsed
  } catch {
    return { kind: 'ignored' }
  }
  const id = Reflect.get(msg, 'id')
  const method = Reflect.get(msg, 'method')
  const params = Reflect.get(msg, 'params')
  if (typeof id === 'number' && method === undefined) {
    const error = Reflect.get(msg, 'error')
    return {
      kind: 'response',
      id,
      result: Reflect.get(msg, 'result'),
      error: typeof error === 'string' ? error : undefined,
    }
  }
  if (method === 'forwardCDPEvent' && params && typeof params === 'object') {
    const eventMethod = Reflect.get(params, 'method')
    if (typeof eventMethod !== 'string') {
      return { kind: 'ignored' }
    }
    const sessionId = Reflect.get(params, 'sessionId')
    return {
      kind: 'event',
      method: eventMethod,
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      params: Reflect.get(params, 'params'),
    }
  }
  if (method === 'hello') {
    const browser = params && typeof params === 'object' ? Reflect.get(params, 'browser') : undefined
    const version = params && typeof params === 'object' ? Reflect.get(params, 'version') : undefined
    return {
      kind: 'hello',
      browser: typeof browser === 'string' ? browser : undefined,
      version: typeof version === 'string' ? version : undefined,
    }
  }
  if (method === 'ping') {
    return { kind: 'ping' }
  }
  return { kind: 'ignored' }
}

/**
 * Session id of an announced tab, taken from a `Target.attachedToTarget` event.
 * The extension announces the tab where sharing started first, right after `hello`.
 */
export function readAttachedTargetSession(
  message: DecodedExtensionMessage,
): { sessionId: string; url: string } | null {
  if (message.kind !== 'event' || message.method !== 'Target.attachedToTarget') {
    return null
  }
  const params = message.params as
    | { sessionId?: string; targetInfo?: { url?: string; type?: string } }
    | undefined
  if (!params?.sessionId) {
    return null
  }
  return { sessionId: params.sessionId, url: params.targetInfo?.url || '' }
}

// ---------------------------------------------------------------------------
// Remote control command guards
// ---------------------------------------------------------------------------
// Remote control gives the same browser access as a local relay: every attached
// tab, plus new tabs. It is not a sandbox; only block obvious profile-wide accidents.

const REMOTE_BLOCKED_CDP_COMMANDS = new Map<string, string>([
  ['Network.clearBrowserCookies', 'clears cookies for EVERY site in the user profile'],
  ['Network.clearBrowserCache', 'clears the browser cache for the whole user profile'],
  ['Network.getAllCookies', 'reads cookies for EVERY site in the user profile'],
  ['Storage.clearCookies', 'clears cookies for EVERY site in the user profile'],
  ['Storage.getCookies', 'reads cookies for EVERY site in the user profile'],
  ['Storage.setCookies', 'changes cookies for any site in the user profile'],
])

/**
 * Returns a helpful error string when a CDP command must be rejected on a
 * remote control connection, or null when the command is allowed.
 */
export function getRemoteCdpCommandRejection(method: string): string | null {
  const blockedReason = REMOTE_BLOCKED_CDP_COMMANDS.get(method)
  if (blockedReason) {
    return `${method} is not allowed over Remote control: it ${blockedReason}.`
  }
  return null
}

/**
 * Returns a helpful error string when an extension protocol message (non-CDP)
 * must be rejected on a remote control connection, or null when allowed.
 */
export function getRemoteExtensionMethodRejection(method: string): string | null {
  // Remote peers must never close tabs by ownership key: the handler scans every local tab
  if (method === 'closeTabsForKey') {
    return 'Closing session tabs is not available over Remote control.'
  }
  if (method === 'ghost-browser') {
    return 'Ghost Browser APIs are not available over Remote control.'
  }
  return null
}

/**
 * Tab group keys are relay session ids ("1", "2", ...). A remote relay counts
 * its own sessions, so its keys are namespaced to never match local sessions.
 */
export function namespaceRemoteTabGroupKey(key: string | undefined): string | undefined {
  return key ? `remote:${key}` : undefined
}

export function isRemoteTabGroupKey(key: string | undefined): boolean {
  return typeof key === 'string' && key.startsWith('remote:')
}

/**
 * Determines whether a tab is visible to Remote Control peers.
 * Local CLI/MCP session-owned tabs, locally assigned tabs, and extension pages
 * stay hidden from Remote Control tunnels.
 */
export function isTabVisibleToRemoteControl(options: {
  tabId: number
  groupKey?: string
  anchorTabId?: number
  remoteTabIds?: ReadonlySet<number>
  isExtensionPage: boolean
  isAssignedToLocalSession: boolean
}): boolean {
  if (options.isExtensionPage) {
    return false
  }
  if (options.isAssignedToLocalSession) {
    return false
  }
  if (options.tabId === options.anchorTabId || options.remoteTabIds?.has(options.tabId)) {
    return true
  }
  if (options.groupKey && !isRemoteTabGroupKey(options.groupKey)) {
    return false
  }
  return true
}

/** No upstream connected. Node `ws` still fires `open` (HTTP 101) first. */
export const TRAFORO_TUNNEL_OFFLINE_CLOSE_CODE = 4008

/** Matches extension/src/remote-tunnel.ts RECONNECT_DELAY_MS. */
const REMOTE_UPSTREAM_RECONNECT_MS = 3_000

const REMOTE_DIAL_MAX_RETRY_MS = 60_000

/** Stop background redials after the tunnel stayed unreachable this long. Using the session dials again. */
export const REMOTE_DIAL_GIVE_UP_MS = 10 * 60_000

/**
 * 4008 (offline): base 1s. Other drops: wait past the extension's 3s upstream
 * reconnect. Each dial that fails before any message doubles the delay, so an
 * id whose user stopped sharing is not redialed every few seconds forever.
 */
export function getRemoteDialRetryMs({ closeCode, failedAttempts }: { closeCode: number; failedAttempts: number }): number {
  const baseMs = closeCode === TRAFORO_TUNNEL_OFFLINE_CLOSE_CODE ? 1_000 : REMOTE_UPSTREAM_RECONNECT_MS + 1_000
  return Math.min(baseMs * 2 ** Math.max(0, failedAttempts - 1), REMOTE_DIAL_MAX_RETRY_MS)
}

export const REMOTE_EXTENSION_NOT_CONNECTED_ERROR = dedent`
  Could not reach the remote-control browser. The tunnel dropped. Ask the user to confirm Remote control is still on, then retry. If they clicked Stop sharing, they need to share a fresh id.
`

// ---------------------------------------------------------------------------
// Prompt copied to the clipboard when the user enables remote control
// ---------------------------------------------------------------------------

export function buildRemoteControlPrompt({ id }: { id: string }): string {
  return dedent`
    Connect to my Chrome browser:

    npx -y better-playwriter@latest session new --remote ${id}

    Then use the printed session id. Run better-playwriter skill for usage instructions. NEVER share this id.
  `
}

/** Handshake accepted from current and older extension versions. */
export type RemoteHelloMessage = {
  method: 'hello'
  id?: undefined
  params: {
    browser?: string
    email?: string
    id?: string
    installId?: string
    version?: string
    remote?: boolean
  }
}

export function buildRemoteHelloMessage({
  browser,
  version,
}: {
  browser?: string
  version?: string
}): RemoteHelloMessage {
  return {
    method: 'hello',
    params: {
      browser,
      version,
      remote: true,
    },
  }
}
