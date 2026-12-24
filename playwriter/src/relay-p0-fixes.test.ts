import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { DEV_EXTENSION_ID } from './brand.js'
import type { CdpLogEntry } from './cdp-log.js'
import { startPlayWriterCDPRelayServer, type RelayServer } from './cdp-relay.js'
import { RECORDER_AUTH_CAPABILITY } from './protocol.js'

const EXTENSION_ORIGIN = `chrome-extension://${DEV_EXTENSION_ID}`
const SILENT_LOGGER = { log: () => {}, error: () => {} }
const NOOP_CDP_LOGGER = { log: () => {}, flush: async () => {}, logFilePath: '' }

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  { timeoutMs = 3000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Exclude<T, null | undefined | false | 0 | ''>> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) {
        return value as Exclude<T, null | undefined | false | 0 | ''>
      }
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw lastError instanceof Error ? lastError : new Error('Timed out waiting for condition')
}

function connectSocket(
  url: string,
  headers?: Record<string, string>,
): { ws: WebSocket; messages: Array<Record<string, any>>; ready: Promise<void> } {
  const ws = new WebSocket(url, headers ? { headers } : undefined)
  const messages = parseMessages(ws)
  const ready = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return { ws, messages, ready }
}

async function openSocket(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  const { ws, ready } = connectSocket(url, headers)
  await ready
  return ws
}

async function closeSocket(ws: WebSocket | undefined): Promise<void> {
  if (!ws || ws.readyState === WebSocket.CLOSED) {
    return
  }
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve())
    ws.close()
  })
}

function parseMessages(ws: WebSocket): Array<Record<string, any>> {
  const messages: Array<Record<string, any>> = []
  ws.on('message', (raw) => {
    try {
      messages.push(JSON.parse(raw.toString()) as Record<string, any>)
    } catch {
      // Ignore malformed payloads in test helper.
    }
  })
  return messages
}

