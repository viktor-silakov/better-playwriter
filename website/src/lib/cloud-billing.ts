// Shared cloud browser billing & D1 batch statement builders used by
// /api/cloud/* routes and the every-minute scheduled budget enforcer.

import * as orm from 'drizzle-orm'
import * as schema from 'db/schema'
import type { getDb } from '../db.ts'

export type WebsiteDb = ReturnType<typeof getDb>
export type BatchStatement = Parameters<WebsiteDb['batch']>[0][number]

export const PENDING_PREFIX = 'pending-'
/** Placeholder rows older than 2 minutes are considered stale (VM creation
 *  should complete in under 60s). Fresh ones count as occupied slots. */
export const PENDING_STALE_MS = 2 * 60_000

export function isPendingSessionId(browserUseSessionId: string): boolean {
  return browserUseSessionId.startsWith(PENDING_PREFIX)
}

/** Parse Browser Use cost string (e.g. "0.05") to non-negative integer cents. */
export function parseCostToCents(cost: string | null | undefined): number {
  if (!cost) return 0
  const parsed = parseFloat(cost)
  if (Number.isNaN(parsed) || parsed <= 0) return 0
  return Math.round(parsed * 100)
}

/** Execute a non-empty list of Drizzle D1 statements in a single D1 round trip. */
export async function runBatchIfNotEmpty(db: WebsiteDb, statements: BatchStatement[]): Promise<void> {
  if (statements.length === 0) return
  await db.batch(statements as [BatchStatement, ...BatchStatement[]])
}

/** Deduplicate IDs and split into chunks of at most `chunkSize` (default 90)
 *  so Drizzle `inArray(...)` statements stay under Cloudflare D1's 100 bound
 *  parameter limit per SQL statement. Returns `[]` for empty input. */
export function chunkIds(ids: readonly string[], chunkSize = 90): string[][] {
  if (ids.length === 0) return []
  const size = Number.isFinite(chunkSize) && chunkSize >= 1 ? Math.floor(chunkSize) : 90
  const unique = [...new Set(ids)]
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += size) {
    chunks.push(unique.slice(i, i + size))
  }
  return chunks
}

/** Race-safe billing period rollover statement.
 *  Resets org spend counters to 0 only if `spend_period_start` has not already
 *  been advanced to `subscriptionPeriodStart` by a concurrent request/cron tick. */
export function buildPeriodRolloverStatement(
  db: WebsiteDb,
  {
    orgId,
    subscriptionPeriodStart,
    now = Date.now(),
  }: {
    orgId: string
    subscriptionPeriodStart: number
    now?: number
  },
): BatchStatement {
  return db
    .update(schema.org)
    .set({
      proxySpendCents: 0,
      browserSpendCents: 0,
      spendPeriodStart: subscriptionPeriodStart,
      updatedAt: now,
    })
    .where(
      orm.and(
        orm.eq(schema.org.id, orgId),
        orm.or(
          orm.isNull(schema.org.spendPeriodStart),
          orm.ne(schema.org.spendPeriodStart, subscriptionPeriodStart),
        ),
      ),
    )
}

/** Conditional in-transaction org spend increment for one cloud_session row.
 *  Computes `MAX(0, observed - cloud_session.last_*_cost_cents)` directly from
 *  the live SQLite row inside `db.batch()`, gated on `EXISTS (...)`.
 *
 *  IMPORTANT: Place all `buildOrgCostDeltaStatement` items BEFORE any
 *  `buildWatermarkAdvanceStatement` or `DELETE FROM cloud_session` statements
 *  for the same session inside `db.batch()`, so the SQLite subquery reads the
 *  pre-update watermark and concurrent callers see either the advanced
 *  watermark or a deleted row (charging +0 on retry/overlap). */
export function buildOrgCostDeltaStatement(
  db: WebsiteDb,
  {
    orgId,
    sessionId,
    observedProxyCents,
    observedBrowserCents,
    now = Date.now(),
  }: {
    orgId: string
    sessionId: string
    observedProxyCents: number
    observedBrowserCents: number
    now?: number
  },
): BatchStatement | null {
  if (observedProxyCents <= 0 && observedBrowserCents <= 0) {
    return null
  }
  return db
    .update(schema.org)
    .set({
      proxySpendCents: orm.sql`${schema.org.proxySpendCents} + COALESCE((SELECT MAX(0, ${observedProxyCents} - ${schema.cloudSession.lastProxyCostCents}) FROM ${schema.cloudSession} WHERE ${schema.cloudSession.id} = ${sessionId}), 0)`,
      browserSpendCents: orm.sql`${schema.org.browserSpendCents} + COALESCE((SELECT MAX(0, ${observedBrowserCents} - ${schema.cloudSession.lastBrowserCostCents}) FROM ${schema.cloudSession} WHERE ${schema.cloudSession.id} = ${sessionId}), 0)`,
      updatedAt: now,
    })
    .where(
      orm.and(
        orm.eq(schema.org.id, orgId),
        orm.sql`EXISTS (SELECT 1 FROM ${schema.cloudSession} WHERE ${schema.cloudSession.id} = ${sessionId} AND (${observedProxyCents} > ${schema.cloudSession.lastProxyCostCents} OR ${observedBrowserCents} > ${schema.cloudSession.lastBrowserCostCents}))`,
      ),
    )
}

/** Monotonic watermark update for an active cloud_session row.
 *  Uses `MAX(last_*_cost_cents, observed)` so out-of-order cron observations
 *  can never move a session's cost baseline backwards. */
export function buildSessionWatermarkStatement(
  db: WebsiteDb,
  {
    sessionId,
    observedProxyCents,
    observedBrowserCents,
  }: {
    sessionId: string
    observedProxyCents: number
    observedBrowserCents: number
  },
): BatchStatement {
  return db
    .update(schema.cloudSession)
    .set({
      lastProxyCostCents: orm.sql`MAX(${schema.cloudSession.lastProxyCostCents}, ${observedProxyCents})`,
      lastBrowserCostCents: orm.sql`MAX(${schema.cloudSession.lastBrowserCostCents}, ${observedBrowserCents})`,
    })
    .where(orm.eq(schema.cloudSession.id, sessionId))
}

/** Order candidate slot indices 1..maxSessions with currently unoccupied slots
 *  first so `claimSlot` claims a free slot in 1 D1 round trip in the common
 *  case, while still falling back to remaining indices if a slot just freed. */
export function orderCandidateSlots(maxSessions: number, occupiedSlots: ReadonlySet<number>): number[] {
  const free: number[] = []
  const busy: number[] = []
  for (let slotIndex = 1; slotIndex <= maxSessions; slotIndex++) {
    if (occupiedSlots.has(slotIndex)) {
      busy.push(slotIndex)
    } else {
      free.push(slotIndex)
    }
  }
  return [...free, ...busy]
}
