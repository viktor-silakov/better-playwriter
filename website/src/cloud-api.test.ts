// Integration tests for cloud browser billing, slot allocation, and budget enforcement
// running inside real workerd with Cloudflare D1.

import { env } from 'cloudflare:workers'
import * as schema from 'db/schema'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { cloudApp } from './cloud-api.ts'
import { getDb } from './db.ts'
import type { BrowserSession } from './lib/browser-use.ts'
import { buildOrgCostDeltaStatement } from './lib/cloud-billing.ts'
import { enforceProxyBudgets } from './scheduled.ts'

const TEST_PERIOD_START = 1_700_000_000_000
const TEST_PERIOD_END = 1_702_592_000_000
const BU_API_PREFIX = 'https://api.browser-use.com/api/v4'

const originalFetch = globalThis.fetch

function makeBrowserSession(overrides: Partial<BrowserSession> & { id: string }): BrowserSession {
  return {
    status: 'active',
    cdpUrl: `https://cdp.example.com/devtools/browser/${overrides.id}`,
    liveUrl: null,
    timeoutAt: '2026-12-25T03:00:00Z',
    startedAt: '2026-12-25T02:00:00Z',
    finishedAt: null,
    proxyUsedMb: '0.00',
    proxyCost: '0.00',
    browserCost: '0.00',
    recordingUrl: null,
    ...overrides,
  }
}

type BuMockHandler = (info: {
  method: string
  path: string
  body: Record<string, unknown> | undefined
}) => Response | Promise<Response>

function installBrowserUseMock(handler: BuMockHandler): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (!url.startsWith(BU_API_PREFIX)) {
      return originalFetch(input, init)
    }
    const path = url.slice(BU_API_PREFIX.length)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    let body: Record<string, unknown> | undefined
    if (typeof init?.body === 'string' && init.body.length > 0) {
      body = JSON.parse(init.body) as Record<string, unknown>
    }
    return handler({ method, path, body })
  }) as typeof fetch
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function seedOrgFixture(options?: {
  proxySpendCents?: number
  proxyBudgetCents?: number
  browserSpendCents?: number
  browserBudgetCents?: number
  spendPeriodStart?: number | null
  lastCloudCreateAt?: number | null
  quantity?: number
  subscriptionStatus?: string
}) {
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
      proxySpendCents: options?.proxySpendCents ?? 0,
      proxyBudgetCents: options?.proxyBudgetCents ?? 500,
      browserSpendCents: options?.browserSpendCents ?? 0,
      browserBudgetCents: options?.browserBudgetCents ?? 500,
      spendPeriodStart: options?.spendPeriodStart === undefined ? TEST_PERIOD_START : options.spendPeriodStart,
      lastCloudCreateAt: options?.lastCloudCreateAt ?? null,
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
      status: options?.subscriptionStatus ?? 'active',
      quantity: options?.quantity ?? 1,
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

function authRequest(
  path: string,
  token: string,
  init?: { method?: string; body?: unknown },
): Request {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
  })
  let body: string | undefined
  if (init?.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = JSON.stringify(init.body)
  }
  return new Request(`http://localhost${path}`, {
    method: init?.method ?? 'GET',
    headers,
    body,
  })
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
    `CREATE INDEX IF NOT EXISTS session_user_id_idx ON session (user_id)`,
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
    `CREATE INDEX IF NOT EXISTS org_member_org_id_idx ON org_member (org_id)`,
    `CREATE INDEX IF NOT EXISTS org_member_user_id_idx ON org_member (user_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS org_member_org_id_user_id_unique ON org_member (org_id, user_id)`,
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
    `CREATE INDEX IF NOT EXISTS subscription_org_id_idx ON subscription (org_id)`,
    `CREATE TABLE IF NOT EXISTS cloud_session (
      id TEXT PRIMARY KEY NOT NULL,
      org_id TEXT NOT NULL REFERENCES org(id) ON DELETE CASCADE,
      slot_index INTEGER NOT NULL,
      browser_use_session_id TEXT NOT NULL,
      last_proxy_cost_cents INTEGER NOT NULL DEFAULT 0,
      last_browser_cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS cloud_session_org_id_idx ON cloud_session (org_id)`,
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
    `CREATE INDEX IF NOT EXISTS apikey_reference_id_idx ON apikey (reference_id)`,
    `CREATE INDEX IF NOT EXISTS apikey_config_id_idx ON apikey (config_id)`,
    `CREATE INDEX IF NOT EXISTS apikey_key_idx ON apikey (key)`,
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

