// Cron handler that enforces per-org proxy and browser spend budgets.
// Runs every minute.
//
// D1 round trips: 1 D1 read + 0 writes when idle, 1 batch write for
// cost/cleanup updates, + 1 batch write only when active VMs are terminated
// over budget.
//
// Flow:
//   1. Single query: non-pending or stale pending cloud_session rows with org + subscription
//   2. Parallel Browser Use API calls for real sessions (0 calls for stale pending rows)
//   3. Build race-safe statements: period rollovers, org cost deltas, active watermarks, dead deletions
//   4. Execute single batch write (no-op if empty)
//   5. Terminate active VMs for unsubscribed/over-budget orgs, keeping rows on transient stop failures
//
// Budget resets each billing period: when subscription.currentPeriodStart
// changes (new month), both spend counters reset to 0.
//
// Proxy and browser costs are tracked separately so each has its own budget.

import { env } from 'cloudflare:workers'
import * as orm from 'drizzle-orm'
import * as schema from 'db/schema'
import { getDb } from './db.ts'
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
  type BatchStatement,
} from './lib/cloud-billing.ts'

function getBrowserUse() {
  return new BrowserUseClient({ apiKey: env.BROWSER_USE_API_KEY as string })
}

interface InspectedSession {
  id: string
  buSessionId: string
  isActive: boolean
  currentProxyCents: number
  prevProxyCostCents: number
  currentBrowserCents: number
  prevBrowserCostCents: number
}

interface OrgBudgetGroup {
  proxyDeltaCents: number
  browserDeltaCents: number
  proxySpendCents: number
  proxyBudgetCents: number
  browserSpendCents: number
  browserBudgetCents: number
  spendPeriodStart: number | null
  subscriptionPeriodStart: number | null
  hasActiveSubscription: boolean
  sessions: InspectedSession[]
}

interface KillTarget {
  id: string
  buSessionId: string
  orgId: string
  currentProxyCents: number
  currentBrowserCents: number
}

export type StopSessionOutcome =
  | { confirmed: true; stoppedVm: BrowserSession | null }
  | { confirmed: false; activeVm: BrowserSession | null; error?: unknown }

/** Stop a Browser Use VM and confirm it is no longer active before allowing
 *  callers to delete the local cloud_session row. Confirmed when stopBrowser
 *  returns status !== 'active', fallback getBrowser reports status !== 'active',
 *  or Browser Use returns 404/400 (already gone / invalid ID). */
export async function stopAndConfirmSession(
  bu: BrowserUseClient,
  buSessionId: string,
): Promise<StopSessionOutcome> {
  try {
    const stoppedVm = await bu.stopBrowser(buSessionId)
    if (stoppedVm.status !== 'active') {
      return { confirmed: true, stoppedVm }
    }
    return { confirmed: false, activeVm: stoppedVm }
  } catch (err) {
    if (err instanceof BrowserUseApiError && (err.status === 404 || err.status === 400)) {
      return { confirmed: true, stoppedVm: null }
    }
    try {
      const vm = await bu.getBrowser(buSessionId)
      if (vm.status !== 'active') {
        return { confirmed: true, stoppedVm: vm }
      }
      // Still active — keep cloud_session so caller/cron retries stopBrowser
      return { confirmed: false, activeVm: vm, error: err }
    } catch (getErr) {
      if (getErr instanceof BrowserUseApiError && (getErr.status === 404 || getErr.status === 400)) {
        return { confirmed: true, stoppedVm: null }
      }
      // Transient failure — keep cloud_session so caller/cron retries stopBrowser
      return { confirmed: false, activeVm: null, error: getErr }
    }
  }
}

