// Cloud browser API routes mounted at /api/cloud/*.
// Proxies Browser Use API v3 — the bu_ API key never reaches the client.
// VM status is queried from Browser Use on demand (source of truth),
// our D1 only stores the org → BU session ID mapping for multi-tenancy.
//
// Cost safety: slot is claimed in D1 BEFORE creating the paid VM, so
// concurrent requests can't flood Browser Use with wasted VMs. The slot
// claim and VM creation run in parallel for latency, but if the slot
// claim fails we never start the VM (Promise.all rejects immediately).

import { env } from 'cloudflare:workers'
import { Spiceflow, json } from 'spiceflow'
import { z } from 'zod'
import * as orm from 'drizzle-orm'
import * as schema from 'db/schema'
import { getDb, requireOrgSession } from './db.ts'
import { BrowserUseClient, BrowserUseApiError } from './lib/browser-use.ts'
import type { BrowserSession } from './lib/browser-use.ts'
import { ACTIVE_SUBSCRIPTION_STATUSES } from './lib/billing-rules.ts'
import {
  PENDING_PREFIX,
  PENDING_STALE_MS,
  isPendingSessionId,
  parseCostToCents,
  chunkIds,
  runBatchIfNotEmpty,
  buildPeriodRolloverStatement,
  buildOrgCostDeltaStatement,
  buildSessionWatermarkStatement,
  orderCandidateSlots,
  type BatchStatement,
  type WebsiteDb,
} from './lib/cloud-billing.ts'
import { stopAndConfirmSession } from './scheduled.ts'

function getBrowserUse() {
  return new BrowserUseClient({ apiKey: env.BROWSER_USE_API_KEY as string })
}

// ── Constants ───────────────────────────────────────────────────────

/** Minimum milliseconds between cloud session creations per org.
 *  Prevents rapid connect/disconnect loops that waste VM costs
 *  (Browser Use charges minimum 1 minute per VM). */
const MIN_CREATE_INTERVAL_MS = 10_000

/** Maximum session timeout in minutes for normal orgs. Browser Use
 *  allows up to 240 but we cap lower to limit cost exposure. */
const MAX_TIMEOUT_MINUTES = 60

// ── Types ───────────────────────────────────────────────────────────

type CloudSessionRow = typeof schema.cloudSession.$inferSelect

interface InspectedSession {
  row: CloudSessionRow
  vm: BrowserSession
}

interface OrgSessionsInspection {
  active: InspectedSession[]
  stopped: InspectedSession[]
  deadIds: string[]
  occupiedSlots: Set<number>
  freshPendingCount: number
  transientUnknownCount: number
}

interface CloudSessionStatus {
  cloudSessionId: string
  browserUseSessionId: string
  /** Subscription slot index (1-based), matches DB slotIndex */
  index: number
  createdAt: number
  status: 'active' | 'stopped'
  cdpUrl: string | null
  /** Our own live viewer URL (/live?wss=<encoded CDP endpoint>) */
  liveUrl: string | null
  timeoutAt: string
}

/** Build our own /live URL from the exact CDP WebSocket URL.
 *  Passes the full wss endpoint so the client connects to the exact host
 *  (Browser Use can shard across cdp1, cdp2, etc.). */
function buildLiveUrl(cdpUrl: string): string {
  const wssUrl = cdpUrl.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://')
  return `/live?wss=${encodeURIComponent(wssUrl)}`
}

// ── Helpers ─────────────────────────────────────────────────────────

function isUniqueConstraintError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.includes('UNIQUE constraint failed') || message.includes('SQLITE_CONSTRAINT_UNIQUE')
}

/** Inspect all org cloud_session rows against Browser Use without touching D1
 *  (0 D1 round trips). Classifies pending placeholders, active VMs, stopped VMs,
 *  confirmed-dead rows (404/400), and transient API errors. */