describe('cloud API billing and slot orchestration', () => {
  test('1. no double-billing under concurrent finalization (disconnect + status + enforceProxyBudgets)', async () => {
    const db = getDb()
    const { token, orgId } = await seedOrgFixture({
      proxySpendCents: 2,
      browserSpendCents: 5,
      quantity: 2,
    })

    const cloudSessionId = 'cs_concurrent_1'
    const buSessionId = 'bu-vm-concurrent-1'
    await db.insert(schema.cloudSession).values({
      id: cloudSessionId,
      orgId,
      slotIndex: 1,
      browserUseSessionId: buSessionId,
      lastProxyCostCents: 2,
      lastBrowserCostCents: 5,
      createdAt: Date.now() - 30_000,
    })

    installBrowserUseMock(({ method, path }) => {
      if ((method === 'GET' || method === 'PATCH') && path === `/browsers/${buSessionId}`) {
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'stopped',
            cdpUrl: null,
            proxyCost: '0.09',
            browserCost: '0.20',
          }),
        )
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404)
    })

    // Fire disconnect, status, and cron budget check concurrently against the same stopped VM snapshot
    const [disconnectRes, statusRes] = await Promise.all([
      cloudApp.handle(authRequest('/api/cloud/disconnect', token, {
        method: 'POST',
        body: { cloudSessionId },
      })),
      cloudApp.handle(authRequest('/api/cloud/status', token)),
      enforceProxyBudgets(),
    ])

    expect([200, 404]).toContain(disconnectRes.status)
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({ sessions: [] })

    // Re-applying buildOrgCostDeltaStatement after finalization must also charge +0
    const lateDeltaStmt = buildOrgCostDeltaStatement(db, {
      orgId,
      sessionId: cloudSessionId,
      observedProxyCents: 9,
      observedBrowserCents: 20,
    })
    if (lateDeltaStmt) {
      await db.batch([lateDeltaStmt])
    }

    const updatedOrg = await db.query.org.findFirst({ where: { id: orgId } })
    expect(updatedOrg?.proxySpendCents).toBe(9)
    expect(updatedOrg?.browserSpendCents).toBe(20)

    const remainingSessions = await db.query.cloudSession.findMany({ where: { orgId } })
    expect(remainingSessions).toHaveLength(0)
  })

  test('2. monotonic incremental & out-of-order cost sync across cron ticks and disconnect', async () => {
    const db = getDb()
    const { token, orgId } = await seedOrgFixture({
      proxySpendCents: 0,
      browserSpendCents: 0,
      quantity: 1,
    })

    const cloudSessionId = 'cs_monotonic_1'
    const buSessionId = 'bu-vm-monotonic-1'
    await db.insert(schema.cloudSession).values({
      id: cloudSessionId,
      orgId,
      slotIndex: 1,
      browserUseSessionId: buSessionId,
      lastProxyCostCents: 0,
      lastBrowserCostCents: 0,
      createdAt: Date.now() - 30_000,
    })

    let currentCost = '0.05'
    installBrowserUseMock(({ method, path }) => {
      if (method === 'GET' && path === `/browsers/${buSessionId}`) {
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'active',
            browserCost: currentCost,
          }),
        )
      }
      if (method === 'PATCH' && path === `/browsers/${buSessionId}`) {
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'stopped',
            cdpUrl: null,
            browserCost: '0.11',
          }),
        )
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404)
    })

    // Tick 1: 0 -> 5 cents
    await enforceProxyBudgets()
    let orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    let sessRow = await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })
    expect(orgRow?.browserSpendCents).toBe(5)
    expect(sessRow?.lastBrowserCostCents).toBe(5)

    // Out-of-order stale observation: 4 cents -> charges +0, watermark stays 5
    currentCost = '0.04'
    await enforceProxyBudgets()
    orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    sessRow = await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })
    expect(orgRow?.browserSpendCents).toBe(5)
    expect(sessRow?.lastBrowserCostCents).toBe(5)

    // Tick 2: 5 -> 8 cents (+3)
    currentCost = '0.08'
    await enforceProxyBudgets()
    orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    sessRow = await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })
    expect(orgRow?.browserSpendCents).toBe(8)
    expect(sessRow?.lastBrowserCostCents).toBe(8)

    // Disconnect sees 11 cents -> charges +3 more for total 11 and deletes the row
    const disconnectRes = await cloudApp.handle(
      authRequest('/api/cloud/disconnect', token, {
        method: 'POST',
        body: { cloudSessionId },
      }),
    )
    expect(disconnectRes.status).toBe(200)

    orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    expect(orgRow?.browserSpendCents).toBe(11)

    const remainingSessions = await db.query.cloudSession.findMany({ where: { orgId } })
    expect(remainingSessions).toHaveLength(0)
  })

  test('3. orphan-VM prevention when post-create D1 batch fails in POST /api/cloud/connect', async () => {
    const db = getDb()
    const { token, orgId } = await seedOrgFixture({ quantity: 1 })

    const stopCalls: Array<{ path: string; body: Record<string, unknown> | undefined }> = []
    let batchSpy: ReturnType<typeof vi.spyOn> | null = null

    installBrowserUseMock(({ method, path, body }) => {
      if (method === 'POST' && path === '/browsers') {
        // Spy on env.DB.batch right after VM creation so the next post-create batch write rejects once
        batchSpy = vi.spyOn(env.DB, 'batch').mockImplementationOnce(async () => {
          throw new Error('D1 transient write error')
        })
        return jsonResponse(
          makeBrowserSession({
            id: 'bu-vm-orphan-test',
            status: 'active',
            cdpUrl: 'https://cdp.example.com/devtools/browser/1',
          }),
        )
      }
      if (method === 'PATCH' && path === '/browsers/bu-vm-orphan-test') {
        stopCalls.push({ path, body })
        return jsonResponse(
          makeBrowserSession({
            id: 'bu-vm-orphan-test',
            status: 'stopped',
            cdpUrl: null,
          }),
        )
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404)
    })

    const res = await cloudApp.handle(
      authRequest('/api/cloud/connect', token, {
        method: 'POST',
        body: {},
      }),
    )

    expect(res.status).toBe(500)
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(stopCalls).toEqual([
      { path: '/browsers/bu-vm-orphan-test', body: { action: 'stop' } },
    ])

    const remainingSessions = await db.query.cloudSession.findMany({ where: { orgId } })
    expect(remainingSessions).toHaveLength(0)
  })

  test('4. free-slot prioritization & stopped-session budget enforcement in POST /api/cloud/connect', async () => {
    const db = getDb()

    // Part A: slots 1, 2, 3 occupied -> connect claims slot 4 directly without hitting slots 1..3
    const fixtureA = await seedOrgFixture({ quantity: 4 })
    await db.batch([
      db.insert(schema.cloudSession).values({
        id: 'cs_slot_1',
        orgId: fixtureA.orgId,
        slotIndex: 1,
        browserUseSessionId: 'bu-vm-slot-1',
        createdAt: Date.now() - 30_000,
      }),
      db.insert(schema.cloudSession).values({
        id: 'cs_slot_2',
        orgId: fixtureA.orgId,
        slotIndex: 2,
        browserUseSessionId: 'bu-vm-slot-2',
        createdAt: Date.now() - 20_000,
      }),
      db.insert(schema.cloudSession).values({
        id: 'cs_slot_3',
        orgId: fixtureA.orgId,
        slotIndex: 3,
        browserUseSessionId: 'bu-vm-slot-3',
        createdAt: Date.now() - 10_000,
      }),
    ])

    const insertSlotParams: number[] = []
    const origPrepare = env.DB.prepare.bind(env.DB)
    vi.spyOn(env.DB, 'prepare').mockImplementation((query: string) => {
      const stmt = origPrepare(query)
      if (query.toLowerCase().includes('insert into') && query.toLowerCase().includes('cloud_session')) {
        const origBind = stmt.bind.bind(stmt)
        stmt.bind = (...values: unknown[]) => {
          for (const v of values) {
            if (typeof v === 'number' && v >= 1 && v <= 4) {
              insertSlotParams.push(v)
              break
            }
          }
          return origBind(...values)
        }
      }
      return stmt
    })

    installBrowserUseMock(({ method, path }) => {
      if (method === 'GET' && path.startsWith('/browsers/bu-vm-slot-')) {
        const id = path.slice('/browsers/'.length)
        return jsonResponse(makeBrowserSession({ id, status: 'active' }))
      }
      if (method === 'POST' && path === '/browsers') {
        return jsonResponse(makeBrowserSession({ id: 'bu-vm-slot-4', status: 'active' }))
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404)
    })

    const connectSlot4Res = await cloudApp.handle(
      authRequest('/api/cloud/connect', fixtureA.token, {
        method: 'POST',
        body: {},
      }),
    )
    expect(connectSlot4Res.status).toBe(200)
    const connectSlot4Body = (await connectSlot4Res.json()) as { cloudSessionId: string }
    const slot4Row = await db.query.cloudSession.findFirst({
      where: { id: connectSlot4Body.cloudSessionId },
    })
    expect(slot4Row?.slotIndex).toBe(4)
    expect(insertSlotParams).toEqual([4])

    vi.restoreAllMocks()

    // Part B: stopped session whose final browserCost ($5.50) exceeds browserBudgetCents (500)
    // blocks new VM creation with 403 and records the $5.50 spend without calling createBrowser
    const fixtureB = await seedOrgFixture({
      quantity: 2,
      browserSpendCents: 0,
      browserBudgetCents: 500,
    })
    await db.insert(schema.cloudSession).values({
      id: 'cs_over_budget_stopped',
      orgId: fixtureB.orgId,
      slotIndex: 1,
      browserUseSessionId: 'bu-vm-stopped-expensive',
      lastProxyCostCents: 0,
      lastBrowserCostCents: 0,
      createdAt: Date.now() - 60_000,
    })

    let createBrowserCalled = false
    installBrowserUseMock(({ method, path }) => {
      if (method === 'GET' && path === '/browsers/bu-vm-stopped-expensive') {
        return jsonResponse(
          makeBrowserSession({
            id: 'bu-vm-stopped-expensive',
            status: 'stopped',
            cdpUrl: null,
            proxyCost: '0.00',
            browserCost: '5.50',
          }),
        )
      }
      if (method === 'POST' && path === '/browsers') {
        createBrowserCalled = true
        return jsonResponse(makeBrowserSession({ id: 'bu-vm-should-not-exist', status: 'active' }))
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404)
    })

    const connectBudgetRes = await cloudApp.handle(
      authRequest('/api/cloud/connect', fixtureB.token, {
        method: 'POST',
        body: {},
      }),
    )
    expect(connectBudgetRes.status).toBe(403)
    const budgetError = (await connectBudgetRes.json()) as { error: string }
    expect(budgetError.error).toContain('Browser VM budget exceeded')
    expect(createBrowserCalled).toBe(false)

    const orgBAfter = await db.query.org.findFirst({ where: { id: fixtureB.orgId } })
    expect(orgBAfter?.browserSpendCents).toBe(550)

    const remainingB = await db.query.cloudSession.findMany({ where: { orgId: fixtureB.orgId } })
    expect(remainingB).toHaveLength(0)
  })

  test('5. transient stopBrowser failure resilience in enforceProxyBudgets', async () => {
    const db = getDb()
    const { orgId } = await seedOrgFixture({
      browserSpendCents: 0,
      browserBudgetCents: 500,
      quantity: 1,
    })

    const cloudSessionId = 'cs_transient_stop_1'
    const buSessionId = 'bu-vm-transient-stop-1'
    await db.insert(schema.cloudSession).values({
      id: cloudSessionId,
      orgId,
      slotIndex: 1,
      browserUseSessionId: buSessionId,
      lastProxyCostCents: 0,
      lastBrowserCostCents: 0,
      createdAt: Date.now() - 60_000,
    })

    let stopShouldFail = true
    installBrowserUseMock(({ method, path }) => {
      if (method === 'GET' && path === `/browsers/${buSessionId}`) {
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'active',
            browserCost: '6.00',
          }),
        )
      }
      if (method === 'PATCH' && path === `/browsers/${buSessionId}`) {
        if (stopShouldFail) {
          return jsonResponse({ error: 'upstream temporary failure' }, 500)
        }
        return jsonResponse(
          makeBrowserSession({
            id: buSessionId,
            status: 'stopped',
            cdpUrl: null,
            browserCost: '6.02',
          }),
        )
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404)
    })

    // Run 1: PATCH fails with 500, fallback GET reports still active -> spend recorded, watermark at 600, row retained
    await enforceProxyBudgets()

    let orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    let sessRow = await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })
    expect(orgRow?.browserSpendCents).toBe(600)
    expect(sessRow).toBeDefined()
    expect(sessRow?.lastBrowserCostCents).toBe(600)

    // Run 2: PATCH succeeds returning stopped + $6.02 -> only +2 final cents added, row deleted
    stopShouldFail = false
    await enforceProxyBudgets()

    orgRow = await db.query.org.findFirst({ where: { id: orgId } })
    sessRow = await db.query.cloudSession.findFirst({ where: { id: cloudSessionId } })
    expect(orgRow?.browserSpendCents).toBe(602)
    expect(sessRow).toBeUndefined()
  })
})