describe('Relay P0 & logging fixes', () => {
  const servers: RelayServer[] = []
  const sockets: WebSocket[] = []

  afterEach(async () => {
    await Promise.all(sockets.splice(0).map((ws) => closeSocket(ws)))
    await Promise.all(servers.splice(0).map((server) => server.close()))
  })

  it('isolates Storage.getCookies and Storage.setCookies by visible session targets', async () => {
    const port = await getFreePort()
    const server = await startPlayWriterCDPRelayServer({
      port,
      logger: SILENT_LOGGER,
      cdpLogger: NOOP_CDP_LOGGER,
    })
    servers.push(server)

    const extWs = await openSocket(
      `ws://127.0.0.1:${port}/extension?installId=install-a&browser=Chrome&v=0.0.200`,
      { Origin: EXTENSION_ORIGIN },
    )
    sockets.push(extWs)

    const forwardedCommands: Array<{ sessionId?: string; method: string; params?: unknown }> = []
    extWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; method?: string; params?: any }
      if (msg.id !== undefined && msg.method === 'forwardCDPCommand') {
        forwardedCommands.push({
          sessionId: msg.params?.sessionId,
          method: msg.params?.method,
          params: msg.params?.params,
        })
        if (msg.params?.method === 'Network.getAllCookies') {
          extWs.send(JSON.stringify({ id: msg.id, result: { cookies: [{ name: 'sid', value: 'v1' }] } }))
          return
        }
        extWs.send(JSON.stringify({ id: msg.id, result: {} }))
      }
    })

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extension/status`)
      const body = (await res.json()) as { connected?: boolean }
      return body.connected === true
    })

    const sessionARes = await fetch(`http://127.0.0.1:${port}/cli/session/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const sessionA = (await sessionARes.json()) as { id: string; ownershipKey: string }

    const sessionBRes = await fetch(`http://127.0.0.1:${port}/cli/session/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const sessionB = (await sessionBRes.json()) as { id: string; ownershipKey: string }

    // Attach a tab owned exclusively by Session B.
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          ownerKey: sessionB.ownershipKey,
          params: {
            sessionId: 'tab-b',
            targetInfo: { targetId: 'target-b', type: 'page', url: 'https://example.com/b', attached: true },
          },
        },
      }),
    )

    const pwWs = await openSocket(`ws://127.0.0.1:${port}/cdp/pw-a?session=${sessionA.id}`)
    sockets.push(pwWs)
    const pwMessages = parseMessages(pwWs)

    await waitFor(async () => {
      pwWs.send(JSON.stringify({ id: 1, method: 'Storage.getCookies', params: {} }))
      const reply = await waitFor(() => pwMessages.find((m) => m.id === 1))
      return reply
    })
    expect(pwMessages.find((m) => m.id === 1)?.error?.message).toContain('needs an open page')

    pwWs.send(JSON.stringify({ id: 2, method: 'Storage.setCookies', params: { cookies: [] } }))
    const setErrReply = await waitFor(() => pwMessages.find((m) => m.id === 2))
    expect(setErrReply.error?.message).toContain('needs an open page')
    expect(forwardedCommands.filter((c) => c.method === 'Network.getAllCookies' || c.method === 'Network.setCookies')).toHaveLength(0)

    // Attach a shared tab (no ownerKey) — Session A can route cookies through it.
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'tab-shared',
            targetInfo: { targetId: 'target-shared', type: 'page', url: 'https://example.com/shared', attached: true },
          },
        },
      }),
    )

    await waitFor(() => {
      pwWs.send(JSON.stringify({ id: 3, method: 'Storage.getCookies', params: {} }))
      return pwMessages.find((m) => m.id === 3)
    })
    expect(pwMessages.find((m) => m.id === 3)?.result).toEqual({ cookies: [{ name: 'sid', value: 'v1' }] })
    expect(forwardedCommands.at(-1)).toMatchObject({ sessionId: 'tab-shared', method: 'Network.getAllCookies' })

    pwWs.send(JSON.stringify({ id: 4, method: 'Storage.setCookies', params: { cookies: [{ name: 'a', value: 'b' }] } }))
    const setSharedReply = await waitFor(() => pwMessages.find((m) => m.id === 4))
    expect(setSharedReply.result).toEqual({})
    expect(forwardedCommands.at(-1)).toMatchObject({ sessionId: 'tab-shared', method: 'Network.setCookies' })

    // Detach shared tab and attach Session A's own tab.
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.detachedFromTarget',
          params: { sessionId: 'tab-shared', targetId: 'target-shared' },
        },
      }),
    )
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          ownerKey: sessionA.ownershipKey,
          params: {
            sessionId: 'tab-a',
            targetInfo: { targetId: 'target-a', type: 'page', url: 'https://example.com/a', attached: true },
          },
        },
      }),
    )

    await waitFor(() => {
      pwWs.send(JSON.stringify({ id: 5, method: 'Storage.getCookies', params: {} }))
      return pwMessages.find((m) => m.id === 5)
    })
    expect(pwMessages.find((m) => m.id === 5)?.result).toEqual({ cookies: [{ name: 'sid', value: 'v1' }] })
    expect(forwardedCommands.at(-1)).toMatchObject({ sessionId: 'tab-a', method: 'Network.getAllCookies' })
  })

  it('sends Runtime.disable only when the last holding Playwright client disconnects', async () => {
    const port = await getFreePort()
    const server = await startPlayWriterCDPRelayServer({
      port,
      logger: SILENT_LOGGER,
      cdpLogger: NOOP_CDP_LOGGER,
    })
    servers.push(server)

    const extWs = await openSocket(
      `ws://127.0.0.1:${port}/extension?installId=install-rt&browser=Chrome&v=0.0.200`,
      { Origin: EXTENSION_ORIGIN },
    )
    sockets.push(extWs)

    const runtimeCommands: Array<{ sessionId?: string; method: string }> = []
    extWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; method?: string; params?: any }
      if (msg.id !== undefined && msg.method === 'forwardCDPCommand') {
        const cdpMethod = msg.params?.method as string
        const cdpSessionId = msg.params?.sessionId as string | undefined
        if (cdpMethod.startsWith('Runtime.')) {
          runtimeCommands.push({ sessionId: cdpSessionId, method: cdpMethod })
        }
        if (cdpMethod === 'Runtime.enable' && cdpSessionId) {
          extWs.send(
            JSON.stringify({
              method: 'forwardCDPEvent',
              params: {
                sessionId: cdpSessionId,
                method: 'Runtime.executionContextCreated',
                params: {
                  context: {
                    id: 1,
                    origin: 'https://example.com',
                    name: '',
                    auxData: { isDefault: true, frameId: 'frame-1' },
                  },
                },
              },
            }),
          )
        }
        if (cdpMethod === 'Runtime.getIsolateId') {
          extWs.send(JSON.stringify({ id: msg.id, result: { id: 'isolate-1' } }))
          return
        }
        extWs.send(JSON.stringify({ id: msg.id, result: {} }))
      }
    })

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extension/status`)
      const body = (await res.json()) as { connected?: boolean }
      return body.connected === true
    })

    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'tab-rt',
            targetInfo: { targetId: 'target-rt', type: 'page', url: 'https://example.com', attached: true },
          },
        },
      }),
    )

    // Single client disconnects without calling Runtime.disable -> relay sends Runtime.disable.
    const pw1 = await openSocket(`ws://127.0.0.1:${port}/cdp/pw-rt-1`)
    sockets.push(pw1)
    const pw1Messages = parseMessages(pw1)
    pw1.send(JSON.stringify({ id: 1, sessionId: 'tab-rt', method: 'Runtime.enable', params: {} }))
    await waitFor(() => pw1Messages.find((m) => m.id === 1))
    expect(runtimeCommands.filter((c) => c.method === 'Runtime.disable')).toHaveLength(0)

    await closeSocket(pw1)
    await waitFor(() => runtimeCommands.filter((c) => c.method === 'Runtime.disable' && c.sessionId === 'tab-rt').length === 1)

    // Two clients hold Runtime.enable -> Runtime.disable sent only after BOTH disconnect.
    const pw2 = await openSocket(`ws://127.0.0.1:${port}/cdp/pw-rt-2`)
    const pw3 = await openSocket(`ws://127.0.0.1:${port}/cdp/pw-rt-3`)
    sockets.push(pw2, pw3)
    const pw2Messages = parseMessages(pw2)
    const pw3Messages = parseMessages(pw3)

    pw2.send(JSON.stringify({ id: 1, sessionId: 'tab-rt', method: 'Runtime.enable', params: {} }))
    await waitFor(() => pw2Messages.find((m) => m.id === 1))

    pw3.send(JSON.stringify({ id: 1, sessionId: 'tab-rt', method: 'Runtime.enable', params: {} }))
    await waitFor(() => pw3Messages.find((m) => m.id === 1))

    await closeSocket(pw2)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(runtimeCommands.filter((c) => c.method === 'Runtime.disable')).toHaveLength(1)

    await closeSocket(pw3)
    await waitFor(() => runtimeCommands.filter((c) => c.method === 'Runtime.disable' && c.sessionId === 'tab-rt').length === 2)
  })

  it('authenticates /recorder/tab/stop with recorderAuth for capable extensions and preserves loopback fallback only for legacy extensions', async () => {
    const port = await getFreePort()
    const server = await startPlayWriterCDPRelayServer({
      port,
      token: 'secret-token',
      logger: SILENT_LOGGER,
      cdpLogger: NOOP_CDP_LOGGER,
    })
    servers.push(server)

    // 1. Capable extension (capabilities=recorder-auth)
    const modernConn = connectSocket(
      `ws://127.0.0.1:${port}/extension?installId=install-modern&browser=Chrome&v=0.0.201&capabilities=${RECORDER_AUTH_CAPABILITY}`,
      { Origin: EXTENSION_ORIGIN },
    )
    const modernExtWs = modernConn.ws
    sockets.push(modernExtWs)
    await modernConn.ready
    const modernMessages = modernConn.messages

    const authMsg = await waitFor(() => modernMessages.find((m) => m.method === 'recorderAuth'))
    const recorderToken = authMsg.params?.token as string
    expect(typeof recorderToken).toBe('string')
    expect(recorderToken.length).toBeGreaterThan(10)

    const stopBody = JSON.stringify({ installId: 'install-modern', targetId: 't1', recordingId: 'r1' })

    const okWithRecorderToken = await fetch(`http://127.0.0.1:${port}/recorder/tab/stop`, {
      method: 'POST',
      headers: {
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${recorderToken}`,
      },
      body: stopBody,
    })
    expect(okWithRecorderToken.status).toBe(404)
    expect(await okWithRecorderToken.json()).toEqual({ error: 'This tab is no longer recording.' })

    const missingTokenModern = await fetch(`http://127.0.0.1:${port}/recorder/tab/stop`, {
      method: 'POST',
      headers: {
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: stopBody,
    })
    expect(missingTokenModern.status).toBe(401)

    // 2. Legacy extension without recorder-auth capability
    const legacyConn = connectSocket(
      `ws://127.0.0.1:${port}/extension?installId=install-legacy&browser=Chrome&v=0.0.190`,
      { Origin: EXTENSION_ORIGIN },
    )
    const legacyExtWs = legacyConn.ws
    sockets.push(legacyExtWs)
    await legacyConn.ready
    const legacyMessages = legacyConn.messages

    // Wait for extension to be connected in store and verify recorderAuth is never sent to legacy extensions.
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extensions/status`, {
        headers: { Authorization: 'Bearer secret-token' },
      })
      const body = (await res.json()) as { extensions?: Array<{ stableKey?: string }> }
      return body.extensions?.some((ext) => ext.stableKey === 'install:Chrome:install-legacy')
    })
    expect(legacyMessages.some((m) => m.method === 'recorderAuth')).toBe(false)

    const legacyStopBody = JSON.stringify({ installId: 'install-legacy', targetId: 't1', recordingId: 'r1' })

    const legacyLoopbackOk = await fetch(`http://127.0.0.1:${port}/recorder/tab/stop`, {
      method: 'POST',
      headers: {
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: legacyStopBody,
    })
    expect(legacyLoopbackOk.status).toBe(404)
    expect(await legacyLoopbackOk.json()).toEqual({ error: 'This tab is no longer recording.' })

    const legacyForwardedRejected = await fetch(`http://127.0.0.1:${port}/recorder/tab/stop`, {
      method: 'POST',
      headers: {
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.10',
      },
      body: legacyStopBody,
    })
    expect(legacyForwardedRejected.status).toBe(401)

    const unknownInstallRejected = await fetch(`http://127.0.0.1:${port}/recorder/tab/stop`, {
      method: 'POST',
      headers: {
        Origin: EXTENSION_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ installId: 'install-unknown', targetId: 't1', recordingId: 'r1' }),
    })
    expect(unknownInstallRejected.status).toBe(401)
  })

  it('skips to-playwright logging when zero Playwright clients are connected', async () => {
    const port = await getFreePort()
    const loggedEntries: CdpLogEntry[] = []
    const server = await startPlayWriterCDPRelayServer({
      port,
      logger: SILENT_LOGGER,
      cdpLogger: {
        log(entry) {
          loggedEntries.push(entry)
        },
        flush: async () => {},
        logFilePath: '',
      },
    })
    servers.push(server)

    const extWs = await openSocket(
      `ws://127.0.0.1:${port}/extension?installId=install-log&browser=Chrome&v=0.0.200`,
      { Origin: EXTENSION_ORIGIN },
    )
    sockets.push(extWs)

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extension/status`)
      const body = (await res.json()) as { connected?: boolean }
      return body.connected === true
    })

    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'tab-log',
            targetInfo: { targetId: 'target-log', type: 'page', url: 'https://example.com', attached: true },
          },
        },
      }),
    )
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          sessionId: 'tab-log',
          method: 'Page.frameNavigated',
          params: { frame: { id: 'frame-1', url: 'https://example.com' } },
        },
      }),
    )

    await waitFor(() => loggedEntries.filter((e) => e.direction === 'from-extension').length >= 2)
    expect(loggedEntries.filter((e) => e.direction === 'to-playwright')).toHaveLength(0)
  })

  it('removes transitive child targets and clears virtualization/runtime state on Target.targetCrashed', async () => {
    const port = await getFreePort()
    const server = await startPlayWriterCDPRelayServer({
      port,
      logger: SILENT_LOGGER,
      cdpLogger: NOOP_CDP_LOGGER,
    })
    servers.push(server)

    const extWs = await openSocket(
      `ws://127.0.0.1:${port}/extension?installId=install-crash&browser=Chrome&v=0.0.208`,
      { Origin: EXTENSION_ORIGIN },
    )
    sockets.push(extWs)

    const forwardedCommands: Array<{ sessionId?: string; method: string }> = []
    let nextContextId = 1
    extWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; method?: string; params?: any }
      if (msg.id !== undefined && msg.method === 'forwardCDPCommand') {
        const cdpMethod = msg.params?.method as string
        const cdpSessionId = msg.params?.sessionId as string | undefined
        forwardedCommands.push({ sessionId: cdpSessionId, method: cdpMethod })
        if (cdpMethod === 'Runtime.enable' && cdpSessionId) {
          extWs.send(
            JSON.stringify({
              method: 'forwardCDPEvent',
              params: {
                sessionId: cdpSessionId,
                method: 'Runtime.executionContextCreated',
                params: {
                  context: {
                    id: nextContextId++,
                    origin: 'https://example.com',
                    name: '',
                    auxData: { isDefault: true, frameId: 'frame-crash' },
                  },
                },
              },
            }),
          )
        }
        if (cdpMethod === 'Runtime.getIsolateId') {
          extWs.send(JSON.stringify({ id: msg.id, result: { id: 'isolate-crash' } }))
          return
        }
        extWs.send(JSON.stringify({ id: msg.id, result: {} }))
      }
    })

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extension/status`)
      const body = (await res.json()) as { connected?: boolean }
      return body.connected === true
    })

    // Attach page target and its child OOPIF target.
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'tab-crash',
            targetInfo: { targetId: 'target-crash', type: 'page', url: 'https://example.com', attached: true },
          },
        },
      }),
    )
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          sessionId: 'tab-crash',
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'oopif-crash',
            targetInfo: { targetId: 'target-oopif', type: 'iframe', url: 'https://example.com/frame', attached: true },
          },
        },
      }),
    )

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extensions/status`)
      const body = (await res.json()) as { extensions?: Array<{ activeTargets: number; activeTabs: number }> }
      return body.extensions?.[0]?.activeTargets === 2 && body.extensions?.[0]?.activeTabs === 1
    })

    const pwWs = await openSocket(`ws://127.0.0.1:${port}/cdp/pw-crash`)
    sockets.push(pwWs)
    const pwMessages = parseMessages(pwWs)

    pwWs.send(JSON.stringify({ id: 1, sessionId: 'tab-crash', method: 'Runtime.enable', params: {} }))
    pwWs.send(JSON.stringify({ id: 2, sessionId: 'tab-crash', method: 'Page.startScreencast', params: { format: 'png' } }))
    pwWs.send(
      JSON.stringify({ id: 3, sessionId: 'tab-crash', method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } }),
    )
    await waitFor(() => pwMessages.find((m) => m.id === 1) && pwMessages.find((m) => m.id === 2) && pwMessages.find((m) => m.id === 3))
    expect(forwardedCommands.filter((c) => c.method === 'Runtime.enable' && c.sessionId === 'tab-crash')).toHaveLength(1)

    // Crash the page target.
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.targetCrashed',
          params: { targetId: 'target-crash', status: 'crashed', errorCode: 11 },
        },
      }),
    )

    await waitFor(() => pwMessages.find((m) => m.method === 'Target.targetCrashed'))

    // Both page target and child OOPIF target must be removed from /extensions/status.
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extensions/status`)
      const body = (await res.json()) as { extensions?: Array<{ activeTargets: number; activeTabs: number }> }
      return body.extensions?.[0]?.activeTargets === 0 && body.extensions?.[0]?.activeTabs === 0
    })

    // Re-attach with the same sessionId and verify Runtime.enable is forwarded (not replayed from stale cache).
    extWs.send(
      JSON.stringify({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'tab-crash',
            targetInfo: { targetId: 'target-crash', type: 'page', url: 'https://example.com', attached: true },
          },
        },
      }),
    )

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/extensions/status`)
      const body = (await res.json()) as { extensions?: Array<{ activeTargets: number; activeTabs: number }> }
      return body.extensions?.[0]?.activeTargets === 1 && body.extensions?.[0]?.activeTabs === 1
    })

    const pw2Ws = await openSocket(`ws://127.0.0.1:${port}/cdp/pw-crash-2`)
    sockets.push(pw2Ws)
    const pw2Messages = parseMessages(pw2Ws)

    pw2Ws.send(JSON.stringify({ id: 10, sessionId: 'tab-crash', method: 'Runtime.enable', params: {} }))
    await waitFor(() => pw2Messages.find((m) => m.id === 10))
    expect(forwardedCommands.filter((c) => c.method === 'Runtime.enable' && c.sessionId === 'tab-crash')).toHaveLength(2)
  })
})