async function inspectOrgSessions(
  rows: CloudSessionRow[],
  bu: BrowserUseClient,
  now = Date.now(),
): Promise<OrgSessionsInspection> {
  const active: InspectedSession[] = []
  const stopped: InspectedSession[] = []
  const deadIds: string[] = []
  const occupiedSlots = new Set<number>()
  let freshPendingCount = 0
  let transientUnknownCount = 0

  const nonPending: CloudSessionRow[] = []
  for (const row of rows) {
    if (isPendingSessionId(row.browserUseSessionId)) {
      if (now - row.createdAt < PENDING_STALE_MS) {
        freshPendingCount++
        occupiedSlots.add(row.slotIndex)
      } else {
        deadIds.push(row.id)
      }
    } else {
      nonPending.push(row)
    }
  }

  const results = await Promise.all(
    nonPending.map(async (row) => {
      try {
        const vm = await bu.getBrowser(row.browserUseSessionId)
        return { row, vm, err: null as unknown }
      } catch (err) {
        return { row, vm: null as BrowserSession | null, err }
      }
    }),
  )

  for (const { row, vm, err } of results) {
    if (vm) {
      if (vm.status === 'active') {
        active.push({ row, vm })
        occupiedSlots.add(row.slotIndex)
      } else {
        stopped.push({ row, vm })
        deadIds.push(row.id)
      }
    } else if (err instanceof BrowserUseApiError && (err.status === 404 || err.status === 400)) {
      deadIds.push(row.id)
    } else {
      // Transient error (500, 429, network): leave row intact and skip its slot
      occupiedSlots.add(row.slotIndex)
      transientUnknownCount++
    }
  }

  return { active, stopped, deadIds, occupiedSlots, freshPendingCount, transientUnknownCount }
}

/** Build ordered D1 batch statements for period rollover, stopped-session cost
 *  deltas, and dead session deletion. Cost deltas must precede deletions so
 *  the SQLite subquery reads each session's pre-delete watermark. */
export function buildCleanupStatements(
  db: WebsiteDb,
  {
    orgId,
    stopped,
    deadIds,
    periodRolloverStart = null,
    now = Date.now(),
  }: {
    orgId: string
    stopped: InspectedSession[]
    deadIds: string[]
    periodRolloverStart?: number | null
    now?: number
  },
): BatchStatement[] {
  const statements: BatchStatement[] = []
  if (periodRolloverStart != null) {
    statements.push(
      buildPeriodRolloverStatement(db, { orgId, subscriptionPeriodStart: periodRolloverStart, now }),
    )
  }
  for (const { row, vm } of stopped) {
    const costStmt = buildOrgCostDeltaStatement(db, {
      orgId,
      sessionId: row.id,
      observedProxyCents: parseCostToCents(vm.proxyCost),
      observedBrowserCents: parseCostToCents(vm.browserCost),
      now,
    })
    if (costStmt) {
      statements.push(costStmt)
    }
  }
  for (const chunk of chunkIds(deadIds, 90)) {
    statements.push(
      db.delete(schema.cloudSession).where(orm.inArray(schema.cloudSession.id, chunk)),
    )
  }
  return statements
}

/** Claim the first available slot by inserting a placeholder row.
 *  The UNIQUE(orgId, slotIndex) constraint makes this atomic: only one
 *  concurrent request can own each slot. Tries unoccupied indices first so
 *  uncontended claims take 1 D1 round trip. Returns null if all slots taken. */
