// Regression tests for Stage 6 (Round 1) P0/P1 fixes running in real workerd + D1.

import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import * as schema from 'db/schema'
import type Stripe from 'stripe'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { normalizeAuthRedirectPath } from './auth-redirect.ts'
import { cloudApp } from './cloud-api.ts'
import {
  getAuth,
  getDb,
  getSession,
  getSessionWithApiKey,
  requireOrgBrowserSession,
  requireSession,
} from './db.ts'
import type { BrowserSession } from './lib/browser-use.ts'
import { getOrCreateStripeCustomer, handleSubscriptionChange } from './lib/stripe.ts'
import { RemoteControlTunnel, routeRemoteControlRequest } from './remote-control-tunnel.ts'

const BU_API_PREFIX = 'https://api.browser-use.com/api/v4'
const STRIPE_API_PREFIX = 'https://api.stripe.com/v1'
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

async function seedFixture() {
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
      proxySpendCents: 0,
      proxyBudgetCents: 500,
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
      quantity: 2,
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

beforeAll(async () => {
  const testEnv = env as unknown as Record<string, unknown>
  testEnv.BETTER_AUTH_SECRET = 'test-secret-0123456789abcdef0123456789'
  testEnv.BROWSER_USE_API_KEY = 'bu_test_fake_key'
  testEnv.STRIPE_SECRET_KEY = 'sk_test_fake_key'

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
    `CREATE TABLE IF NOT EXISTS apikey (
      id TEXT PRIMARY KEY NOT NULL,
      config_id TEXT NOT NULL DEFAULT 'default',
      name TEXT,
      start TEXT,
      prefix TEXT,
      key TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      refill_interval INTEGER,
      refill_amount INTEGER,
      last_refill_at INTEGER,
      enabled INTEGER DEFAULT 1,
      rate_limit_enabled INTEGER,
      rate_limit_time_window INTEGER,
      rate_limit_max INTEGER,
      request_count INTEGER,
      remaining INTEGER,
      last_request INTEGER,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      permissions TEXT,
      metadata TEXT
    )`,
  ]

  await env.DB.batch(ddl.map((sql) => env.DB.prepare(sql)))
})

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM cloud_session'),
    env.DB.prepare('DELETE FROM subscription'),
    env.DB.prepare('DELETE FROM org_member'),
    env.DB.prepare('DELETE FROM org'),
    env.DB.prepare('DELETE FROM apikey'),
    env.DB.prepare('DELETE FROM session'),
    env.DB.prepare('DELETE FROM user'),
  ])
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('Stage 6 Round 1 fixes', () => {
  test('S6-P0-1: remote-control ws_open does not forward cookies or sensitive headers', async () => {
    const tunnelId = crypto.randomUUID()
    const upstreamRes = await routeRemoteControlRequest({
      request: new Request(`https://playwriter.dev/tunnel/${tunnelId}/upstream`, {
        headers: { Upgrade: 'websocket' },
      }),
      env,
    })
    if (!upstreamRes) throw new Error('Expected upstream route')
    const upstream = requireWebSocket(upstreamRes)
    expect(JSON.parse(await waitForMessage(upstream))).toEqual({ type: 'upstream_accepted' })

    const openMsgPromise = waitForMessage(upstream)
    const downstreamRes = await routeRemoteControlRequest({
      request: new Request(`https://playwriter.dev/tunnel/${tunnelId}/extension`, {
        headers: {
          Upgrade: 'websocket',
          Cookie: 'better-auth.session_token=secret-session-cookie',
          Authorization: 'Bearer secret-token',
          'x-api-key': 'pw_secret_key',
          'CF-Connecting-IP': '203.0.113.99',
          'Sec-WebSocket-Protocol': 'playwriter-v1',
        },
      }),
      env,
    })
    if (!downstreamRes) throw new Error('Expected downstream route')
    expect(downstreamRes.headers.get('Sec-WebSocket-Protocol')).toBe('playwriter-v1')
    const downstream = requireWebSocket(downstreamRes)

    const openMsg = JSON.parse(await openMsgPromise) as {
      type: string
      connId: string
      path: string
      headers: Record<string, string>
    }
    expect(openMsg.type).toBe('ws_open')
    expect(openMsg.path).toBe('/extension')
    expect(openMsg.headers).toEqual({})

    downstream.close(1000, 'done')
    upstream.close(1000, 'done')
  })

  test('S6-P0-2: x-api-key cannot escalate to browser/billing sessions but works on /api/cloud/*', async () => {
    const { userId, token } = await seedFixture()
    const auth = getAuth()
    const created = await auth.api.createApiKey({
      body: {
        name: 'Cloud CI Key',
        prefix: 'pw_',
        userId,
      },
    })
    const apiKey = created.key
    expect(apiKey).toMatch(/^pw_/)

    // 1. getSession rejects x-api-key even when paired with a dummy Cookie header
    const apiKeyWithCookieReq = new Request('http://localhost/dashboard', {
      headers: {
        'x-api-key': apiKey,
        cookie: 'dummy=1',
      },
    })
    expect(await getSession(apiKeyWithCookieReq)).toBeNull()

    // 2. requireSession & requireOrgBrowserSession (used by billing actions) reject x-api-key with 401
    await expect(requireSession(apiKeyWithCookieReq)).rejects.toMatchObject({ status: 401 })
    await expect(requireOrgBrowserSession(apiKeyWithCookieReq)).rejects.toMatchObject({ status: 401 })

    // 3. BetterAuth /api/auth/get-session rejects x-api-key (enableSessionForAPIKeys: false)
    const authSessionRes = await auth.handler(
      new Request('http://localhost:8044/api/auth/get-session', {
        headers: { 'x-api-key': apiKey },
      }),
    )
    expect(await authSessionRes.json()).toBeNull()

    // 4. getSessionWithApiKey verifies x-api-key and resolves owner; invalid x-api-key does not fall back to bearer
    const apiKeySession = await getSessionWithApiKey(
      new Request('http://localhost/api/cloud/status', {
        headers: { 'x-api-key': apiKey },
      }),
    )
    expect(apiKeySession?.userId).toBe(userId)

    const invalidApiKeyWithBearer = await getSessionWithApiKey(
      new Request('http://localhost/api/cloud/status', {
        headers: {
          'x-api-key': 'pw_invalid_key',
          authorization: `Bearer ${token}`,
        },
      }),
    )
    expect(invalidApiKeyWithBearer).toBeNull()

    // 5. /api/cloud/status accepts x-api-key and succeeds
    const cloudStatusRes = await cloudApp.handle(
      new Request('http://localhost/api/cloud/status', {
        headers: { 'x-api-key': apiKey },
      }),
    )
    expect(cloudStatusRes.status).toBe(200)
    expect(await cloudStatusRes.json()).toEqual({ sessions: [] })

    // 6. Real bearer session still passes requireOrgBrowserSession
    const browserOrg = await requireOrgBrowserSession(
      new Request('http://localhost/dashboard', {
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    expect(browserOrg.session.userId).toBe(userId)
  })

  test('S6-P0-3: normalizeAuthRedirectPath blocks open redirects and malformed URLs without throwing', () => {
    expect(normalizeAuthRedirectPath('/.//evil.com')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/..//evil.com')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/foo/..//evil.com')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/\\[::1')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/\\evil.com')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/dashboard\r\nLocation: https://evil.com')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/dashboard\x00test')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/.rsc')).toBe('/')
    expect(normalizeAuthRedirectPath('/foo/..//evil.com.rsc')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('/.//evil.com.rsc')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('//evil.com')).toBe('/dashboard')
    expect(normalizeAuthRedirectPath('https://evil.com/path')).toBe('/dashboard')

    // Valid relative paths preserved with __rsc / .rsc stripped
    expect(normalizeAuthRedirectPath('/device?user_code=ABCD&__rsc=1#step')).toBe('/device?user_code=ABCD#step')
    expect(normalizeAuthRedirectPath('/index.rsc')).toBe('/')
    expect(normalizeAuthRedirectPath('/dashboard.rsc?tab=keys')).toBe('/dashboard?tab=keys')
  })

  test('S6-P0-4: handleSubscriptionChange reads item current_period_start/end and avoids NaN', async () => {
    const db = getDb()
    const { orgId } = await seedFixture()

    const periodStartSec = 1_760_000_000
    const periodEndSec = 1_762_592_000

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${STRIPE_API_PREFIX}/subscriptions/sub_v22_test`) {
        return jsonResponse({
          id: 'sub_v22_test',
          object: 'subscription',
          status: 'active',
          customer: 'cus_v22_test',
          cancel_at_period_end: false,
          metadata: { orgId },
          // Note: top-level current_period_start/end removed in Stripe API / stripe@22
          items: {
            object: 'list',
            data: [
              {
                id: 'si_1',
                object: 'subscription_item',
                quantity: 3,
                current_period_start: periodStartSec,
                current_period_end: periodEndSec,
                price: {
                  id: 'price_cloud_monthly',
                  product: 'prod_cloud',
                  nickname: 'Cloud Monthly',
                },
              },
            ],
          },
        })
      }
      if (url === `${STRIPE_API_PREFIX}/subscriptions/sub_v22_missing_period`) {
        return jsonResponse({
          id: 'sub_v22_missing_period',
          object: 'subscription',
          status: 'active',
          customer: 'cus_v22_test',
          cancel_at_period_end: false,
          metadata: { orgId },
          items: {
            object: 'list',
            data: [
              {
                id: 'si_2',
                object: 'subscription_item',
                quantity: 1,
                price: {
                  id: 'price_cloud_monthly',
                  product: 'prod_cloud',
                  nickname: null,
                },
              },
            ],
          },
        })
      }
      return originalFetch(input, init)
    }) as typeof fetch

    const err1 = await handleSubscriptionChange({ id: 'sub_v22_test' } as Stripe.Subscription)
    expect(err1).toBeNull()

    const row1 = await db.query.subscription.findFirst({
      where: { subscriptionId: 'sub_v22_test' },
    })
    expect(row1?.currentPeriodStart).toBe(periodStartSec * 1000)
    expect(row1?.currentPeriodEnd).toBe(periodEndSec * 1000)
    expect(Number.isNaN(row1?.currentPeriodStart)).toBe(false)
    expect(Number.isNaN(row1?.currentPeriodEnd)).toBe(false)
    expect(row1?.quantity).toBe(3)

    const err2 = await handleSubscriptionChange({ id: 'sub_v22_missing_period' } as Stripe.Subscription)
    expect(err2).toBeNull()
    const row2 = await db.query.subscription.findFirst({
      where: { subscriptionId: 'sub_v22_missing_period' },
    })
    expect(row2?.currentPeriodStart).toBeNull()
    expect(row2?.currentPeriodEnd).toBeNull()
  })

  test('S6-P0-5: POST /api/cloud/disconnect retains row on transient 500 or still-active VM and records observed cost', async () => {
    const db = getDb()
    const { token, orgId } = await seedFixture()

    const cloudSessionId = 'cs_disconnect_guard_1'
    const buSessionId = 'bu-vm-disconnect-guard-1'
    await db.insert(schema.cloudSession).values({
      id: cloudSessionId,
      orgId,
      slotIndex: 1,
      browserUseSessionId: buSessionId,
      lastProxyCostCents: 2,
      lastBrowserCostCents: 5,
      createdAt: Date.now() - 30_000,
    })

    let mode: 'both-500' | 'stop-500-get-active' | 'stop-returns-active' | 'stop-404' = 'both-500'

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (!url.startsWith(BU_API_PREFIX)) {
        return originalFetch(input, init)
      }
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const path = url.slice(BU_API_PREFIX.length)
      if (path !== `/browsers/${buSessionId}`) {
        return jsonResponse({ error: 'unexpected' }, 404)
      }
      if (mode === 'both-500') {
        return jsonResponse({ error: 'transient upstream failure' }, 500)
      }
      if (mode === 'stop-500-get-active') {
        if (method === 'PATCH') return jsonResponse({ error: 'stop failed' }, 500)
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'active',
            proxyCost: '0.07',
            browserCost: '0.15',
          }),
        )
      }
      if (mode === 'stop-returns-active') {
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'active',
            proxyCost: '0.07',
            browserCost: '0.15',
          }),
        )
      }
      return jsonResponse({ error: 'not found' }, 404)
    }) as typeof fetch

    const disconnect = () =>
      cloudApp.handle(
        new Request('http://localhost/api/cloud/disconnect', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ cloudSessionId }),
        }),
      )

    // Case 1: transient 500 on both stop and get -> 502, row retained
    const res1 = await disconnect()
    expect(res1.status).toBe(502)
    expect(await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })).toBeDefined()

    // Case 2: stop fails 500, fallback get shows still active with higher cost -> 502, row retained, cost delta + watermark recorded
    mode = 'stop-500-get-active'
    const res2 = await disconnect()
    expect(res2.status).toBe(502)
    const rowAfter2 = await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })
    const orgAfter2 = await db.query.org.findFirst({ where: { id: orgId } })
    expect(rowAfter2).toBeDefined()
    expect(rowAfter2?.lastProxyCostCents).toBe(7)
    expect(rowAfter2?.lastBrowserCostCents).toBe(15)
    expect(orgAfter2?.proxySpendCents).toBe(5) // 7 - 2
    expect(orgAfter2?.browserSpendCents).toBe(10) // 15 - 5

    // Case 3: stop returns 200 with status 'active' -> 502, row retained, no double-charge
    mode = 'stop-returns-active'
    const res3 = await disconnect()
    expect(res3.status).toBe(502)
    const orgAfter3 = await db.query.org.findFirst({ where: { id: orgId } })
    expect(orgAfter3?.proxySpendCents).toBe(5)
    expect(orgAfter3?.browserSpendCents).toBe(10)
    expect(await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })).toBeDefined()

    // Case 4: 404 confirms VM gone -> 200, row deleted
    mode = 'stop-404'
    const res4 = await disconnect()
    expect(res4.status).toBe(200)
    expect(await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })).toBeUndefined()
  })

  test('S6-P1-1: concurrent getOrCreateStripeCustomer returns single winner and deletes losing customer', async () => {
    const db = getDb()
    const { orgId } = await seedFixture()

    let createCount = 0
    let releaseBarrier!: () => void
    const bothEnteredCreate = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const deletedCustomerIds: string[] = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (url === `${STRIPE_API_PREFIX}/customers` && method === 'POST') {
        createCount++
        const id = `cus_race_${createCount}`
        if (createCount === 2) {
          releaseBarrier()
        } else {
          await bothEnteredCreate
        }
        return jsonResponse({ id, object: 'customer' })
      }
      if (url.startsWith(`${STRIPE_API_PREFIX}/customers/`) && method === 'DELETE') {
        const deletedId = url.slice(`${STRIPE_API_PREFIX}/customers/`.length)
        deletedCustomerIds.push(deletedId)
        return jsonResponse({ id: deletedId, object: 'customer', deleted: true })
      }
      return originalFetch(input, init)
    }) as typeof fetch

    const [idA, idB] = await Promise.all([
      getOrCreateStripeCustomer({ orgId, email: 'owner@example.com' }),
      getOrCreateStripeCustomer({ orgId, email: 'owner@example.com' }),
    ])

    expect(idA).not.toBeInstanceOf(Error)
    expect(idB).not.toBeInstanceOf(Error)
    expect(idA).toBe(idB)

    const orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    expect(orgRow?.stripeCustomerId).toBe(idA)
    expect(deletedCustomerIds).toHaveLength(1)
    expect(deletedCustomerIds[0]).not.toBe(idA)
  })

  test('S6-P1-2: tunnel normalizes reserved close codes (1005/1006/1015) and cleans up on webSocketError & send failure', async () => {
    // Part A: real workerd DO test for reserved close codes (1005, 1006, 1015)
    for (const reservedCode of [1005, 1006, 1015]) {
      const tunnelId = crypto.randomUUID()
      const upstreamRes = await routeRemoteControlRequest({
        request: new Request(`https://playwriter.dev/tunnel/${tunnelId}/upstream`, {
          headers: { Upgrade: 'websocket' },
        }),
        env,
      })
      const upstream = requireWebSocket(upstreamRes!)
      await waitForMessage(upstream)

      const openMsgPromise = waitForMessage(upstream)
      const downstreamRes = await routeRemoteControlRequest({
        request: new Request(`https://playwriter.dev/tunnel/${tunnelId}/extension`, {
          headers: { Upgrade: 'websocket' },
        }),
        env,
      })
      const downstream = requireWebSocket(downstreamRes!)
      const openMsg = JSON.parse(await openMsgPromise) as { connId: string }
      upstream.send(JSON.stringify({ type: 'ws_opened', connId: openMsg.connId }))

      const closePromise = waitForClose(downstream)
      upstream.send(
        JSON.stringify({
          type: 'ws_closed',
          connId: openMsg.connId,
          code: reservedCode,
          reason: 'reserved code test',
        }),
      )
      await expect(closePromise).resolves.toMatchObject({ code: 1000 })
      upstream.close(1000, 'done')
    }

    // Part B: real RemoteControlTunnel DO tests for webSocketError double-run guard & failed downstream send
    const tunnelId = crypto.randomUUID()
    const stub = env.REMOTE_CONTROL_TUNNEL.get(env.REMOTE_CONTROL_TUNNEL.idFromName(tunnelId))

    // Open upstream + 2 downstreams on the real DO
    const upstreamRes = await stub.fetch('https://remote-control.test/traforo-upstream', {
      headers: { Upgrade: 'websocket' },
    })
    const upstream = requireWebSocket(upstreamRes)
    await waitForMessage(upstream)

    const open1Promise = waitForMessage(upstream)
    const downstream1Res = await stub.fetch('https://remote-control.test/extension', {
      headers: { Upgrade: 'websocket' },
    })
    const downstream1 = requireWebSocket(downstream1Res)
    const open1 = JSON.parse(await open1Promise) as { connId: string }
    upstream.send(JSON.stringify({ type: 'ws_opened', connId: open1.connId }))

    const open2Promise = waitForMessage(upstream)
    const downstream2Res = await stub.fetch('https://remote-control.test/extension', {
      headers: { Upgrade: 'websocket' },
    })
    const downstream2 = requireWebSocket(downstream2Res)
    const open2 = JSON.parse(await open2Promise) as { connId: string }
    upstream.send(JSON.stringify({ type: 'ws_opened', connId: open2.connId }))

    // Collect messages arriving at upstream
    const upstreamReceived: Array<{ type: string; connId?: string; code?: number }> = []
    upstream.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        upstreamReceived.push(JSON.parse(event.data) as { type: string; connId?: string; code?: number })
      }
    })

    const downstream1ClosePromise = waitForClose(downstream1)
    const downstream2ClosePromise = waitForClose(downstream2)

    await runInDurableObject(stub, async (instance, state) => {
      const tunnel = instance as unknown as RemoteControlTunnel
      const [serverDown1] = state.getWebSockets(`connection:${open1.connId}`)
      const [serverDown2] = state.getWebSockets(`connection:${open2.connId}`)
      const [serverUp] = state.getWebSockets('upstream')
      if (!serverDown1 || !serverDown2 || !serverUp) {
        throw new Error('Expected active DO sockets')
      }

      // 1. webSocketError followed by webSocketClose cleans up once (no duplicate ws_close)
      tunnel.webSocketError(serverDown1)
      tunnel.webSocketClose(serverDown1, 1006, 'closed after error')

      // 2. Failed downstream send on ws_frame closes downstream and notifies upstream with ws_close once
      vi.spyOn(serverDown2, 'send').mockImplementation(() => {
        throw new Error('broken downstream socket')
      })
      tunnel.webSocketMessage(
        serverUp,
        JSON.stringify({
          type: 'ws_frame',
          connId: open2.connId,
          data: '{"id":1}',
          binary: false,
        }),
      )
      tunnel.webSocketClose(serverDown2, 1006, '')
    })

    await expect(downstream1ClosePromise).resolves.toMatchObject({ code: 1011 })
    await expect(downstream2ClosePromise).resolves.toMatchObject({ code: 1011 })

    // Allow microtasks/messages to flush to upstream client
    await new Promise((r) => setTimeout(r, 50))

    const closeMsgsFor1 = upstreamReceived.filter((m) => m.type === 'ws_close' && m.connId === open1.connId)
    const closeMsgsFor2 = upstreamReceived.filter((m) => m.type === 'ws_close' && m.connId === open2.connId)
    expect(closeMsgsFor1).toHaveLength(1)
    expect(closeMsgsFor1[0]).toMatchObject({ type: 'ws_close', connId: open1.connId, code: 1011 })
    expect(closeMsgsFor2).toHaveLength(1)
    expect(closeMsgsFor2[0]).toMatchObject({ type: 'ws_close', connId: open2.connId, code: 1011 })

    upstream.close(1000, 'done')
  })
})