// D1 round trips: 1 D1 read + 0 writes when idle, 1 batch write for cost/cleanup updates, + 1 batch write only when active VMs are terminated over budget.
export async function enforceProxyBudgets(): Promise<void> {
  const db = getDb()
  const bu = getBrowserUse()
  const now = Date.now()

  // 1. Single D1 read: non-pending cloud sessions OR stale pending placeholders,
  //    joined with org + active subscription data.
  const rawRows = await db
    .select({
      session: schema.cloudSession,
      orgId: schema.org.id,
      proxySpendCents: schema.org.proxySpendCents,
      proxyBudgetCents: schema.org.proxyBudgetCents,
      browserSpendCents: schema.org.browserSpendCents,
      browserBudgetCents: schema.org.browserBudgetCents,
      spendPeriodStart: schema.org.spendPeriodStart,
      subscriptionPeriodStart: schema.subscription.currentPeriodStart,
      subscriptionStatus: schema.subscription.status,
    })
    .from(schema.cloudSession)
    .innerJoin(schema.org, orm.eq(schema.cloudSession.orgId, schema.org.id))
    .leftJoin(schema.subscription, orm.and(
      orm.eq(schema.subscription.orgId, schema.org.id),
      orm.inArray(schema.subscription.status, [...ACTIVE_SUBSCRIPTION_STATUSES]),
    ))
    .where(
      orm.or(
        orm.not(orm.like(schema.cloudSession.browserUseSessionId, `${PENDING_PREFIX}%`)),
        orm.lte(schema.cloudSession.createdAt, now - PENDING_STALE_MS),
      ),
    )

  if (rawRows.length === 0) return

  // Deduplicate joined rows by cloud_session.id in case an org has multiple
  // active subscription rows, preferring non-null status / latest period start.
  type JoinedRow = (typeof rawRows)[number]
  const rowsBySessionId = new Map<string, JoinedRow>()
  for (const raw of rawRows) {
    const existing = rowsBySessionId.get(raw.session.id)
    if (!existing) {
      rowsBySessionId.set(raw.session.id, raw)
      continue
    }
    const preferIncomingStatus = existing.subscriptionStatus == null && raw.subscriptionStatus != null
    const sameStatusPresence = (existing.subscriptionStatus != null) === (raw.subscriptionStatus != null)
    const incomingPeriod = raw.subscriptionPeriodStart ?? -1
    const existingPeriod = existing.subscriptionPeriodStart ?? -1
    if (preferIncomingStatus || (sameStatusPresence && incomingPeriod > existingPeriod)) {
      rowsBySessionId.set(raw.session.id, raw)
    }
  }
  const rows = [...rowsBySessionId.values()]

  // 2. Separate stale pending placeholders (0 BU API calls) and inspect real
  //    VMs in parallel. Use allSettled so one failure doesn't block the rest.
  const deadSessionIds: string[] = []
  const realRows: JoinedRow[] = []
  for (const row of rows) {
    if (isPendingSessionId(row.session.browserUseSessionId)) {
      deadSessionIds.push(row.session.id)
    } else {
      realRows.push(row)
    }
  }

  const buResults = await Promise.allSettled(
    realRows.map((row) => {
      return bu.getBrowser(row.session.browserUseSessionId)
    }),
  )

  // 3. Compute per-session deltas and group by org.
  const orgGroups = new Map<string, OrgBudgetGroup>()

  for (let i = 0; i < realRows.length; i++) {
    const row = realRows[i]!
    const result = buResults[i]!

    // Treat 404 and 400 (malformed ID) as dead. Transient errors (500, 429,
    // network) leave the row intact so the next cron tick can retry.
    if (result.status === 'rejected') {
      const err = result.reason
      if (err instanceof BrowserUseApiError && (err.status === 404 || err.status === 400)) {
        deadSessionIds.push(row.session.id)
      }
      continue
    }

    // Parse costs even for stopped VMs so we capture final spend since last tick.
    const vm = result.value
    const currentProxyCents = parseCostToCents(vm.proxyCost)
    const currentBrowserCents = parseCostToCents(vm.browserCost)
    const proxyDelta = Math.max(0, currentProxyCents - row.session.lastProxyCostCents)
    const browserDelta = Math.max(0, currentBrowserCents - row.session.lastBrowserCostCents)
    const isActive = vm.status === 'active'

    if (!isActive) {
      deadSessionIds.push(row.session.id)
    }

    let orgEntry = orgGroups.get(row.orgId)
    if (!orgEntry) {
      orgEntry = {
        proxyDeltaCents: 0,
        browserDeltaCents: 0,
        proxySpendCents: row.proxySpendCents,
        proxyBudgetCents: row.proxyBudgetCents,
        browserSpendCents: row.browserSpendCents,
        browserBudgetCents: row.browserBudgetCents,
        spendPeriodStart: row.spendPeriodStart,
        subscriptionPeriodStart: row.subscriptionPeriodStart,
        hasActiveSubscription: row.subscriptionStatus != null,
        sessions: [],
      }
      orgGroups.set(row.orgId, orgEntry)
    }

    orgEntry.proxyDeltaCents += proxyDelta
    orgEntry.browserDeltaCents += browserDelta
    orgEntry.sessions.push({
      id: row.session.id,
      buSessionId: row.session.browserUseSessionId,
      isActive,
      currentProxyCents,
      prevProxyCostCents: row.session.lastProxyCostCents,
      currentBrowserCents,
      prevBrowserCostCents: row.session.lastBrowserCostCents,
    })
  }

  // 4. Build race-safe D1 statements in transaction order:
  //    (1) period rollovers -> (2) org cost deltas -> (3) active watermarks -> (4) dead deletions
  const rolloverStatements: BatchStatement[] = []
  const costDeltaStatements: BatchStatement[] = []
  const watermarkStatements: BatchStatement[] = []
  const sessionsToKill: KillTarget[] = []

  for (const [orgId, entry] of orgGroups) {
    const periodRolledOver = entry.subscriptionPeriodStart != null
      && entry.spendPeriodStart !== entry.subscriptionPeriodStart

    if (periodRolledOver) {
      rolloverStatements.push(
        buildPeriodRolloverStatement(db, {
          orgId,
          subscriptionPeriodStart: entry.subscriptionPeriodStart!,
          now,
        }),
      )
    }

    for (const s of entry.sessions) {
      const costIncreased = s.currentProxyCents > s.prevProxyCostCents
        || s.currentBrowserCents > s.prevBrowserCostCents

      if (costIncreased) {
        const costStmt = buildOrgCostDeltaStatement(db, {
          orgId,
          sessionId: s.id,
          observedProxyCents: s.currentProxyCents,
          observedBrowserCents: s.currentBrowserCents,
          now,
        })
        if (costStmt) {
          costDeltaStatements.push(costStmt)
        }
        // Only update watermarks for active sessions (already-stopped rows are deleted below).
        // Active sessions queued for kill still get their watermark saved in case stopBrowser fails.
        if (s.isActive) {
          watermarkStatements.push(
            buildSessionWatermarkStatement(db, {
              sessionId: s.id,
              observedProxyCents: s.currentProxyCents,
              observedBrowserCents: s.currentBrowserCents,
            }),
          )
        }
      }
    }

    const estimatedProxySpend = periodRolledOver
      ? entry.proxyDeltaCents
      : entry.proxySpendCents + entry.proxyDeltaCents
    const estimatedBrowserSpend = periodRolledOver
      ? entry.browserDeltaCents
      : entry.browserSpendCents + entry.browserDeltaCents

    const shouldKillOrg = !entry.hasActiveSubscription
      || estimatedProxySpend >= entry.proxyBudgetCents
      || estimatedBrowserSpend >= entry.browserBudgetCents

    if (shouldKillOrg) {
      for (const s of entry.sessions) {
        if (s.isActive) {
          sessionsToKill.push({
            id: s.id,
            buSessionId: s.buSessionId,
            orgId,
            currentProxyCents: s.currentProxyCents,
            currentBrowserCents: s.currentBrowserCents,
          })
        }
      }
    }
  }

  const deleteStatements: BatchStatement[] = chunkIds(deadSessionIds, 90).map((chunk) =>
    db.delete(schema.cloudSession).where(orm.inArray(schema.cloudSession.id, chunk)),
  )

  // 5. Execute all cost/cleanup D1 writes in 1 batch call (0 writes when idle).
  await runBatchIfNotEmpty(db, [
    ...rolloverStatements,
    ...costDeltaStatements,
    ...watermarkStatements,
    ...deleteStatements,
  ])

  // 6. Terminate active VMs for unsubscribed or over-budget orgs. Only delete
  //    rows confirmed stopped (or 404/400) so transient failures retry next tick.
  if (sessionsToKill.length === 0) return

  const killOutcomes = await Promise.all(
    sessionsToKill.map(async (target) => ({
      target,
      outcome: await stopAndConfirmSession(bu, target.buSessionId),
    })),
  )

  const postKillNow = Date.now()
  const postKillCostStatements: BatchStatement[] = []
  const confirmedDeleteIds: string[] = []

  for (const { target, outcome } of killOutcomes) {
    if (!outcome.confirmed) continue
    confirmedDeleteIds.push(target.id)
    if (outcome.stoppedVm) {
      const stoppedProxyCents = parseCostToCents(outcome.stoppedVm.proxyCost)
      const stoppedBrowserCents = parseCostToCents(outcome.stoppedVm.browserCost)
      if (
        stoppedProxyCents > target.currentProxyCents
        || stoppedBrowserCents > target.currentBrowserCents
      ) {
        const costStmt = buildOrgCostDeltaStatement(db, {
          orgId: target.orgId,
          sessionId: target.id,
          observedProxyCents: stoppedProxyCents,
          observedBrowserCents: stoppedBrowserCents,
          now: postKillNow,
        })
        if (costStmt) {
          postKillCostStatements.push(costStmt)
        }
      }
    }
  }

  const postKillStatements: BatchStatement[] = [
    ...postKillCostStatements,
    ...chunkIds(confirmedDeleteIds, 90).map((chunk) =>
      db.delete(schema.cloudSession).where(orm.inArray(schema.cloudSession.id, chunk)),
    ),
  ]

  await runBatchIfNotEmpty(db, postKillStatements)
}