async function claimSlot({
  orgId,
  maxSessions,
  occupiedSlots,
}: {
  orgId: string
  maxSessions: number
  occupiedSlots: ReadonlySet<number>
}): Promise<CloudSessionRow | null> {
  const db = getDb()
  const placeholderId = `${PENDING_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  for (const slotIndex of orderCandidateSlots(maxSessions, occupiedSlots)) {
    try {
      const [row] = await db
        .insert(schema.cloudSession)
        .values({ orgId, slotIndex, browserUseSessionId: placeholderId })
        .returning()
      if (row) return row
    } catch (cause) {
      if (isUniqueConstraintError(cause)) continue
      throw new Error('Failed to claim cloud session slot', { cause })
    }
  }
  return null
}

// ── Sub-app ─────────────────────────────────────────────────────────

export const cloudApp = new Spiceflow({ basePath: '/api/cloud' })

  // ── GET /api/cloud/status ───────────────────────────────────────
  // Returns org's active cloud sessions with their VM status.
  // D1 round trips (excluding auth): 1 read + 0 writes when healthy (or 1 batch write if stopped/stale sessions need cleanup).
  .get('/status', async ({ request }) => {
    const { org } = await requireOrgSession(request)
    const db = getDb()
    const bu = getBrowserUse()

    const sessions = await db.query.cloudSession.findMany({
      where: { orgId: org.id },
      orderBy: { createdAt: 'asc' },
    })

    const { active, stopped, deadIds } = await inspectOrgSessions(sessions, bu)

    // Single batch for all stopped session costs + dead/stale deletions (0 writes if healthy)
    await runBatchIfNotEmpty(db, buildCleanupStatements(db, { orgId: org.id, stopped, deadIds }))

    const result: CloudSessionStatus[] = active.map(({ row, vm }) => ({
      cloudSessionId: row.id,
      browserUseSessionId: row.browserUseSessionId,
      index: row.slotIndex,
      createdAt: row.createdAt,
      status: vm.status,
      cdpUrl: vm.cdpUrl,
      liveUrl: vm.cdpUrl ? buildLiveUrl(vm.cdpUrl) : null,
      timeoutAt: vm.timeoutAt,
    }))

    return { sessions: result }
  })

  // ── POST /api/cloud/connect ─────────────────────────────────────
  // Create a new Browser Use VM for the org.
  // Returns the cdpUrl for direct CDP connection.
  // D1 round trips (excluding auth): 3 D1 round trips in common case (1 batch read + 1 slot claim insert + 1 post-create batch update), or 4 when rolling over period / cleaning stopped sessions.
  .route({
    method: 'POST',
    path: '/connect',
    request: z.object({
      proxyRegion: z.string().optional(),
      /** Cloud browser timeout in minutes (1-60, default 30) */
      timeout: z.number().min(1).max(MAX_TIMEOUT_MINUTES).optional(),
    }),
    async handler({ request }) {
      const { org } = await requireOrgSession(request)
      const body = await request.json()
      const db = getDb()
      const bu = getBrowserUse()

      // Batch-read subscription + cloud sessions + org budget in one D1 round-trip.
      const [activeSub, dbSessions, orgRow] = await db.batch([
        db.query.subscription.findFirst({
          where: {
            orgId: org.id,
            status: { in: [...ACTIVE_SUBSCRIPTION_STATUSES] },
          },
        }),
        db.query.cloudSession.findMany({
          where: { orgId: org.id },
        }),
        db.query.org.findFirst({
          where: { id: org.id },
          columns: {
            proxySpendCents: true,
            proxyBudgetCents: true,
            browserSpendCents: true,
            browserBudgetCents: true,
            spendPeriodStart: true,
            lastCloudCreateAt: true,
          },
        }),
      ] as const)
      if (!activeSub) {
        throw json(
          { error: 'No active subscription. Manage your subscription in the service dashboard.' },
          { status: 403 },
        )
      }

      // Per-org creation rate limit: prevent rapid connect/disconnect loops.
      // Browser Use charges minimum 1 minute per VM, so a tight loop wastes money.
      if (orgRow?.lastCloudCreateAt && Date.now() - orgRow.lastCloudCreateAt < MIN_CREATE_INTERVAL_MS) {
        const waitSec = Math.ceil((MIN_CREATE_INTERVAL_MS - (Date.now() - orgRow.lastCloudCreateAt)) / 1000)
        throw json(
          { error: `Too many cloud session requests. Please wait ${waitSec}s before creating another session.` },
          { status: 429 },
        )
      }

      const {
        active,
        stopped,
        deadIds,
        occupiedSlots,
        freshPendingCount,
      } = await inspectOrgSessions(dbSessions, bu)

      // Detect billing period rollover and reset spend if needed.
      // Also record newly discovered stopped-session costs and clean up dead
      // rows in at most 1 D1 batch round trip before enforcing budgets.
      const periodRolledOver = activeSub.currentPeriodStart != null
        && orgRow?.spendPeriodStart !== activeSub.currentPeriodStart

      let stoppedProxyDelta = 0
      let stoppedBrowserDelta = 0
      for (const { row, vm } of stopped) {
        stoppedProxyDelta += Math.max(0, parseCostToCents(vm.proxyCost) - row.lastProxyCostCents)
        stoppedBrowserDelta += Math.max(0, parseCostToCents(vm.browserCost) - row.lastBrowserCostCents)
      }

      await runBatchIfNotEmpty(
        db,
        buildCleanupStatements(db, {
          orgId: org.id,
          stopped,
          deadIds,
          periodRolloverStart: periodRolledOver ? activeSub.currentPeriodStart! : null,
        }),
      )

      const proxySpendCents = (periodRolledOver ? 0 : (orgRow?.proxySpendCents ?? 0)) + stoppedProxyDelta
      const browserSpendCents = (periodRolledOver ? 0 : (orgRow?.browserSpendCents ?? 0)) + stoppedBrowserDelta

      // Block new sessions if org exceeded either budget
      if (orgRow && proxySpendCents >= orgRow.proxyBudgetCents) {
        const spentDollars = (proxySpendCents / 100).toFixed(2)
        const budgetDollars = (orgRow.proxyBudgetCents / 100).toFixed(2)
        throw json(
          { error: `Proxy usage budget exceeded ($${spentDollars}/$${budgetDollars}). Contact support to increase your budget.` },
          { status: 403 },
        )
      }
      if (orgRow && browserSpendCents >= orgRow.browserBudgetCents) {
        const spentDollars = (browserSpendCents / 100).toFixed(2)
        const budgetDollars = (orgRow.browserBudgetCents / 100).toFixed(2)
        throw json(
          { error: `Browser VM budget exceeded ($${spentDollars}/$${budgetDollars}). Contact support to increase your budget.` },
          { status: 403 },
        )
      }

      const maxSessions = activeSub.quantity
      const activeCount = freshPendingCount + active.length

      if (activeCount >= maxSessions) {
        throw json(
          {
            error: `Cloud session limit reached (${activeCount}/${maxSessions}). Stop an existing session or upgrade your subscription quantity.`,
          },
          { status: 403 },
        )
      }

      // Claim a slot BEFORE creating the paid VM to prevent concurrent
      // requests from flooding Browser Use with wasted VMs.
      const cloudSession = await claimSlot({ orgId: org.id, maxSessions, occupiedSlots })
      if (!cloudSession) {
        throw json(
          { error: `Cloud session limit reached. Stop an existing session or upgrade your subscription quantity.` },
          { status: 403 },
        )
      }

      let vm: BrowserSession
      try {
        vm = await bu.createBrowser({
          proxyCountryCode: body.proxyRegion ?? null,
          timeout: body.timeout ?? 30,
        })
      } catch (cause) {
        await db.delete(schema.cloudSession)
          .where(orm.eq(schema.cloudSession.id, cloudSession.id))
          .catch(() => {})
        throw new Error('Failed to create cloud browser', { cause })
      }

      if (!vm.cdpUrl) {
        await bu.stopBrowser(vm.id).catch(() => {})
        await db.delete(schema.cloudSession)
          .where(orm.eq(schema.cloudSession.id, cloudSession.id))
          .catch(() => {})
        throw json(
          { error: 'Browser Use returned no CDP URL. The VM may have failed to start.' },
          { status: 502 },
        )
      }

      // Update placeholder with real BU session ID and record creation
      // timestamp for rate limiting in one batch (no extra D1 round trip).
      let updateResult: CloudSessionRow[]
      try {
        ;[updateResult] = await db.batch([
          db.update(schema.cloudSession)
            .set({ browserUseSessionId: vm.id })
            .where(
              orm.and(
                orm.eq(schema.cloudSession.id, cloudSession.id),
                orm.eq(schema.cloudSession.browserUseSessionId, cloudSession.browserUseSessionId),
              ),
            )
            .returning(),
          db.update(schema.org)
            .set({ lastCloudCreateAt: Date.now(), updatedAt: Date.now() })
            .where(orm.eq(schema.org.id, org.id)),
        ])
      } catch (cause) {
        await bu.stopBrowser(vm.id).catch(() => {})
        await db.delete(schema.cloudSession)
          .where(orm.eq(schema.cloudSession.id, cloudSession.id))
          .catch(() => {})
        throw new Error('Failed to record cloud browser session', { cause })
      }

      if (!updateResult.length) {
        // Placeholder was deleted by concurrent stale cleanup; stop the VM.
        await bu.stopBrowser(vm.id).catch(() => {})
        throw new Error('Cloud session slot was reclaimed during VM creation')
      }

      return {
        cloudSessionId: cloudSession.id,
        cdpUrl: vm.cdpUrl,
        liveUrl: vm.cdpUrl ? buildLiveUrl(vm.cdpUrl) : null,
        timeoutAt: vm.timeoutAt,
      }
    },
  })

  // ── POST /api/cloud/disconnect ──────────────────────────────────
  // Stop a cloud browser VM.
  // D1 round trips (excluding auth): 1 read + 1 batch write (or 1 delete when cost is 0 / pending).
  .route({
    method: 'POST',
    path: '/disconnect',
    request: z.object({
      cloudSessionId: z.string(),
    }),
    async handler({ request }) {
      const { org } = await requireOrgSession(request)
      const body = await request.json()
      const db = getDb()
      const bu = getBrowserUse()

      // Find the session and verify org ownership directly
      const cloudSession = await db.query.cloudSession.findFirst({
        where: { id: body.cloudSessionId, orgId: org.id },
      })
      if (!cloudSession) {
        throw json({ error: 'cloud session not found' }, { status: 404 })
      }

      // Pending placeholder has no BU VM yet — skip BU API calls and delete row
      if (isPendingSessionId(cloudSession.browserUseSessionId)) {
        await db.delete(schema.cloudSession)
          .where(orm.eq(schema.cloudSession.id, cloudSession.id))
        return { ok: true }
      }

      // Stop the BU VM and confirm it is no longer active before deleting
      // the local row. On transient failure or if the VM is still active,
      // retain the row (still recording any observed cost delta + advancing
      // watermark) and return 502 so the caller/cron can retry safely.
      const outcome = await stopAndConfirmSession(bu, cloudSession.browserUseSessionId)

      if (!outcome.confirmed) {
        if (outcome.activeVm) {
          const observedProxyCents = parseCostToCents(outcome.activeVm.proxyCost)
          const observedBrowserCents = parseCostToCents(outcome.activeVm.browserCost)
          const costIncreased = observedProxyCents > cloudSession.lastProxyCostCents
            || observedBrowserCents > cloudSession.lastBrowserCostCents
          if (costIncreased) {
            const costStmt = buildOrgCostDeltaStatement(db, {
              orgId: org.id,
              sessionId: cloudSession.id,
              observedProxyCents,
              observedBrowserCents,
            })
            const watermarkStmt = buildSessionWatermarkStatement(db, {
              sessionId: cloudSession.id,
              observedProxyCents,
              observedBrowserCents,
            })
            await runBatchIfNotEmpty(db, costStmt ? [costStmt, watermarkStmt] : [watermarkStmt])
          }
        }
        throw json(
          { error: 'Failed to confirm cloud browser stopped. Please retry disconnect.' },
          { status: 502 },
        )
      }

      // Atomic conditional final cost delta + row deletion so concurrent
      // /disconnect, /status, or cron calls never double-charge.
      const buSession = outcome.stoppedVm
      const costStmt = buSession
        ? buildOrgCostDeltaStatement(db, {
            orgId: org.id,
            sessionId: cloudSession.id,
            observedProxyCents: parseCostToCents(buSession.proxyCost),
            observedBrowserCents: parseCostToCents(buSession.browserCost),
          })
        : null
      const deleteStmt = db.delete(schema.cloudSession)
        .where(orm.eq(schema.cloudSession.id, cloudSession.id))
      await runBatchIfNotEmpty(db, costStmt ? [costStmt, deleteStmt] : [deleteStmt])

      return { ok: true }
    },
  })
