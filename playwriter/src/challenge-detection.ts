/**
 * Bot challenge and block pages, told by what any such page shares, never by a vendor's name or markers.
 *
 * After an execute call navigates a page, the executor reads a few properties of it:
 * - the HTTP status of its document: a site that refuses or holds a visit answers 403, 429 or 503;
 * - how much text it has: a challenge or block page is short, an article about bots is not;
 * - a visible frame from another site on it: the verification widget a person has to answer;
 * - whether it runs scripts and has fields of its own.
 *
 * Kinds:
 * - `non-interactive`: a refused, short page that runs scripts and has no widget: a check the browser clears by
 *   itself. The executor waits for it, within the execute timeout.
 * - `interactive`: a refused, short page with a widget from another site: only a person should answer it.
 * - `block`: a refused, short page without scripts or a widget: the site turned the visit away.
 *
 * Detection is conservative: a page answered with 200 is never a challenge, so a login form with an embedded
 * captcha or an article that mentions bots is left alone. A miss costs an agent turn, a false positive a wait.
 */

import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from '@xmorse/playwright-core'
import { evaluateInPlaywriterWorld } from './cdp-session.js'

export type ChallengeKind = 'non-interactive' | 'interactive' | 'block'

export type ChallengeDetection = {
  kind: ChallengeKind
  /** What it was told by, for logs and the agent ("status 403, a frame from verify.example.net"). */
  signal: string
}

/** What the probe reads from the page. Every field is bounded by the probe. */
export type ChallengeProbe = {
  url: string
  title: string
  /** The HTTP status of the page's document, 0 when unknown. */
  status: number
  /** Full innerText length, to tell short pages from long ones. */
  textLength: number
  /** Hosts of visible frames (50 px or more each way) from another site. */
  widgets: string[]
  /** Script elements on the page. */
  scripts: number
  /** Text fields and selects of the page's own. */
  fields: number
}

/** Runs in the page as a stringified function, so it must be self-contained. Read-only: it never changes the DOM. */
export const probePageScript = () => {
  const body = document.body
  const text = body ? (body.innerText ?? '') : ''
  const scope = globalThis as any
  const location = scope.location
  const navigation = scope.performance.getEntriesByType('navigation')[0] as { responseStatus?: number } | undefined
  const ccSldRe =
    /^(?:ac|asn|biz|co|com|ed|edu|firm|gen|go|gob|gouv|gov|govt|gr|id|idv|ind|info|k12|lg|ltd|me|med|mi|mil|muni|ne|net|nic|nom|or|org|pe|per|plc|pro|re|res|sch|school|sld|tur|web)$/
  const site = (hostname: string) => {
    const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    if (!clean || clean.includes(':')) return clean
    const parts = clean.split('.')
    if (parts.length < 2) return clean
    const tld = parts[parts.length - 1]!
    if (/^\d+$/.test(tld)) return clean
    const sld = parts[parts.length - 2]!
    const isCcSld = /^[a-z]{2}$/.test(tld) && parts.length >= 3 && ccSldRe.test(sld)
    return parts.slice(isCcSld ? -3 : -2).join('.')
  }
  const pageSite = site(location.hostname)
  const widgets: string[] = []
  for (const frame of Array.from(document.querySelectorAll('iframe')) as any[]) {
    const rect = frame.getBoundingClientRect()
    if (rect.width < 50 || rect.height < 50) continue
    let host = ''
    try {
      host = new URL(frame.src, location.href).hostname
    } catch {}
    if (host && site(host) !== pageSite) widgets.push(host)
  }
  return {
    title: document.title.slice(0, 300),
    status: typeof navigation?.responseStatus === 'number' ? navigation.responseStatus : 0,
    textLength: text.length,
    widgets: widgets.slice(0, 5),
    scripts: document.scripts.length,
    fields: document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), textarea, select').length,
  }
}

const SHORT_PAGE_CHARS = 1_500
/** Answers of a site that refuses or holds a visit: forbidden, too many requests, unavailable. */
const REFUSED_STATUSES = new Set([403, 429, 503])

/** Classify a probed page, or undefined when it does not look like a challenge or block page. */
export function classifyChallenge(probe: ChallengeProbe): ChallengeDetection | undefined {
  if (!REFUSED_STATUSES.has(probe.status) || probe.textLength >= SHORT_PAGE_CHARS) return undefined
  if (probe.widgets.length) {
    return { kind: 'interactive', signal: `status ${probe.status}, a frame from ${probe.widgets[0]}` }
  }
  if (probe.scripts > 0 && probe.fields === 0) {
    return { kind: 'non-interactive', signal: `status ${probe.status}, a short page that runs scripts` }
  }
  return { kind: 'block', signal: `status ${probe.status}` }
}

