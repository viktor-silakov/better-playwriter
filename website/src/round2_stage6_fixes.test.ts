// Regression tests for Stage 6 (Round 2) P1 fixes running in real workerd + D1.

import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import * as schema from 'db/schema'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { buildCleanupStatements, cloudApp } from './cloud-api.ts'
import { getDb } from './db.ts'
import type { BrowserSession } from './lib/browser-use.ts'
import { chunkIds, PENDING_PREFIX, PENDING_STALE_MS, runBatchIfNotEmpty } from './lib/cloud-billing.ts'
import type { RemoteControlTunnel } from './remote-control-tunnel.ts'
import { enforceProxyBudgets } from './scheduled.ts'

const BU_API_PREFIX = 'https://api.browser-use.com/api/v4'
const TEST_PERIOD_START = 1_700_000_000_000
const TEST_PERIOD_END = 1_702_592_000_000

const originalFetch = globalThis.fetch

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeBrowserSession(overrides: Partial<BrowserSession> & { id: string }): BrowserSession {
  return {
    status: 'active',
    cdpUrl: `https://cdp.example.com/devtools/browser/${overrides.id}`,
    liveUrl: null,
    timeoutAt: '2026-12-26T06:00:00Z',
    startedAt: '2026-12-26T05:00:00Z',
    finishedAt: null,
    proxyUsedMb: '0.00',
    proxyCost: '0.00',
    browserCost: '0.00',
    recordingUrl: null,
    ...overrides,
  }
}

function requireWebSocket(response: Response): WebSocket {
  const socket = response.webSocket
  if (!socket) {
    throw new Error(`Expected WebSocket upgrade, got ${response.status}`)
  }
  socket.accept()
  return socket
}

function waitForMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('error', onError)
    }
    const onMessage = (event: MessageEvent) => {
      cleanup()
      if (typeof event.data !== 'string') {
        reject(new Error('Expected text frame'))
        return
      }
      resolve(event.data)
    }
    const onError = () => {
      cleanup()
      reject(new Error('WebSocket error before message'))
    }
    socket.addEventListener('message', onMessage)
    socket.addEventListener('error', onError)
  })
}

function waitForClose(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('error', onError)
    }
    const onClose = (event: CloseEvent) => {
      cleanup()
      resolve(event)
    }
    const onError = () => {
      cleanup()
      reject(new Error('WebSocket error before close'))
    }
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onError)
  })
}