export type ChallengeOutcome = ChallengeDetection & {
  /** cleared: the interstitial went away while the executor waited; blocked: it is still there. */
  status: 'cleared' | 'blocked'
  url: string
  waitedMs: number
}

export const PROBE_TIMEOUT_MS = 2_000
const POLL_MS = 1_000
/** Upper bound for waiting on a non-interactive check, like browse. The execute timeout can cut it shorter. */
export const MAX_CHALLENGE_WAIT_MS = 15_000

/** Reads the page, bounded by `deadline` (a page with an open dialog or a busy main thread never answers). */
async function probePage({
  page,
  deadline,
  signal,
}: {
  page: Page
  deadline: number
  signal?: AbortSignal
}): Promise<ChallengeProbe | undefined> {
  const budget = Math.min(PROBE_TIMEOUT_MS, deadline - Date.now())
  if (budget <= 0 || signal?.aborted) throw new Error('No time left for the challenge probe')
  if (page.isClosed()) return undefined
  if (!/^https?:/i.test(page.url())) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('Challenge probe stopped'))
    timer = setTimeout(onAbort, budget)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  // Isolated world, like browse with Patchright: page scripts cannot see the probe's DOM calls.
  const expression = `(${probePageScript.toString()})()`
  const probe = evaluateInPlaywriterWorld<ReturnType<typeof probePageScript>>({ page, expression })
  const probed = await Promise.race([probe, stopped]).finally(() => {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  })
  return { ...probed, url: page.url() }
}

/**
 * Classify the page and wait out a non-interactive check until `deadline` (epoch ms). Every probe ends by the
 * deadline too. Undefined when there is no challenge or no time to look.
 */
export async function detectChallenge({
  page,
  deadline,
  signal,
}: {
  page: Page
  deadline: number
  signal?: AbortSignal
}): Promise<ChallengeOutcome | undefined> {
  const first = await probePage({ page, deadline, signal }).catch(() => undefined)
  const detected = first && classifyChallenge(first)
  if (!first || !detected) return undefined
  const started = Date.now()
  let current = detected
  let url = first.url
  while (current.kind === 'non-interactive' && Date.now() < deadline && !signal?.aborted) {
    const aborted = await delay(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), undefined, { signal }).then(
      () => false,
      () => true,
    )
    if (aborted || page.isClosed() || Date.now() >= deadline) break
    // A probe that fails or times out mid-navigation (the check often clears by navigating) counts as still waiting.
    const probe = await probePage({ page, deadline, signal }).catch(() => null)
    if (probe === null) continue
    const next = probe && classifyChallenge(probe)
    if (!next) {
      return { ...current, status: 'cleared', url: probe?.url ?? url, waitedMs: Date.now() - started }
    }
    url = probe.url
    current = next
  }
  return { ...current, status: 'blocked', url, waitedMs: current.kind === 'non-interactive' ? Date.now() - started : 0 }
}

/** Warning for the agent, or undefined when the check cleared. Playwriter drives the user's own Chrome, so
 * interactive challenges go to the user, who can solve them in the tab. */
export function challengeWarning(outcome: ChallengeOutcome): string | undefined {
  if (outcome.status === 'cleared') return undefined
  const where = (() => {
    try {
      return new URL(outcome.url).origin
    } catch {
      return outcome.url
    }
  })()
  if (outcome.kind === 'block') {
    return (
      `Blocked: ${where} refused the visit (${outcome.signal}). ` +
      `Do not retry or reload in a loop, which makes the block worse for the user's IP and account. Stop and tell the user.`
    )
  }
  if (outcome.kind === 'non-interactive') {
    return (
      `Bot check on ${where}: the page is still checking the browser after ${Math.round(outcome.waitedMs / 1000)} s (${outcome.signal}). ` +
      `Do not reload. Wait for it in the next execute (e.g. await page.waitForTimeout(5000)); if it stays, ask the user to solve it in the tab.`
    )
  }
  return (
    `Bot challenge on ${where}: a verification for a person (${outcome.signal}). ` +
    `Do not reload, retry or try to solve it yourself. Ask the user to solve it in the browser tab, then continue.`
  )
}