async function seedFixture(overrides?: { proxySpendCents?: number; proxyBudgetCents?: number }) {
  const db = getDb()
  const now = Date.now()
  const suffix = crypto.randomUUID().slice(0, 8)
  const userId = `user_${suffix}`
  const sessionId = `sess_${suffix}`
  const token = `tok_${suffix}_${crypto.randomUUID()}`
  const orgId = `org_${suffix}`
  const memberId = `mem_${suffix}`
  const subscriptionId = `sub_${suffix}`

  await db.batch([
    db.insert(schema.user).values({
      id: userId,
      name: `User ${suffix}`,
      email: `user-${suffix}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    }),
    db.insert(schema.session).values({
      id: sessionId,
      userId,
      token,
      expiresAt: now + 60 * 60 * 1000,
      createdAt: now,
      updatedAt: now,
    }),
    db.insert(schema.org).values({
      id: orgId,
      name: `Org ${suffix}`,
      proxySpendCents: overrides?.proxySpendCents ?? 0,
      proxyBudgetCents: overrides?.proxyBudgetCents ?? 500,
      browserSpendCents: 0,
      browserBudgetCents: 500,
      spendPeriodStart: TEST_PERIOD_START,
      createdAt: now,
      updatedAt: now,
    }),
    db.insert(schema.orgMember).values({
      id: memberId,
      orgId,
      userId,
      role: 'admin',
      createdAt: now,
    }),
    db.insert(schema.subscription).values({
      subscriptionId,
      orgId,
      status: 'active',
      quantity: 200,
      planName: 'Test Plan',
      currentPeriodStart: TEST_PERIOD_START,
      currentPeriodEnd: TEST_PERIOD_END,
      cancelAtPeriodEnd: false,
      createdAt: now,
      updatedAt: now,
    }),
  ])

  return { userId, token, orgId, subscriptionId }
}

async function seedCloudSessions({
  orgId,
  count,
  idPrefix,
  buSessionIdPrefix,
  createdAt,
}: {
  orgId: string
  count: number
  idPrefix: string
  buSessionIdPrefix: string
  createdAt: number
}): Promise<string[]> {
  const db = getDb()
  const ids: string[] = []
  const inserts = []
  for (let i = 1; i <= count; i++) {
    const id = `${idPrefix}_${i}`
    ids.push(id)
    inserts.push(
      db.insert(schema.cloudSession).values({
        id,
        orgId,
        slotIndex: i,
        browserUseSessionId: `${buSessionIdPrefix}${i}`,
        lastProxyCostCents: 0,
        lastBrowserCostCents: 0,
        createdAt,
      }),
    )
  }
  await runBatchIfNotEmpty(db, inserts)
  return ids
}

beforeAll(async () => {
  const testEnv = env as unknown as Record<string, unknown>
  testEnv.BETTER_AUTH_SECRET = 'test-secret-0123456789abcdef0123456789'
  testEnv.BROWSER_USE_API_KEY = 'bu_test_fake_key'

  const ddl = [
    `CREATE TABLE IF NOT EXISTS user (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      email_verified INTEGER NOT NULL DEFAULT 0,
      image TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS org (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      stripe_customer_id TEXT,
      proxy_spend_cents INTEGER NOT NULL DEFAULT 0,
      proxy_budget_cents INTEGER NOT NULL DEFAULT 500,
      browser_spend_cents INTEGER NOT NULL DEFAULT 0,
      browser_budget_cents INTEGER NOT NULL DEFAULT 500,
      spend_period_start INTEGER,
      last_cloud_create_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS org_member (
      id TEXT PRIMARY KEY NOT NULL,
      org_id TEXT NOT NULL REFERENCES org(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      created_at INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS org_member_user_id_unique ON org_member (user_id)`,
    `CREATE TABLE IF NOT EXISTS subscription (
      subscription_id TEXT PRIMARY KEY NOT NULL,
      org_id TEXT NOT NULL REFERENCES org(id) ON DELETE CASCADE,
      customer_id TEXT,
      price_id TEXT,
      product_id TEXT,
      status TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      plan_name TEXT,
      current_period_start INTEGER,
      current_period_end INTEGER,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS cloud_session (
      id TEXT PRIMARY KEY NOT NULL,
      org_id TEXT NOT NULL REFERENCES org(id) ON DELETE CASCADE,
      slot_index INTEGER NOT NULL,
      browser_use_session_id TEXT NOT NULL,
      last_proxy_cost_cents INTEGER NOT NULL DEFAULT 0,
      last_browser_cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS cloud_session_org_id_slot_index_unique ON cloud_session (org_id, slot_index)`,
  ]

  await env.DB.batch(ddl.map((sql) => env.DB.prepare(sql)))
})

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM cloud_session'),
    env.DB.prepare('DELETE FROM subscription'),
    env.DB.prepare('DELETE FROM org_member'),
    env.DB.prepare('DELETE FROM org'),
    env.DB.prepare('DELETE FROM session'),
    env.DB.prepare('DELETE FROM user'),
  ])
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('Stage 6 Round 2 fixes', () => {
  test('R2-S6-P1-1a: openDownstream returns 4009 on ws_open send failure and marks dead upstream immediately so reconnect avoids 4409', async () => {
    const stub = env.REMOTE_CONTROL_TUNNEL.get(
      env.REMOTE_CONTROL_TUNNEL.idFromName(crypto.randomUUID()),
    )

    // 1. Connect upstream1 and an existing downstream1
    const upstream1Res = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream1 = requireWebSocket(upstream1Res)
    expect(JSON.parse(await waitForMessage(upstream1))).toEqual({ type: 'upstream_accepted' })

    const open1Promise = waitForMessage(upstream1)
    const existingDownstreamRes = await stub.fetch('https://remote-control.test/extension', {
      headers: { Upgrade: 'websocket' },
    })
    const existingDownstream = requireWebSocket(existingDownstreamRes)
    const open1 = JSON.parse(await open1Promise) as { connId: string }
    upstream1.send(JSON.stringify({ type: 'ws_opened', connId: open1.connId }))

    const existingDownstreamClosePromise = waitForClose(existingDownstream)
    const upstream1ClosePromise = waitForClose(upstream1)

    // 2. Break upstream1.send on the live DO socket so openDownstream's ws_open send fails
    await runInDurableObject(stub, (_instance, state) => {
      const [serverUp1] = state.getWebSockets('upstream')
      if (!serverUp1) throw new Error('Expected active upstream socket')
      vi.spyOn(serverUp1, 'send').mockImplementation(() => {
        throw new Error('broken upstream socket')
      })
    })

    // 3. Open a new downstream -> sendToUpstream fails -> must return 4009 (not 1012)
    //    and preserve Sec-WebSocket-Protocol
    const failingDownstreamRes = await stub.fetch('https://remote-control.test/extension', {
      headers: {
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': 'playwriter-v1',
      },
    })
    expect(failingDownstreamRes.headers.get('Sec-WebSocket-Protocol')).toBe('playwriter-v1')
    const failingClient = failingDownstreamRes.webSocket
    if (!failingClient) throw new Error('Expected WebSocket upgrade for failing downstream')
    const failingClosePromise = waitForClose(failingClient)
    failingClient.accept()

    // 4. Immediately reconnect upstream2 -> must succeed with upstream_accepted (not 4409)
    const reconnectRes = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream2 = requireWebSocket(reconnectRes)
    const upstream2AcceptedPromise = waitForMessage(upstream2)

    await expect(failingClosePromise).resolves.toMatchObject({ code: 4009 })
    expect(JSON.parse(await upstream2AcceptedPromise)).toEqual({ type: 'upstream_accepted' })
    await expect(existingDownstreamClosePromise).resolves.toMatchObject({ code: 1012 })
    await expect(upstream1ClosePromise).resolves.toMatchObject({ code: 1011 })

    upstream2.close(1000, 'done')
  })

  test('R2-S6-P1-1b: sendToUpstream failure on ws_frame marks dead upstream immediately before webSocketClose runs', async () => {
    const stub = env.REMOTE_CONTROL_TUNNEL.get(
      env.REMOTE_CONTROL_TUNNEL.idFromName(crypto.randomUUID()),
    )

    const upstream1Res = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream1 = requireWebSocket(upstream1Res)
    await waitForMessage(upstream1)

    const open1Promise = waitForMessage(upstream1)
    const downstream1Res = await stub.fetch('https://remote-control.test/extension', {
      headers: { Upgrade: 'websocket' },
    })
    const downstream1 = requireWebSocket(downstream1Res)
    const open1 = JSON.parse(await open1Promise) as { connId: string }
    upstream1.send(JSON.stringify({ type: 'ws_opened', connId: open1.connId }))

    const downstream1ClosePromise = waitForClose(downstream1)
    const upstream1ClosePromise = waitForClose(upstream1)

    const upstreamImmediatelyCleared = await runInDurableObject(stub, (instance, state) => {
      const tunnel = instance as unknown as RemoteControlTunnel & {
        getUpstream: () => WebSocket | null
      }
      const [serverUp1] = state.getWebSockets('upstream')
      const [serverDown1] = state.getWebSockets(`connection:${open1.connId}`)
      if (!serverUp1 || !serverDown1) throw new Error('Expected active sockets')

      vi.spyOn(serverUp1, 'send').mockImplementation(() => {
        throw new Error('upstream send failed')
      })

      tunnel.webSocketMessage(serverDown1, '{"id":42,"method":"ping"}')
      // Must be null synchronously before any async webSocketClose fires for serverUp1
      return tunnel.getUpstream() === null
    })

    expect(upstreamImmediatelyCleared).toBe(true)

    const reconnectRes = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream2 = requireWebSocket(reconnectRes)
    expect(JSON.parse(await waitForMessage(upstream2))).toEqual({ type: 'upstream_accepted' })

    await expect(downstream1ClosePromise).resolves.toMatchObject({ code: 1012 })
    await expect(upstream1ClosePromise).resolves.toMatchObject({ code: 1011 })
    upstream2.close(1000, 'done')
  })

  test('R2-S6-P1-1c: disconnectDownstreams prevents late webSocketClose from sending stray ws_close to reconnected upstream', async () => {
    const stub = env.REMOTE_CONTROL_TUNNEL.get(
      env.REMOTE_CONTROL_TUNNEL.idFromName(crypto.randomUUID()),
    )

    // 1. Open upstream1 + downstream1
    const upstream1Res = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream1 = requireWebSocket(upstream1Res)
    await waitForMessage(upstream1)

    const open1Promise = waitForMessage(upstream1)
    const downstream1Res = await stub.fetch('https://remote-control.test/extension', {
      headers: { Upgrade: 'websocket' },
    })
    const downstream1 = requireWebSocket(downstream1Res)
    const open1 = JSON.parse(await open1Promise) as { connId: string }
    upstream1.send(JSON.stringify({ type: 'ws_opened', connId: open1.connId }))

    const downstream1ClosePromise = waitForClose(downstream1)

    // 2. Disconnect upstream1 synchronously inside DO (invokes disconnectDownstreams)
    //    and stash serverDown1 so we can simulate a late webSocketClose after upstream2 connects
    await runInDurableObject(stub, (instance, state) => {
      const tunnel = instance as unknown as RemoteControlTunnel & {
        _testOldDownstream?: WebSocket
      }
      const [serverUp1] = state.getWebSockets('upstream')
      const [serverDown1] = state.getWebSockets(`connection:${open1.connId}`)
      if (!serverUp1 || !serverDown1) throw new Error('Expected active sockets')

      tunnel._testOldDownstream = serverDown1
      tunnel.webSocketClose(serverUp1, 1006, 'upstream lost')
    })

    // 3. Fast reconnect of upstream2 outside runInDurableObject
    const upstream2Res = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream2 = requireWebSocket(upstream2Res)
    expect(JSON.parse(await waitForMessage(upstream2))).toEqual({ type: 'upstream_accepted' })

    const receivedOnUpstream2: Array<{ type: string; connId?: string }> = []
    upstream2.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        receivedOnUpstream2.push(JSON.parse(event.data) as { type: string; connId?: string })
      }
    })

    // 4. Fire late webSocketClose and webSocketError for the old serverDown1 while upstream2 is active
    await runInDurableObject(stub, (instance) => {
      const tunnel = instance as unknown as RemoteControlTunnel & {
        _testOldDownstream?: WebSocket
      }
      const oldDownstream = tunnel._testOldDownstream
      if (!oldDownstream) throw new Error('Expected stashed old downstream socket')
      tunnel.webSocketClose(oldDownstream, 1012, 'late close from old downstream')
      tunnel.webSocketError(oldDownstream)
      delete tunnel._testOldDownstream
    })

    // 5. Open and close a fresh downstream2 on upstream2 to ensure all messages flush
    const open2Promise = waitForMessage(upstream2)
    const downstream2Res = await stub.fetch('https://remote-control.test/extension', {
      headers: { Upgrade: 'websocket' },
    })
    const downstream2 = requireWebSocket(downstream2Res)
    const open2 = JSON.parse(await open2Promise) as { connId: string }

    const close2Promise = waitForMessage(upstream2)
    downstream2.close(1000, 'normal close')
    const close2 = JSON.parse(await close2Promise) as { type: string; connId: string }

    await expect(downstream1ClosePromise).resolves.toMatchObject({ code: 1012 })
    expect(receivedOnUpstream2.filter((m) => m.connId === open1.connId)).toEqual([])
    expect(close2.type).toBe('ws_close')
    expect(close2.connId).toBe(open2.connId)

    upstream2.close(1000, 'done')
    upstream1.close(1000, 'done')
  })

  test('R2-S6-P1-2a: chunkIds deduplicates and chunks at most chunkSize items', () => {
    expect(chunkIds([])).toEqual([])
    expect(chunkIds(['a', 'b', 'a', 'c'], 2)).toEqual([['a', 'b'], ['c']])

    const ids125 = Array.from({ length: 125 }, (_, i) => `id_${i + 1}`)
    const withDups = [...ids125, 'id_1', 'id_50', 'id_125']
    const chunks = chunkIds(withDups)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toHaveLength(90)
    expect(chunks[1]).toHaveLength(35)
    expect(chunks.flat()).toEqual(ids125)
  })

  test('R2-S6-P1-2b: buildCleanupStatements deletes 125 cloud_session rows in a single D1 batch without hitting 100-variable limit', async () => {
    const db = getDb()
    const { orgId } = await seedFixture()
    const ids = await seedCloudSessions({
      orgId,
      count: 125,
      idPrefix: 'cs_cleanup',
      buSessionIdPrefix: PENDING_PREFIX,
      createdAt: Date.now() - PENDING_STALE_MS - 60_000,
    })

    const statements = buildCleanupStatements(db, {
      orgId,
      stopped: [],
      deadIds: [...ids, ids[0]!, ids[124]!],
    })
    // 125 unique IDs / 90 per chunk = 2 DELETE statements in 1 batch
    expect(statements).toHaveLength(2)

    await runBatchIfNotEmpty(db, statements)

    const remaining = await db.query.cloudSession.findMany({ where: { orgId } })
    expect(remaining).toHaveLength(0)
  })

  test('R2-S6-P1-2c: GET /api/cloud/status cleans up 125 stale cloud_session rows in real D1', async () => {
    const db = getDb()
    const { token, orgId } = await seedFixture()
    await seedCloudSessions({
      orgId,
      count: 125,
      idPrefix: 'cs_status',
      buSessionIdPrefix: PENDING_PREFIX,
      createdAt: Date.now() - PENDING_STALE_MS - 60_000,
    })

    const res = await cloudApp.handle(
      new Request('http://localhost/api/cloud/status', {
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ sessions: [] })

    const remaining = await db.query.cloudSession.findMany({ where: { orgId } })
    expect(remaining).toHaveLength(0)
  })

  test('R2-S6-P1-2d: enforceProxyBudgets deletes >100 dead rows and >100 post-kill rows in real D1', async () => {
    const db = getDb()

    // Case 1: 125 stale pending rows deleted in main cleanup batch (0 BU API calls)
    const { orgId: org1 } = await seedFixture()
    await seedCloudSessions({
      orgId: org1,
      count: 125,
      idPrefix: 'cs_dead',
      buSessionIdPrefix: PENDING_PREFIX,
      createdAt: Date.now() - PENDING_STALE_MS - 60_000,
    })

    let buCallCount = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith(BU_API_PREFIX)) {
        buCallCount++
        return jsonResponse({ error: 'unexpected BU call' }, 500)
      }
      return originalFetch(input, init)
    }) as typeof fetch

    await enforceProxyBudgets()
    expect(buCallCount).toBe(0)
    expect(await db.query.cloudSession.findMany({ where: { orgId: org1 } })).toHaveLength(0)

    // Case 2: 125 active VMs for an over-budget org stopped and deleted in post-kill batch
    const { orgId: org2 } = await seedFixture({ proxySpendCents: 600, proxyBudgetCents: 500 })
    await seedCloudSessions({
      orgId: org2,
      count: 125,
      idPrefix: 'cs_kill',
      buSessionIdPrefix: 'bu-overbudget-',
      createdAt: Date.now() - 30_000,
    })

    let stopCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (!url.startsWith(BU_API_PREFIX)) {
        return originalFetch(input, init)
      }
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const buId = url.slice(`${BU_API_PREFIX}/browsers/`.length)
      if (method === 'PATCH') {
        stopCalls++
        return jsonResponse(makeBrowserSession({ id: buId, status: 'stopped' }))
      }
      return jsonResponse(makeBrowserSession({ id: buId, status: 'active' }))
    }) as typeof fetch

    await enforceProxyBudgets()
    expect(stopCalls).toBe(125)
    expect(await db.query.cloudSession.findMany({ where: { orgId: org2 } })).toHaveLength(0)
  })
})
