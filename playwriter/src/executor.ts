import {
  diagnosticFailure, observeToolMethods, toolHelpers, toolTiming,
  type DiagnosticRecorder, type DiagnosticOutcome, type ExecuteTerminalStage, type BrowserAction,
} from './local-diagnostics.js'
import { readEnv, getRelayPort } from './runtime-config.js'
import type { ExecutionFailureOutcome } from './execution-runs.js'
/**
 * PlaywrightExecutor - Manages browser connection and code execution per session.
 * Used by both MCP and CLI to execute Playwright code with persistent state.
 */

import type { Page, Frame, Browser, BrowserContext, Locator, FrameLocator, ElementHandle } from '@xmorse/playwright-core'
import { evaluateIsolated, getChromium } from './playwright-import.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import util from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { setImmediate as nextTurn } from 'node:timers/promises'
import * as acorn from 'acorn'
import { createSmartDiff } from './diff-utils.js'
import { getCdpUrl, parseRelayHost, sleep } from './utils.js'
import type { TabGroupColor } from './protocol.js'
import { isRemoteExtensionKey } from './relay-state.js'
import { REMOTE_EXTENSION_NOT_CONNECTED_ERROR } from './remote-control.js'
import { EXTENSION_NOT_CONNECTED_ERROR, getExtensionOutdatedWarning } from './relay-client.js'
import { waitForPageLoad, WaitForPageLoadOptions, WaitForPageLoadResult } from './wait-for-page-load.js'
import { getLatestRequests, getNetworkActivity, observeRequests, type RecentRequestsOptions } from './network-requests.js'
import { ICDPSession, getCDPSessionForPage } from './cdp-session.js'
import { MAX_EXECUTE_OUTPUT_LENGTH, boundExecuteOutput } from './execute-output.js'
import type { Protocol } from './cdp-types.js'
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js'
import { Debugger } from './debugger.js'
import { Editor } from './editor.js'
import { getStylesForLocator, formatStylesAsText, type StylesResult } from './styles.js'
import { getReactSource, getReactComponentInfo, type ReactSourceLocation } from './react-source.js'
import { ScopedFS } from './scoped-fs.js'
import { SANDBOX_FILENAME, describeThrown, runAsFaultOwner, trimStackForAgent } from './process-guard.js'
import {
  screenshotWithAccessibilityLabels,
  getAriaSnapshot,
  resolveSnapshotReference,
  resizeImageForAgent,
  type ScreenshotResult,
  type SnapshotFormat,
  type SnapshotMode,
  type SnapshotReference,
  NAVIGATION_RACE_ERROR,
} from './aria-snapshot.js'
export type { SnapshotFormat }
import { getCleanHTML, type GetCleanHTMLOptions } from './clean-html.js'
import { ACTION_METHODS, installMissingControlStop, installPageActionNotice, notifyAction, releaseMouse, scriptActions, scriptSignal, trackRequests } from './missing-control.js'
import { getPageMarkdown, type GetPageMarkdownOptions } from './page-markdown.js'
import { createRecordingApi, type CaptureTargetOptions } from './screen-recording.js'
import type { createStreamApi, StartStreamOptions } from './screen-stream.js'
import { createDemoVideo } from './ffmpeg.js'
import { type GhostCursorClientOptions } from './ghost-cursor.js'
import { GhostCursorController } from './ghost-cursor-controller.js'
import { clearHandoff, handoff, waitForHandoff, type HandoffOptions, type WaitForHandoffOptions } from './handoff.js'
import { challengeWarning, detectChallenge, MAX_CHALLENGE_WAIT_MS, PROBE_TIMEOUT_MS } from './challenge-detection.js'
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const require = createRequire(import.meta.url)

/**
 * Check if a path looks like a Windows absolute path (e.g. C:\Users or D:/foo).
 * Works on any platform — uses a regex instead of path.isAbsolute() which is
 * platform-dependent.
 */
export function isWindowsAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(p)
}

/**
 * On POSIX, attempt to translate a Windows absolute path to its WSL mount equivalent.
 * E.g. C:\Users\me\project → /mnt/c/Users/me/project.
 * Returns null if the current platform is Windows (no translation needed),
 * if the path isn't a Windows path, or if the WSL mount point doesn't exist.
 */
export function tryTranslateWindowsPathToWSL(windowsPath: string): string | null {
  if (process.platform === 'win32') {
    return null
  }
  if (!isWindowsAbsolutePath(windowsPath)) {
    return null
  }
  const driveLetter = windowsPath[0].toLowerCase()
  const mountPoint = `/mnt/${driveLetter}`
  if (!fs.existsSync(mountPoint)) {
    return null
  }
  // Strip drive letter + colon, normalize backslashes to forward slashes
  const relativePart = windowsPath.slice(2).replace(/\\/g, '/')
  return path.posix.join(mountPoint, relativePart)
}

/**
 * Resolve a session cwd that may have come from a different OS.
 * Returns { cwd, warning } where cwd is the resolved absolute path (or null
 * if unusable) and warning is a user-facing message if translation was needed
 * or the path was rejected.
 */
export function resolveSessionCwd(rawCwd: string | undefined): { cwd: string | null; warning: string | null } {
  if (!rawCwd) {
    return { cwd: null, warning: null }
  }

  // If the path is already absolute on this platform, use it directly
  if (path.isAbsolute(rawCwd)) {
    return { cwd: path.resolve(rawCwd), warning: null }
  }

  // On POSIX receiving a Windows path: try WSL translation
  if (isWindowsAbsolutePath(rawCwd)) {
    const translated = tryTranslateWindowsPathToWSL(rawCwd)
    if (translated) {
      return {
        cwd: translated,
        warning: `CLI cwd '${rawCwd}' is a Windows path. Translated to WSL mount: ${translated}`,
      }
    }
    return {
      cwd: null,
      warning: `CLI cwd '${rawCwd}' is a Windows path but no WSL mount found at /mnt/${rawCwd[0].toLowerCase()}. Session fs will be scoped to /tmp only.`,
    }
  }

  // Path is relative on this platform and not a Windows path — shouldn't happen
  // in normal usage but guard against mangled paths
  return {
    cwd: null,
    warning: `CLI cwd '${rawCwd}' is not an absolute path on this platform. Session fs will be scoped to /tmp only.`,
  }
}

export class CodeExecutionTimeoutError extends Error {
  constructor(timeout: number) {
    super(
      `Code execution timed out after ${timeout}ms and was aborted: its running and later Playwright calls fail and \`signal\` is aborted. ` +
        `Check the page before retrying. A slow page needs a higher limit: --timeout <ms> on the CLI, the timeout argument in MCP.`,
    )
    this.name = 'CodeExecutionTimeoutError'
  }
}

export class ExecuteCancelledError extends Error {
  constructor() {
    super('Code execution was cancelled. Running and later Playwright calls fail. Check the page before retrying.')
    this.name = 'ExecuteCancelledError'
  }
}

const usefulGlobals = {
  URL,
  URLSearchParams,
  fetch,
  Buffer,
  TextEncoder,
  TextDecoder,
  crypto,
  AbortController,
  AbortSignal,
  structuredClone,
  process,
} as const

/**
 * Parse code and check if it's a single expression that should be auto-returned.
 * Returns the exact expression source (without trailing semicolon) using AST
 * node offsets, or null if the code should not be auto-wrapped. See #58.
 */
export function getAutoReturnExpression(code: string): string | null {
  try {
    const ast = acorn.parse(code, {
      ecmaVersion: 'latest',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      sourceType: 'script',
    })

    // Must be exactly one statement
    if (ast.body.length !== 1) {
      return null
    }

    const stmt = ast.body[0]

    // If it's already a return statement, don't auto-wrap
    if (stmt.type === 'ReturnStatement') {
      return null
    }

    // Must be an ExpressionStatement
    if (stmt.type !== 'ExpressionStatement') {
      return null
    }

    // Don't auto-return side-effect expressions
    const expr = stmt.expression
    if (
      expr.type === 'AssignmentExpression' ||
      expr.type === 'UpdateExpression' ||
      (expr.type === 'UnaryExpression' && expr.operator === 'delete')
    ) {
      return null
    }

    // Don't auto-return sequence expressions that contain assignments
    if (expr.type === 'SequenceExpression') {
      const hasAssignment = expr.expressions.some((e) => e.type === 'AssignmentExpression')
      if (hasAssignment) {
        return null
      }
    }

    // Use the expression node's start/end offsets to extract just the expression
    // source, excluding any trailing semicolon. This is more robust than regex.
    return code.slice(expr.start, expr.end)
  } catch {
    // Parse failed, don't auto-return
    return null
  }
}

/** Backward-compatible helper: returns true if code should be auto-wrapped. */
export function shouldAutoReturn(code: string): boolean {
  return getAutoReturnExpression(code) !== null
}

const GET_PAGE_HINT =
  "Get a page from context instead: reuse one with `context.pages().findLast((p) => p.url().includes('example.com'))` (last = most recently opened), or create one with `const page = await context.newPage()`. Store it in `state.page` to reuse it across calls."

export const PAGE_GLOBAL_REMOVED_ERROR = `The global \`page\` was removed. ${GET_PAGE_HINT}`

export function missingPageError(helper: string): Error {
  return new Error(`${helper} requires an explicit page, e.g. ${helper}({ page: state.page }). ${GET_PAGE_HINT}`)
}

function pageFromFrame(
  frame?: { page?: () => Page | null; owner?: () => { page(): Page } },
): Page | undefined {
  if (!frame) return undefined
  if (typeof frame.page === 'function') {
    return frame.page() ?? undefined
  }
  if (typeof frame.owner === 'function') {
    return frame.owner().page()
  }
  return undefined
}

/** The sandbox has no default page: helpers need a page, or a locator/frame that owns one. */
export function resolveSandboxPage(options: {
  helper: string
  page?: Page
  locator?: { page(): Page }
  frame?: { page?: () => Page | null; owner?: () => { page(): Page } }
}): Page {
  if (options.locator && typeof options.locator.page !== 'function') {
    // An ElementHandle from elementForRef, or a string: neither can scope a helper.
    throw new Error(
      `${options.helper}: locator must be a Playwright Locator such as page.getByRole('main'), not an element handle or a string. ` +
        `For a snapshot ref, read it with getCleanHTML({ ref, page }) or scope by role and name.`,
    )
  }
  const resolved = options.locator?.page() ?? pageFromFrame(options.frame) ?? options.page
  if (!resolved) {
    throw missingPageError(options.helper)
  }
  return resolved
}

/**
 * Wraps user code in an async IIFE for vm execution.
 * Uses AST node offsets to extract the expression without trailing semicolons,
 * avoiding SyntaxError when embedding inside `return await (...)`. See #58.
 */
export function wrapCode(code: string): string {
  const expr = getAutoReturnExpression(code)
  if (expr !== null) {
    return `(async () => { return await (${expr}) })()`
  }
  return `(async () => { ${code} })()`
}

const MAX_LOGS_PER_PAGE = 5000

const ALLOWED_MODULES = new Set([
  'path',
  'node:path',
  'url',
  'node:url',
  'querystring',
  'node:querystring',
  'punycode',
  'node:punycode',
  'crypto',
  'node:crypto',
  'buffer',
  'node:buffer',
  'string_decoder',
  'node:string_decoder',
  'util',
  'node:util',
  'assert',
  'node:assert',
  'events',
  'node:events',
  'timers',
  'node:timers',
  'stream',
  'node:stream',
  'zlib',
  'node:zlib',
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
  'os',
  'node:os',
  'fs',
  'node:fs',
])

export interface ExecuteScreenshot {
  path: string
  base64: string
  mimeType: 'image/png'
  snapshot: string
  labelCount: number
}

type ExecutionDiagnostics = {
  record: DiagnosticRecorder
  failed(outcome: DiagnosticOutcome, terminalStage?: ExecuteTerminalStage, action?: BrowserAction): void
}

export interface ExecuteResult {
  text: string
  images: Array<{ data: string; mimeType: string }>
  screenshots: ExecuteScreenshot[]
  isError: boolean
  executionOutcome?: ExecutionFailureOutcome
}

interface OutputEvent {
  id: number
  type: 'warning' | 'page-error'
  message: string
  /** Arrived while no call was running, so it belongs to a call that already returned. */
  late?: boolean
  /** A page error thrown while its page was still loading: the page's own start-up, not the agent's doing. */
  loading?: boolean
}

interface OutputScope {
  cursor: number
}

interface PageSnapshotReferences {
  byRef: Map<string, SnapshotReference>
  byFrame: Map<Frame, { documentId: string; ids: Map<number, string> }>
}

export interface ExecutorLogger {
  log(...args: any[]): void
  error(...args: any[]): void
}

export interface CdpConfig {
  host?: string
  port?: number
  token?: string
  extensionId?: string | null
  /** Direct CDP WebSocket URL — bypasses relay + extension, connects straight to Chrome */
  directCdpUrl?: string
  /** Launch a headless Chrome via chromium.launch() instead of connecting to an existing one.
   *  Uses direct Playwright browser management, no extension or relay CDP routing needed. */
  headless?: boolean
  /** CLI session id — sent as ?session= on the /cdp URL so the relay can map the client to its session */
  sessionId?: string
  /** Tab group title for this session (extension and remote-control modes) */
  tabGroup?: string
  /** Explicit tab group color (extension and remote-control modes) */
  tabGroupColor?: TabGroupColor
}

export interface SessionMetadata {
  extensionId: string | null
  browser: string | null
  profile: { email: string; id: string; label?: string } | null
}

export interface SessionInfo {
  id: string
  idleMs: number
  stateKeys: string[]
  extensionId: string | null
  browser: string | null
  profile: { email: string; id: string; label?: string } | null
  cwd: string | null
  /** Explicit tab group title, null when the mode supplies its default */
  tabGroup: string | null
  /** Explicit tab group color, null when derived from the title hash */
  tabGroupColor: TabGroupColor | null
  /** Connected with Patchright instead of Playwright */
  patchright: boolean
}

export interface ExecutorOptions {
  cdpConfig: CdpConfig
  sessionMetadata?: SessionMetadata
  logger?: ExecutorLogger
  /** Working directory for scoped fs access */
  cwd?: string
  /** Connect with Patchright instead of Playwright. The relay also humanizes this connection's input. */
  patchright?: boolean
}

function isRegExp(value: any): value is RegExp {
  return (
    typeof value === 'object' && value !== null && typeof value.test === 'function' && typeof value.exec === 'function'
  )
}

// Console argument as text, like DevTools shows it: primitives by value, objects by description.
function describeRemoteObject(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) {
    return arg.unserializableValue
  }
  if (arg.type === 'object' || arg.type === 'function') {
    return arg.subtype === 'null' ? 'null' : (arg.description ?? arg.type)
  }
  return String(arg.value)
}

/**
 * Text for an exception that is a plain object (`throw { code: 42 }`), built from Chrome's preview of its
 * properties. Chrome describes such an object only by its class name, so the page error read "Object".
 */
export function describeThrownObject(exception: Protocol.Runtime.RemoteObject | undefined): string | undefined {
  if (exception?.type !== 'object' || exception.subtype === 'error' || !exception.preview?.properties.length) {
    return undefined
  }
  const properties = exception.preview.properties.map((property) => {
    const value = property.type === 'string' ? JSON.stringify(property.value ?? '') : (property.value ?? property.type)
    return `${property.name}: ${value}`
  })
  if (exception.preview.overflow) {
    properties.push('…')
  }
  return `${exception.description ?? 'Object'} { ${properties.join(', ')} }`
}

const UNCAUGHT_PREFIX = /^Uncaught (?:\(in promise\) )?/

/**
 * Playwright reads an exception as "Name: message", split at the first colon, and drops the character after
 * it. When that character was not a space the message lost its first letter: a promise rejected with
 * "Helper:create failed" showed "reate failed". The stack still starts with the whole text.
 */
export function restoreCutMessage(error: { name: string; message: string; stack?: string }): string | undefined {
  if (!error.stack) {
    return undefined
  }
  const lines = error.stack.split('\n')
  const end = lines.findIndex((line) => line.startsWith('    at'))
  const head = (end === -1 ? lines : lines.slice(0, end)).join('\n')
  const cut = head.startsWith(`${error.name}:`) && head[error.name.length + 1] !== ' ' && head.slice(error.name.length + 2) === error.message
  return cut ? head.replace(UNCAUGHT_PREFIX, '') : undefined
}

/** How long a page error that may be a thrown plain object waits for Chrome's preview of that object. */
const THROWN_OBJECT_PREVIEW_WAIT_MS = 50

function isPromise(value: any): value is Promise<unknown> {
  return typeof value === 'object' && value !== null && typeof value.then === 'function'
}

/**
 * Duck-type check for a Playwright ChannelOwner (Response, Page, Browser,
 * Request, Frame, BrowserContext, etc.). Used to skip auto-printing these
 * objects from the REPL — they're meant for programmatic use, and dumping
 * them risks leaking internal fields. Users can still `console.log(obj)` to
 * inspect them via the safe handler in playwright-core. See issue #82.
 */
export function isPlaywrightChannelOwner(value: any): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value._type === 'string' &&
    typeof value._guid === 'string' &&
    value._connection !== undefined
  )
}

export { MAX_EXECUTE_OUTPUT_LENGTH, boundExecuteOutput }

const INSPECT_OPTIONS: util.InspectOptions = {
  depth: 4,
  colors: false,
  maxArrayLength: 100,
  maxStringLength: 4000,
  breakLength: 80,
}

const CALL_LOG_MAX_LINES = 14
const CALL_LOG_MAX_LINE_CHARS = 220

/**
 * Playwright's call log repeats the same retry lines and quotes the covering element's whole text each time.
 * Keep each distinct line once, cut long ones, and say how many were dropped.
 */
export function shortenCallLog(text: string): string {
  const start = text.indexOf('Call log:')
  if (start === -1) {
    return text
  }
  const lines = text.slice(start).split('\n')
  const seen = new Set<string>()
  const kept: string[] = [lines[0]]
  let dropped = 0
  let end = lines.length
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    // The log is an indented list. The first line outside it ends the log.
    if (line.trim() && !/^\s+/.test(line)) {
      end = i
      break
    }
    if (!line.trim()) {
      continue
    }
    const key = line.trim().replace(/^\d+ × /, '').replace(/\d+ms/g, 'Nms')
    if (seen.has(key) || kept.length > CALL_LOG_MAX_LINES) {
      dropped += 1
      continue
    }
    seen.add(key)
    // An element is quoted with its attributes: a title or a src can hold page content and ids.
    const masked = line.replace(/(\s[\w:-]+=")[^"]{24,}"/g, '$1…"')
    kept.push(masked.length > CALL_LOG_MAX_LINE_CHARS ? `${masked.slice(0, CALL_LOG_MAX_LINE_CHARS)}…` : masked)
  }
  if (dropped > 0) {
    kept.push(`  [${dropped} repeated or further call log lines left out]`)
  }
  const rest = lines.slice(end).join('\n')
  return text.slice(0, start) + kept.join('\n') + (rest ? `\n${rest}` : '')
}

export function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  const text = util.inspect(value, INSPECT_OPTIONS)
  // util.inspect cuts a long string inside an object and says only how many characters went missing.
  return /\.\.\. \d+ more characters?/.test(text)
    ? `${text}\n[A long string inside this value was cut. Return that string by itself to get all of it.]`
    : text
}

/** Format captured console calls, folding identical consecutive lines into `(xN)`. */
/**
 * Below the default execute timeout, so a missing element fails with its own locator error and call log
 * instead of the generic execute timeout. Slow waits pass an explicit timeout.
 */
export const DEFAULT_ACTION_TIMEOUT_MS = 5000
const CLICK_METHODS = new Set(['click', 'dblclick', 'tap'])

/** Actions that send the page trusted pointer or key events. */
// Not fill(): on a range, date or color field Playwright sets the value from a script, with no trusted event.
const INPUT_CHECK_METHODS = new Set(['click', 'dblclick', 'tap', 'press', 'pressSequentially', 'type', 'check', 'uncheck', 'setChecked'])

/** Counts the page's trusted pointer and key events from the first call on; returns the count so far. */
function countTrustedInput(): number {
  const w = globalThis as any
  if (!w.__betterPlaywriterInput) {
    const state = { count: 0 }
    w.__betterPlaywriterInput = state
    for (const type of ['pointerdown', 'mousedown', 'keydown', 'beforeinput', 'input']) {
      w.addEventListener(type, (event: any) => { if (event.isTrusted) state.count++ }, true)
    }
  }
  return w.__betterPlaywriterInput.count
}
/** Whether a mouse move reaches the page: the tool's own probe, not an action of the agent. */
async function inputComesThrough(page: Page): Promise<boolean> {
  const seen = () => evaluateIsolated({ target: page, fn: () => (globalThis as any).__betterPlaywriterMoves ?? 0 }) as Promise<number>
  // A point of the page's own document: a move over an iframe goes to that frame's document.
  const point = (await evaluateIsolated({
    target: page,
    fn: () => {
      const w = globalThis as any
      if (w.__betterPlaywriterMoves === undefined) {
        w.__betterPlaywriterMoves = 0
        w.addEventListener('pointermove', (event: any) => { if (event.isTrusted) w.__betterPlaywriterMoves++ }, true)
      }
      const doc = w.document
      for (const [x, y] of [[4, 4], [w.innerWidth / 2, w.innerHeight / 2], [w.innerWidth - 6, w.innerHeight - 6], [w.innerWidth / 2, 6], [6, w.innerHeight / 2]]) {
        const hit = doc.elementFromPoint(x, y)
        if (hit && !/^(IFRAME|FRAME|FRAMESET|EMBED|OBJECT)$/.test(hit.tagName)) return { x: Math.round(x), y: Math.round(y) }
      }
      return null
    },
  }).catch(() => null)) as { x: number; y: number } | null
  // Frames cover the whole page: nothing to tell from a move.
  if (!point) return true
  const before = await seen().catch(() => -1)
  await scriptActions.exit(async () => {
    await page.mouse.move(point.x, point.y)
    await page.mouse.move(point.x + 2, point.y + 2)
  }).catch(() => {})
  await sleep(100)
  const after = await seen().catch(() => -1)
  return before >= 0 && after > before
}

function readTrustedInput(): number {
  return (globalThis as any).__betterPlaywriterInput?.count ?? -1
}

/** An empty snapshot this soon after a navigation waits for the page's first control. */
const EMPTY_SNAPSHOT_RETRY_WINDOW_MS = 20_000
const EMPTY_SNAPSHOT_WAIT_MS = 8_000

/** An interactive snapshot that leaves out this many lines of text says so. */
const HIDDEN_TEXT_NOTE_MIN = 3
/** At most this many lines of page text: an interactive snapshot shows them in compact mode instead of a note. */
const SMALL_PAGE_TEXT_LINES = 15
/** ...on a page with at most this many controls: a long page keeps the short interactive view. */
const SMALL_PAGE_CONTROLS = 40
/** How long a snapshot waits for a busy mark (aria-busy, a progress bar without a value) to go. */
const SNAPSHOT_BUSY_WAIT_MS = 6000
/** A snapshot this soon after a click waits as long, while a request the page sent is still out. */
const SNAPSHOT_AFTER_CLICK_MS = 3000

/**
 * Bars drawn with CSS: an empty element whose inline width or height is a percent (a progress fill, a meter).
 * The accessibility tree has nothing of them, and agents took screenshots to see how full one was.
 */
async function describeCssBars(page: Page): Promise<string> {
  const bars = (await evaluateIsolated({
    target: page,
    fn: () => {
      const out: string[] = []
      const name = (el: any) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '')
      const walk = (root: any, prefix: string) => {
        for (const el of root.querySelectorAll('[style]') as any) {
          if (out.length >= 4) return
          const size = /(?:^|;)\s*(width|height)\s*:\s*([\d.]+%)/.exec(el.getAttribute('style') || '')
          // A plain box: an input with a percent width (a select's typing box) is a field, not a bar.
          if (!size || !/^(DIV|SPAN|I|B|EM|LI)$/.test(el.tagName) || el.children.length || el.textContent.trim() || el.closest('[role=progressbar],[role=meter],[role=slider],progress,meter')) continue
          // A bar is thin across its length; an empty spacer or a full-page layer is not one.
          const box = el.getBoundingClientRect()
          if (!box.width || !box.height || (size[1] === 'width' ? box.height > 40 : box.width > 40)) continue
          out.push(`${prefix}${name(el)} ${size[1]} ${size[2]}`)
        }
        for (const host of root.querySelectorAll('*') as any) if (host.shadowRoot && out.length < 4) walk(host.shadowRoot, `${prefix}${name(host)} shadow > `)
      }
      walk((globalThis as any).document, '')
      return out
    },
  })) as string[]
  return bars.length ? `[bars drawn with CSS, not in the accessibility tree: ${bars.join(', ')}. The after-actions line reports when one changes.]` : ''
}

/** A busy mark on screen: aria-busy, or a progress bar that has no value yet. */
async function pageShowsBusy(page: Page): Promise<boolean> {
  return Boolean(
    await evaluateIsolated({
      target: page,
      fn: () =>
        // Only what the page itself declares: class names such as "loading" stay on many pages for good.
        [...(globalThis as any).document.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')].some((element: any) => element.getClientRects().length > 0),
    }).catch(() => false),
  )
}

/** Longest wait of an action that has no timeout of its own, whatever the execute timeout. */
export const ACTION_TIMEOUT_CAP_MS = 15000

/** Half of the execute timeout, at most ACTION_TIMEOUT_CAP_MS. */
export function actionTimeoutFor(executeTimeout: number): number {
  // An action that has not found its element in 15 seconds will not find it in 60: a long execute
  // timeout is for long scripts, and one wrong locator should not spend half of it.
  return Math.min(ACTION_TIMEOUT_CAP_MS, Math.max(1000, Math.round(executeTimeout / 2)))
}

/** Longest wait of a navigation that has no timeout of its own, whatever the execute timeout. */
export const NAVIGATION_TIMEOUT_CAP_MS = 60000

/**
 * Three quarters of the execute timeout, from 10 s to 60 s: a slow page (a sign-in redirect, a heavy portal)
 * needs more than 10 s to load, and a call given a longer timeout for it should not still fail its goto at
 * 10 s. A page whose load event never comes (a stalled third-party file) is often usable long before: a long
 * script should not wait minutes for it.
 */
export function navigationTimeoutFor(executeTimeout: number): number {
  return Math.min(NAVIGATION_TIMEOUT_CAP_MS, Math.max(10000, Math.round(executeTimeout * 0.75)))
}

/** A longer execute timeout no longer lengthens an action or a navigation past its cap: say so when a cap cut a wait short. */
export function describeActionCap(message: string, executeTimeout: number): string {
  if (/^(?:page|frame)\.(?:goto|reload|goBack|goForward|waitForURL|waitForLoadState|waitForNavigation):/m.test(message)) {
    const navigationCapped = Math.round(executeTimeout * 0.75) > NAVIGATION_TIMEOUT_CAP_MS
    if (!navigationCapped || !message.includes(`Timeout ${NAVIGATION_TIMEOUT_CAP_MS}ms exceeded`)) return ''
    return `\n\n[HINT: Navigation waits at most ${NAVIGATION_TIMEOUT_CAP_MS / 1000} s, also with a longer execute timeout. The page may already be usable: check it with a snapshot. To wait less, pass waitUntil: 'domcontentloaded'; to wait longer, give this call its own timeout.]`
  }
  const capped = Math.round(executeTimeout / 2) > ACTION_TIMEOUT_CAP_MS
  if (!capped || !message.includes(`Timeout ${ACTION_TIMEOUT_CAP_MS}ms exceeded`)) return ''
  // Below the execute timeout, so the action fails with its own error rather than the whole call's.
  const suggested = Math.floor((executeTimeout * 0.75) / 1000) * 1000
  return `\n\n[HINT: Actions wait at most ${ACTION_TIMEOUT_CAP_MS / 1000} s, also with a longer execute timeout. If the element is only slow to appear, give this action its own timeout: { timeout: ${suggested} }.]`
}

export function formatConsoleLogs({
  logs,
  title = 'Console output',
}: {
  logs: Array<{ method: string; args: unknown[] }>
  title?: string
}): string {
  if (logs.length === 0) {
    return ''
  }
  const folded: Array<{ line: string; count: number }> = []
  for (const { method, args } of logs) {
    const line = `[${method}] ${args.map(formatValue).join(' ')}`
    const last = folded.at(-1)
    if (last?.line === line) {
      last.count++
    } else {
      folded.push({ line, count: 1 })
    }
  }
  const lines = folded.map(({ line, count }) => (count > 1 ? `${line} (x${count})` : line))
  return `${title}:\n${lines.join('\n')}\n\n`
}


const MAX_PAGE_ERRORS_PER_CALL = 3
const URL_QUERY_MAX_CHARS = 80

/**
 * The URL line of a snapshot. A long query or hash is mostly state and tokens of a sign-in or tracking
 * redirect: it costs output and puts ids into the reader's context. page.url() still has all of it.
 */
export function shortenUrlForOutput(url: string): string {
  // An id in the path (a message or document id) costs tokens and can be private: page.url() has it.
  let hidden = false
  url = url.replace(/^([a-z]+:\/\/[^/?#]*)([^?#]*)/i, (_, origin: string, path: string) =>
    origin +
    path
      .split('/')
      .map((segment) => {
        if (!ID_LIKE_SEGMENT.test(segment)) return segment
        hidden = true
        return '…'
      })
      .join('/'),
  )
  if (hidden && !/[?#]/.test(url)) {
    return `${url} (ids cut: page.url())`
  }
  const at = url.search(/[?#]/)
  if (at === -1 || url.length - at <= URL_QUERY_MAX_CHARS) {
    return url.length > 512 ? `${url.slice(0, 512)}…` : url
  }
  return `${url.slice(0, Math.min(at, 512))}${url[at]}… (${url.length - at - 1} more characters: page.url())`
}

const SNAPSHOT_SEARCH_MAX_MATCHES = 10
const SNAPSHOT_SEARCH_MAX_TREE_MATCHES = 25
const SNAPSHOT_SEARCH_CONTEXT_LINES = 5
const DEFAULT_SNAPSHOT_MAX_CHARS = 4000
const MIN_SNAPSHOT_MAX_CHARS = 100
const SNAPSHOT_NAVIGATION_RETRY_MS = 5000
const SNAPSHOT_SETTLE_WINDOW_MS = 5000
const PAGE_LOADING_CAP_MS = 15_000
const MAX_SNAPSHOT_BASELINES = 20
const ACTION_EFFECT_WAIT_MS = 400
const ACTION_EFFECT_EARLY_MS = 75
const FIXED_WAIT_HINT_MIN_MS = 2000
const FIXED_WAIT_HINT_SPARE_MS = 1500
const PAGE_LOADED_GRACE_MS = 2000
const SNAPSHOT_SETTLE_TIMEOUT_MS = 4000
const SNAPSHOT_SETTLE_QUIET_MS = 500
// A page that is still fetching may be a shell waiting for its data, so its content has to hold still longer.
const SNAPSHOT_SETTLE_STABLE_MS = 750
const SNAPSHOT_SETTLE_POLL_MS = 150
const SNAPSHOT_SCOPE_WAIT_MS = 2000
const SNAPSHOT_SETTLE_APP_START_MS = 2500

/** Whether two looks at a page saw content of about the same size: rows still arriving change it by more. */
export function isSameContentSize(
  before: { text: number; controls: number },
  after: { text: number; controls: number },
): boolean {
  const close = (a: number, b: number, share: number, floor: number) => Math.abs(a - b) <= Math.max(floor, Math.max(a, b) * share)
  return close(before.text, after.text, 0.02, 20) && close(before.controls, after.controls, 0.05, 3)
}

/**
 * A page snapshot stops at the border of an iframe, and embedded apps keep all their content in one
 * (a calendar inside a chat app). Name the visible ones so the agent knows where to look next.
 */

/**
 * Elements a page made draggable without a role have no line in a snapshot: drag-and-drop pages showed only
 * their buttons, and agents read the DOM to find the items.
 */
/**
 * Items a person clicks that have no role (time slots, chips, calendar cells drawn as divs): a snapshot shows
 * them as bare text, and a state kept only in a class (taken, selected) did not show at all.
 */
export async function describeClickables(page: Page): Promise<string> {
  const found = (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const view = (globalThis as any).window
      const out: string[] = []
      let count = 0
      for (const el of doc.querySelectorAll('div, span, li, td') as any) {
        if (el.children.length > 1 || el.getAttribute('role') || el.closest('a[href], button, [role], label, select, input, textarea')) continue
        const text = String(el.textContent || '').trim().replace(/\s+/g, ' ')
        if (!text || text.length > 24) continue
        const style = view.getComputedStyle(el)
        if (style.cursor !== 'pointer' && style.cursor !== 'not-allowed') continue
        // A wrapper and its one child with the same text count once: keep the outer one.
        if (el.parentElement && view.getComputedStyle(el.parentElement).cursor === style.cursor && el.parentElement.textContent.trim().replace(/\s+/g, ' ') === text) continue
        const box = el.getBoundingClientRect()
        if (!box.width || !box.height) continue
        count++
        // The state as drawn, in any language and class naming: blocked, dimmed or struck through.
        const states: string[] = []
        if (style.cursor === 'not-allowed') states.push('not-allowed')
        if (Number(style.opacity) < 0.6) states.push('dimmed')
        if (/line-through/.test(style.textDecorationLine)) states.push('struck through')
        if (out.length < 12) out.push(states.length ? `"${text}" (${states.join(' ')})` : `"${text}"`)
      }
      return { count, out }
    },
  })) as { count: number; out: string[] }
  if (found.count < 3) return ''
  return `[${found.count} clickable items without a role are not in this snapshot: ${found.out.join(', ')}${found.count > found.out.length ? ', …' : ''}. Click one with page.getByText('…', { exact: true }).]`
}

/** A page that loads more as the window scrolls (a busy mark at its end): a search found nothing yet to come. */
export async function describeLoadMore(page: Page): Promise<string> {
  const found = (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const view = (globalThis as any).window
      const end = doc.scrollingElement.scrollHeight
      if (end < view.innerHeight * 1.2) return ''
      // What the page declares as loading, not words in one language: aria-busy or a progress bar without a value.
      for (const el of doc.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])') as any) {
        const box = el.getBoundingClientRect()
        if (!box.height || box.bottom + view.scrollY < end - 600) continue
        return String(el.getAttribute('aria-label') || el.textContent || 'busy').trim().replace(/\s+/g, ' ') || 'busy'
      }
      return ''
    },
  })) as string
  return found ? `[the page ends with "${found.slice(0, 30)}": it loads more as the window scrolls. Scroll with await page.mouse.wheel(0, 3000), wait a moment, and look again for what is not here yet.]` : ''
}

export async function describeDraggables(page: Page): Promise<string> {
  const found = (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const items = [...doc.querySelectorAll('[draggable="true"]')].filter((el: any) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && !el.getAttribute('role') && !['A', 'IMG', 'BUTTON'].includes(el.tagName)
      })
      // All of them, in page order, for a list short enough: sorting it needs the whole order, not its start.
      return { count: items.length, texts: items.slice(0, items.length <= 12 ? 12 : 5).map((el: any) => String(el.innerText || el.id || '').trim().replace(/\s+/g, ' ').slice(0, 30)) }
    },
  })) as { count: number; texts: string[] }
  if (!found.count) return ''
  const texts = found.texts.filter(Boolean)
  return `[${found.count} draggable element${found.count > 1 ? 's' : ''} without a role ${found.count > 1 ? 'are' : 'is'} not in this snapshot${texts.length ? ` (${texts.map((text) => JSON.stringify(text)).join(', ')}${found.count > texts.length ? ', …' : ''})` : ''}: page.locator('[draggable="true"]') finds them; drag with locator.dragTo(target), and if that changes nothing, with page.mouse.down() and mouse.move(x, y, { steps: 10 }) to the target, then mouse.up().]`
}

/**
 * Counts the forms a document sends; with start, also names the focused field. Runs in the isolated world, so
 * the listener and the counter are out of the page's reach; a new document starts again from zero.
 */
function watchSubmits(start: boolean): { count: number; form: string; field: string } {
  const g = globalThis as any
  const doc = g.document
  let state = g.__betterPlaywriterSubmits
  if (!state) {
    state = g.__betterPlaywriterSubmits = { count: 0, form: '' }
    doc.addEventListener(
      'submit',
      (event: any) => {
        const form = event.target
        state.count += 1
        const label = form.getAttribute?.('aria-label') || form.getAttribute?.('name')
        state.form = form.id ? `form#${form.id}` : label ? `form "${String(label).slice(0, 40)}"` : ''
      },
      true,
    )
  }
  const el = start ? doc.activeElement : null
  const name = el && el !== doc.body ? el.labels?.[0]?.textContent || el.getAttribute('aria-label') || el.placeholder || el.name || el.id || '' : ''
  return { count: state.count, form: state.form, field: String(name).replace(/\s+/g, ' ').trim().slice(0, 60) }
}

/** Role and name of a frame's visible controls, as getByRole would see them; [] when it has more than eight. Runs in the frame. */
function frameControls(): string[] {
  const doc = (globalThis as any).document
  const out: string[] = []
  for (const el of doc.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=link], [role=tab], [role=checkbox], iframe') as Iterable<any>) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    const type = String(el.type || '').toLowerCase()
    if (el.tagName === 'INPUT' && type === 'hidden') continue
    // A frame inside the frame: a form's newsletter box often sits one frame deeper.
    if (el.tagName === 'IFRAME') {
      const title = (el.getAttribute('title') || el.getAttribute('name') || '').trim().slice(0, 40)
      out.push(title ? `iframe "${title}"` : 'iframe')
      if (out.length > 8) return []
      continue
    }
    const role =
      el.getAttribute('role') ||
      (el.tagName === 'A' ? 'link' : el.tagName === 'SELECT' ? 'combobox' : el.tagName === 'BUTTON' || /^(button|submit|reset)$/.test(type) ? 'button' : type === 'checkbox' || type === 'radio' ? type : 'textbox')
    // textContent, as Playwright names it: CSS text-transform changes what innerText shows.
    const name = (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder || el.value && /^(button|submit|reset)$/.test(type) && el.value || el.textContent || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 40)
    out.push(name ? `${role} "${name}"` : role)
    if (out.length > 8) return []
  }
  return out
}

export async function describeChildFrames(page: Page): Promise<string> {
  const main = page.mainFrame()
  const frames = page.frames()
  const notes = await Promise.all(
    frames.map(async (frame, index) => {
      const parent = frame.parentFrame()
      // A frame inside a frame of the page too: a form often sits two frames deep.
      const depth = parent === main ? 1 : parent?.parentFrame() === main ? 2 : 0
      if (frame === main || !depth || frame.isDetached() || !/^(?:https?:|about:srcdoc)/.test(frame.url())) {
        return ''
      }
      let host = ''
      try {
        host = new URL(frame.url()).host
      } catch {}
      let timer: ReturnType<typeof setTimeout> | undefined
      const meta = await Promise.race([
        frame.frameElement().then((element) =>
          element.evaluate((el: any) => {
            const rect = el.getBoundingClientRect()
            const titleAttr = el.getAttribute('title')
            const nameAttr = el.getAttribute('name')
            return {
              width: rect.width,
              height: rect.height,
              label: titleAttr || nameAttr || el.getAttribute('aria-label') || el.id || '',
              titled: titleAttr ? `title=${JSON.stringify(titleAttr)}` : nameAttr ? `name=${JSON.stringify(nameAttr)}` : '',
            }
          }),
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1000)
        }),
      ])
        .catch(() => null)
        .finally(() => clearTimeout(timer))
      // Trackers and hidden helper frames are tiny or have no box.
      if (!meta || meta.width < 200 || meta.height < 100) {
        return ''
      }
      const url = frame.url().split(/[?#]/)[0]!.slice(0, 120)
      const label = meta.label
      const where = depth === 2 ? ` inside page.frames()[${frames.indexOf(parent!)}]` : ''
      // A small frame shows its controls here: agents guessed their roles (a link taken for a button) rather
      // than take one more snapshot.
      let timer2: ReturnType<typeof setTimeout> | undefined
      const controls = await Promise.race([
        evaluateIsolated({ target: frame, fn: frameControls }),
        new Promise<string[]>((resolve) => {
          timer2 = setTimeout(() => resolve([]), 1000)
        }),
      ])
        .catch(() => [] as string[])
        .finally(() => clearTimeout(timer2))
      // A frame inside this one: give its index, which page.frames() needs and the frame's own note may not.
      for (const child of frame.childFrames()) {
        const title = await child
          .frameElement()
          .then((element) => element.evaluate((el: any) => (el.getAttribute('title') || el.getAttribute('name') || '').trim().slice(0, 40)))
          .catch(() => '')
        const at = controls.indexOf(title ? `iframe "${title}"` : 'iframe')
        if (at >= 0) controls[at] = `${controls[at]} (page.frames()[${frames.indexOf(child)}])`
      }
      const has = controls.length && controls.length <= 8 ? `, it has ${controls.join(', ')}` : ''
      // A frameLocator by title waits for the frame: page.frames()[n] right after goto can be undefined.
      const titled = meta.titled
      // Two frames deep: chain the parent's frameLocator when both frames have a title or name.
      const parentTitled = depth === 2 && titled ? await parent!.frameElement().then((element) => element.evaluate((el: any) => (el.getAttribute('title') ? `title=${JSON.stringify(el.getAttribute('title'))}` : el.getAttribute('name') ? `name=${JSON.stringify(el.getAttribute('name'))}` : ''))).catch(() => '') : ''
      const reach = titled && depth === 1 ? `page.frameLocator(${JSON.stringify(`iframe[${titled}]`)})` : titled && parentTitled ? `page.frameLocator(${JSON.stringify(`iframe[${parentTitled}]`)}).frameLocator(${JSON.stringify(`iframe[${titled}]`)})` : `page.frames()[${index}]`
      const description = `iframe${label ? ` ${JSON.stringify(String(label).slice(0, 60))}` : ''} not included${where}: ${url}${has}`
      return { description, reach, index }
    }),
  )
  const visible = notes.filter((note) => note !== '')
  const first = visible[0]
  if (!first) return ''
  if (visible.length === 1) {
    return `[${first.description}. Read it with snapshot({ page, frame: ${first.reach} }); act in it with ${first.reach}.getByRole(…)]`
  }
  const rows = visible.slice(0, 6).map(({ description, reach, index }) => {
    const frame = visible.some((note) => note.index !== index && note.reach === reach) ? `page.frames()[${index}]` : reach
    return `[${description}; frame: ${frame}]`
  })
  return [...rows, '[Use snapshot({ page, frame }) or frame.getByRole(…).]'].join('\n')
}

/**
 * Notes for regions a person sees that the page hides from assistive technology with aria-hidden. A snapshot
 * is built from the accessibility tree, so an app launcher marked this way was missing from it without a word.
 */
export async function describeHiddenRegions(page: Page): Promise<string> {
  const regions = await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      const view = (globalThis as any).window
      const controls = 'a[href],button,input,select,textarea,[role=menuitem],[role=option]'
      const found: Array<{ selector: string; controls: number }> = []
      for (const element of doc.querySelectorAll('[aria-hidden="true"]') as Iterable<any>) {
        if (found.length >= 3) {
          break
        }
        // Only the outermost hidden element, and only one that holds things to act on.
        if (element.parentElement?.closest('[aria-hidden="true"]')) {
          continue
        }
        const inside = [...element.querySelectorAll(controls)].filter((control: any) => {
          return control.checkVisibility ? control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true
        })
        if (inside.length < 2) {
          continue
        }
        // Really in front of the user: a point in the middle of one of its controls belongs to it. This leaves
        // out carousel slides parked off screen and content under a modal's backdrop.
        const box = inside[0].getBoundingClientRect()
        const x = box.left + box.width / 2
        const y = box.top + box.height / 2
        if (box.width < 4 || box.height < 4 || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) {
          continue
        }
        const top = doc.elementFromPoint(x, y)
        if (!top || !element.contains(top)) {
          continue
        }
        const tag = element.tagName.toLowerCase()
        const role = element.getAttribute('role')
        const id = element.id && /^[A-Za-z][\w-]*$/.test(element.id) ? `#${element.id}` : ''
        found.push({ selector: id || `${tag}${role ? `[role="${role}"]` : ''}[aria-hidden="true"]`, controls: inside.length })
      }
      return found
    },
  })
  return regions
    .map((region) => {
      return `[visible region not included: the page hides it from the accessibility tree (${region.controls} controls). Read it with getCleanHTML({ locator: page.locator('${region.selector}') })]`
    })
    .join('\n')
}

/**
 * Lists that scroll inside the page. An app often keeps only the rows near the viewport in the page, so a
 * snapshot of such a list looks complete while most of its rows are missing.
 */
function findScrollingLists(root: any): Array<{ role: string; flat: string; name: string; rows: number; total: number; shown: number; atEnd: boolean; key: string; keyed: number; pitch: number; height: number }> {
  const view = (globalThis as any).window
  const listSelector = '[role=listbox],[role=list],[role=grid],[role=treegrid],[role=tree],[role=feed],[role=log],[role=table],ul,ol,table,[aria-label],[aria-labelledby]'
  const rowSelector = '[role=option],[role=row],[role=listitem],[role=treeitem],[role=article],li,tr'
  const nameOf = (element: any) => {
    return (
      element.getAttribute('aria-label') ||
      (element.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id: string) => view.document.getElementById(id)?.textContent ?? '')
        .join(' ')
        .trim()
    ).slice(0, 40)
  }
  // Start from what really scrolls: the scroller of a list can sit many levels above or below the element
  // that carries its role and name.
  const around: any[] = []
  for (let element = root.matches ? root : undefined, level = 0; element && level < 7; element = element.parentElement, level++) {
    around.push(element)
  }
  const all: any[] = [...around, ...root.querySelectorAll('*')].slice(0, 6000)
  // An attribute the page gives each row with a value of its own: what to track a row by while the list redraws.
  // A history mixes rows of messages with date separators and notices, so most rows having it is enough.
  const rowKey = (rows: any[]) => {
    const sample = rows.slice(0, 24)
    const values = new Map<string, Set<string>>()
    const carriers = new Map<string, number>()
    for (const row of sample) {
      const own = new Set<string>()
      for (const element of [row, ...[...row.querySelectorAll('*')].slice(0, 200)] as any[]) {
        for (const attribute of element.attributes as Iterable<any>) {
          const isKey = attribute.name === 'id' || attribute.name.startsWith('data-')
          if (!isKey || !attribute.value || attribute.value.length > 80 || own.has(attribute.name)) {
            continue
          }
          own.add(attribute.name)
          carriers.set(attribute.name, (carriers.get(attribute.name) ?? 0) + 1)
          values.set(attribute.name, (values.get(attribute.name) ?? new Set()).add(attribute.value))
        }
      }
    }
    // A data attribute named like an id comes from the page's own data and survives a redraw; a plain id is
    // often made up by the framework on each render. Prefer it when it covers nearly as many rows.
    const rank = (name: string) => (name.startsWith('data-') && /(?:id|key)$/i.test(name) ? 0 : name === 'id' ? 1 : 2)
    const candidates = [...values]
      .map(([name, seen]) => ({ name, seen: seen.size, carried: carriers.get(name) ?? 0 }))
      .filter(({ seen, carried }) => carried >= 3 && carried >= sample.length * 0.4 && seen >= carried - 1)
    const most = Math.max(0, ...candidates.map(({ carried }) => carried))
    const key =
      candidates
        .filter(({ carried }) => carried >= most * 0.8)
        .sort((a, b) => rank(a.name) - rank(b.name) || b.carried - a.carried)[0]?.name ?? ''
    const selector = key ? `[${view.CSS.escape(key)}]` : ''
    const keyed = selector ? rows.filter((row) => row.matches(selector) || row.querySelector(selector)).length : 0
    return { key, keyed }
  }
  const found: Array<{ role: string; flat: string; name: string; rows: number; total: number; shown: number; atEnd: boolean; key: string; keyed: number; height: number; pitch: number }> = []
  for (const scroller of all) {
    if (scroller.clientHeight <= 40 || scroller.scrollHeight <= scroller.clientHeight * 1.5 || scroller === view.document.body) {
      continue
    }
    const overflow = view.getComputedStyle(scroller).overflowY
    if ((overflow !== 'auto' && overflow !== 'scroll') || (scroller.checkVisibility && !scroller.checkVisibility())) {
      continue
    }
    // Its list: the scroller, the nearest labelled element around it, or the first one inside it.
    let list: any = scroller.matches(listSelector) ? scroller : undefined
    for (let element = scroller.parentElement, level = 0; !list && element && level < 6; element = element.parentElement, level++) {
      // A wrapper that holds much more than this scroller names the page, not the list.
      if (element.matches(listSelector) && element.clientHeight <= scroller.clientHeight * 2) {
        list = element
      }
    }
    if (!list) {
      // A list inside counts when it is most of what scrolls. A pane of text with a short list of links
      // in it is a document, not a list that loads rows.
      const inside = scroller.querySelector(listSelector)
      if (inside && inside.offsetHeight * 2 < scroller.scrollHeight) {
        continue
      }
      list = inside ?? scroller
    }
    let rowElements: any[] = [...scroller.querySelectorAll(rowSelector)]
    // A row can hold items of its own (reactions, attachments): only the outermost ones are rows.
    rowElements = rowElements.filter((row) => !row.parentElement?.closest(rowSelector) || !scroller.contains(row.parentElement.closest(rowSelector)))
    if (rowElements.length < 2) {
      // Rows without a role: the children of the first element under the scroller that has several. A list
      // that keeps only some rows in the page pads them with empty spacers: look past those.
      const isSpacer = (element: any) => element.children.length === 0 && !element.textContent?.trim()
      let holder = scroller
      for (let level = 0; level < 8; level++) {
        const filled = [...holder.children].filter((child: any) => !isSpacer(child))
        if (filled.length !== 1) {
          break
        }
        holder = filled[0]
      }
      rowElements = [...holder.children].filter((child: any) => !isSpacer(child))
    }
    if (rowElements.length < 2) {
      continue
    }
    // A position the page sets to one value on every row, often 0, tells nothing about the order.
    const positions = rowElements
      .slice(0, 50)
      .map((row) => row.getAttribute('aria-posinset') ?? row.querySelector('[aria-posinset]')?.getAttribute('aria-posinset'))
      .filter((value) => value != null)
    found.push({
      role: list.getAttribute('role') || list.tagName.toLowerCase(),
      flat: positions.length >= Math.min(3, rowElements.length) && new Set(positions).size === 1 ? positions[0] : '',
      name: nameOf(list),
      rows: rowElements.length,
      // The page may say how many rows the whole list has.
      total: Math.max(0, ...rowElements.slice(0, 50).map((row) => Number(row.getAttribute('aria-setsize')) || 0)),
      shown: Math.round((scroller.clientHeight / scroller.scrollHeight) * 100),
      // A history opens at its end: the rows that are not in the page yet are above.
      atEnd: scroller.scrollTop > (scroller.scrollHeight - scroller.clientHeight) / 2,
      ...rowKey(rowElements),
      height: scroller.scrollHeight,
      // Rows the same distance apart: row n of a long list is at (n - 1) times that from the top.
      pitch: (() => {
        const tops = rowElements.slice(0, 30).map((row) => row.getBoundingClientRect().top).sort((a, b) => a - b)
        const steps = tops.slice(1).map((top, index) => Math.round(top - tops[index]!))
        return steps.length >= 3 && steps[0]! >= 10 && steps.every((step) => Math.abs(step - steps[0]!) <= 1) ? steps[0]! : 0
      })(),
    })
  }
  return found
    .sort((a, b) => b.height - a.height)
    .slice(0, 3)
    .map(({ role, flat, name, rows, total, shown, atEnd, key, keyed, pitch, height }) => ({ role, flat, name, rows, total, shown, atEnd, key, keyed, pitch, height }))
}

/**
 * Inline styles of the page's elements, open shadow roots included, keyed by a short path. Runs in the page.
 * Progress bars and sliders drawn with CSS keep their state there and nowhere in the accessibility tree.
 */
function readInlineStyles(): Record<string, string> {
  const out: Record<string, string> = {}
  const seen = new Map<string, number>()
  let left = 400
  const name = (el: any) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : ''
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls)
  }
  const walk = (root: any, prefix: string) => {
    for (const el of root.querySelectorAll('[style]')) {
      if (left-- <= 0) return
      const base = prefix + name(el)
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      out[n ? `${base}[${n}]` : base] = String(el.getAttribute('style')).trim().slice(0, 120)
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot && left > 0) walk(host.shadowRoot, `${prefix}${name(host)} shadow > `)
    }
  }
  walk((globalThis as any).document, '')
  return out
}

/** Up to three elements whose inline style differs between two readings, as 'key: "old" → "new"'. */
function describeStyleChanges(before: Record<string, string>, after: Record<string, string>): string {
  const changed = Object.keys(after).filter((key) => key in before && before[key] !== after[key])
  if (!changed.length || changed.length > 20) return ''
  return changed
    .slice(0, 3)
    .map((key) => `${key} style "${before[key]}" → "${after[key]}"`)
    .join('; ')
}

type PageActionState = { url: string; dialogs: string[]; statuses: string[]; hasLiveRegion?: boolean; liveRegionBusy?: boolean; focus: string; errors?: string[]; invalid?: string[]; signature?: string; styles?: Record<string, string>; suggestions?: string }

/**
 * Bars drawn with CSS (a progress fill, a meter) show their state only in an inline width or height: the
 * accessibility tree has nothing, and agents clicked on blind or took screenshots. A few such changes, by percent.
 */
function describeBarChanges(before: Record<string, string>, after: Record<string, string>): string {
  const percent = (style: string, property: string) => new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([\\d.]+%)`).exec(style)?.[1]
  const changes: string[] = []
  for (const key of Object.keys(after)) {
    if (!(key in before) || before[key] === after[key]) continue
    for (const property of ['width', 'height']) {
      const from = percent(before[key]!, property)
      const to = percent(after[key]!, property)
      if (from && to && from !== to) changes.push(`${key} ${property} ${from} → ${to}`)
    }
  }
  return changes.length && changes.length <= 3 ? changes.join(', ') : ''
}

/** What an action can change that the agent would check next: the address, dialogs, status lines, focus. */
async function capturePageActionState(page: Page): Promise<PageActionState> {
  return (await evaluateIsolated({
    target: page,
    fn: () => {
      const doc = (globalThis as any).document
      // Opacity and visibility too: a message a page keeps in the DOM and fades out is not on screen.
      const shown = (element: any) => (element.checkVisibility ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : element.getClientRects().length > 0)
      // Zero-width characters some apps put around chips and live regions count as nothing.
      const clean = (text: string | null | undefined, max: number) => (text ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().replace(/\s+/g, ' ').slice(0, max)
      const nameOf = (element: any) => {
        const labelledBy = element.getAttribute('aria-labelledby')?.split(/\s+/)[0]
        return clean(
          element.getAttribute('aria-label') ||
            (labelledBy && doc.getElementById(labelledBy)?.innerText) ||
            element.querySelector('h1,h2,h3,h4,[role=heading]')?.innerText,
          60,
        )
      }
      // A named form counts too: a compose form that closes after Send is the sign the send went through.
      const dialogs = [...doc.querySelectorAll('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true],[role=form],form[aria-label],form[aria-labelledby]')]
        .filter(shown)
        // The role as getByRole takes it: an alertdialog is not found by getByRole('dialog').
        .map((element: any) => `${element.matches('[role=form],form') ? 'form' : element.getAttribute('role') === 'alertdialog' ? 'alertdialog' : 'dialog'}:${nameOf(element)}`)
        .slice(0, 6)
      const liveRegions = [...doc.querySelectorAll('[role=status],[role=alert],[aria-live=polite],[aria-live=assertive]')]
      const liveRegionBusy = liveRegions.some((element: any) => element.closest('[aria-busy="true"]') && shown(element))
      const statuses = liveRegions
        .filter(shown)
        .map((element: any) => clean(element.innerText, 100))
        .filter(Boolean)
        .slice(0, 8)
      const active = doc.activeElement
      const editable = active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))
      const inputRoles: Record<string, string> = { range: 'slider', checkbox: 'checkbox', radio: 'radio', number: 'spinbutton', search: 'searchbox', button: 'button', submit: 'button' }
      const focus = editable
        ? `${active.getAttribute('role') || (active.tagName === 'SELECT' ? 'combobox' : inputRoles[String(active.type)] || 'textbox')} "${clean(active.getAttribute('aria-label') || active.labels?.[0]?.innerText || active.getAttribute('placeholder') || active.getAttribute('name'), 40)}"`
        : ''
      // Field errors a form shows without a live region: a save that did nothing said why only there.
      // What the page ties to a field it marks invalid (aria-errormessage, aria-describedby), else the browser's own
      // validation message: not class names, which differ on every site.
      const errors = [
        ...new Set(
          ([...doc.querySelectorAll('[aria-invalid="true"], :user-invalid')] as any[]).flatMap((field: any) => {
            const ids = `${field.getAttribute('aria-errormessage') || ''} ${field.getAttribute('aria-describedby') || ''}`.trim().split(/\s+/).filter(Boolean)
            const tied = ids.map((id) => doc.getElementById(id)).filter((element: any) => element && shown(element) && !element.closest('[role=status],[role=alert],[aria-live]')).map((element: any) => clean(element.innerText, 100))
            if (tied.length) return tied
            return field.validationMessage && (field.getAttribute('aria-invalid') === 'true' || String(field.value ?? '') !== '') ? [clean(field.validationMessage, 100)] : []
          }),
        ),
      ]
        .filter((text: string) => text.length > 1)
        .slice(0, 6)
      // :user-invalid only with a value: a form that resets after a submit leaves required fields empty and "invalid".
      const invalid = [...doc.querySelectorAll('[aria-invalid="true"], :user-invalid')]
        .filter((field: any) => field.getAttribute('aria-invalid') === 'true' || String(field.value ?? '') !== '')
        .map((field: any) => clean(field.getAttribute('aria-label') || field.labels?.[0]?.innerText || field.getAttribute('placeholder') || field.getAttribute('name') || field.id, 40) || 'a field')
        .slice(0, 6)
      // Anything the page adds, removes, rewrites, ticks or fills changes this.
      const fields = [...doc.querySelectorAll('input, textarea, select')] as any[]
      // Class names too: a list that marks its rows right or wrong changes only those. And the marks that show,
      // hide, tick or fill a part without changing its text (hidden, inline style, aria state), in open shadow
      // roots too: a wizard step shown by the hidden attribute, a bar drawn by its width, read as "nothing changed".
      let classes = 0
      let marks = 0
      let shadowText = 0
      let count = 0
      let frameText = 0
      const styles: Record<string, string> = {}
      const seenStyles = new Map<string, number>()
      let stylesLeft = 400
      const styleName = (el: any) => {
        const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : ''
        return el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls)
      }
      const hashDigitsFolded = (raw: string, limit: number, seed: number) => {
        let h = seed
        const end = Math.min(raw.length, limit)
        for (let index = 0; index < end; index++) {
          const ch = raw.charCodeAt(index)
          h = (h * 31 + (ch >= 48 && ch <= 57 ? 48 : ch)) | 0
        }
        return h
      }
      const visit = (root: any, stylePrefix: string, collectStyles: boolean) => {
        // The tool's own elements (the ghost cursor moves with every click) are not the page's change.
        const own = [...root.querySelectorAll('[id^="__playwriter"]')]
        for (const element of root.querySelectorAll('*') as any) {
          if (own.length && own.some((node: any) => node.contains(element))) continue
          count++
          if (typeof element.className === 'string') classes += element.className.length
          const styleAttr = element.getAttribute('style')
          if (collectStyles && styleAttr !== null && stylesLeft > 0) {
            stylesLeft--
            const base = stylePrefix + styleName(element)
            const n = seenStyles.get(base) ?? 0
            seenStyles.set(base, n + 1)
            styles[n ? `${base}[${n}]` : base] = String(styleAttr).trim().slice(0, 120)
          }
          let mark = (element.hidden ? 1 : 0) + (element.disabled ? 2 : 0) + (styleAttr?.length ?? 0) * 4
          // With no attributes and a zero mark, each step below would still produce zero.
          if (mark || element.hasAttributes()) {
            for (const name of ['aria-checked', 'aria-selected', 'aria-expanded', 'aria-pressed', 'aria-hidden', 'aria-sort', 'aria-current', 'open']) {
              mark = mark * 3 + (element.getAttribute(name)?.length ?? 0)
            }
          }
          marks = (marks * 31 + mark) % 2147483647
          if (element.shadowRoot) {
            shadowText += element.shadowRoot.textContent?.length ?? 0
            visit(element.shadowRoot, collectStyles ? `${stylePrefix}${styleName(element)} shadow > ` : '', collectStyles)
          }
          // A frame from the same site: a click inside it changes its document, not the page's.
          if (element.tagName === 'IFRAME') {
            let inner: any
            try {
              inner = element.contentDocument
            } catch {}
            if (inner?.body) {
              frameText = hashDigitsFolded(String(inner.body.textContent ?? ''), 100000, frameText)
              visit(inner, '', false)
            }
          }
        }
      }
      visit(doc, '', true)
      // The text itself, not only its length: a table sorted by a click has the same text in another order.
      // Digits count as one: a clock or a running timer changes them every second without any action.
      const bodyRaw = String(doc.body?.textContent ?? '')
      const text = hashDigitsFolded(bodyRaw, 400000, 0)
      const signature = `${text}:${count}:${bodyRaw.length}:${fields.filter((field) => field.checked).length}:${fields.reduce((sum, field) => sum + String(field.value ?? '').length, 0)}:${classes}:${marks}:${shadowText}:${frameText}`
      // A list that opened right under the focused field (suggestions as you type): Enter often does not pick
      // from it, and agents pressed Enter and got their text run together.
      let suggestions = ''
      if (editable && !active.matches('select')) {
        const field = active.getBoundingClientRect()
        const view = doc.defaultView
        for (const list of doc.querySelectorAll('ul, ol, [role=listbox], [role=menu]') as any) {
          if (!shown(list) || list.contains(active) || !list.children.length) continue
          const box = list.getBoundingClientRect()
          if (box.top < field.bottom - 4 || box.top > field.bottom + 60 || box.left > field.right || box.right < field.left) continue
          if (!/^(absolute|fixed)$/.test(view.getComputedStyle(list).position) && list.getAttribute('role') !== 'listbox') continue
          const items = [...list.children].map((item: any) => clean(item.textContent, 30)).filter(Boolean).slice(0, 5)
          if (items.length) suggestions = `suggestions under the field: ${items.map((item: string) => JSON.stringify(item)).join(', ')}; click one, Enter may not pick it`
          break
        }
      }
      return { url: String(doc.location.href), dialogs, statuses, hasLiveRegion: liveRegions.length > 0, liveRegionBusy, focus, errors, invalid, signature, suggestions, styles }
    },
  })) as PageActionState
}

/** A path segment that is an id, not a word: long, or made of letters, digits and code characters. */
const ID_LIKE_SEGMENT = /^(?=.*\d)[\w%=+.~-]{16,}$|^[\w%=+.~-]{32,}$/

function shortUrl(url: string, base: string): string {
  try {
    const parsed = new URL(url)
    const sameSite = new URL(base).host === parsed.host
    // Ids in the path and long queries say nothing to the reader and can be private: keep the words.
    const path = parsed.pathname
      .split('/')
      .map((segment) => (ID_LIKE_SEGMENT.test(segment) ? '…' : segment))
      .join('/')
    const rest = (parsed.search + parsed.hash).length > 30 ? (parsed.search ? '?…' : '#…') : parsed.search + parsed.hash
    const text = sameSite ? path + rest : parsed.host + path
    return text.length > 80 ? `${text.slice(0, 79)}…` : text
  } catch {
    return url.slice(0, 80)
  }
}

export function describeStateChange(before: PageActionState, after: PageActionState): string[] {
  const parts: string[] = []
  if (after.url !== before.url) {
    parts.push(`URL ${shortUrl(before.url, after.url)} → ${shortUrl(after.url, before.url)}`)
  }
  for (const status of after.statuses.filter((text) => !before.statuses.includes(text)).slice(0, 2)) {
    parts.push(`status ${JSON.stringify(status)}`)
  }
  const named = (entry: string) => {
    const [kind, name] = entry.includes(':') ? [entry.slice(0, entry.indexOf(':')), entry.slice(entry.indexOf(':') + 1)] : ['dialog', entry]
    return name ? `${kind} ${JSON.stringify(name)}` : `a ${kind}`
  }
  for (const dialog of after.dialogs.filter((name) => !before.dialogs.includes(name))) {
    parts.push(`${named(dialog)} opened`)
  }
  for (const dialog of before.dialogs.filter((name) => !after.dialogs.includes(name))) {
    parts.push(`${named(dialog)} closed`)
  }
  for (const error of (after.errors ?? []).filter((text) => !(before.errors ?? []).includes(text)).slice(0, 2)) {
    parts.push(`error ${JSON.stringify(error)}`)
  }
  const newlyInvalid = (after.invalid ?? []).filter((name) => !(before.invalid ?? []).includes(name))
  if (newlyInvalid.length) {
    parts.push(`invalid: ${newlyInvalid.slice(0, 3).map((name) => JSON.stringify(name)).join(', ')}`)
  }
  if (after.suggestions && after.suggestions !== before.suggestions) {
    parts.push(after.suggestions)
  }
  if (after.focus && after.focus !== before.focus) {
    parts.push(`focus in ${after.focus}`)
  }
  return parts
}

/** The tallest named list that scrolls inside the page, as a locator, with the attribute its rows carry. */
async function mainScrollingList(page: Page): Promise<{ list: Locator; key: string } | undefined> {
  const lists = (await evaluateIsolated({ target: page, fn: `(${findScrollingLists.toString()})(document)` })) as ReturnType<typeof findScrollingLists>
  const found = lists.find((list) => list.name)
  if (!found) {
    return undefined
  }
  const start = new RegExp(`^${found.name.split(/\s+/).slice(0, 2).join(' ').slice(0, 24).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`)
  const list = LOCATABLE_REGION_ROLES.has(found.role)
    ? page.getByRole(found.role as Parameters<Page['getByRole']>[0], { name: start }).first()
    : page.getByLabel(start).first()
  return { list, key: found.key }
}

function formatScrollingLists(lists: ReturnType<typeof findScrollingLists>): string {
  return lists
    .map((list) => {
      const name = list.name ? ` "${list.name}"` : ''
      const count = list.total > list.rows ? `${list.rows} of about ${list.total} rows` : `${list.rows} rows`
      // The start of the name: a list often appends its state ("3 selected") to it.
      // Its first two words: the rest often says what is selected and changes after a click.
      const start = list.name.split(/\s+/).slice(0, 2).join(' ').slice(0, 24).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      const locator = !list.name
        ? 'a row of it'
        : LOCATABLE_REGION_ROLES.has(list.role)
          ? `page.getByRole('${list.role}', { name: /^${start}/ }).first()`
          : `page.getByLabel(/^${start}/).first()`
      return `[scrolls: ${list.role}${name} has ${count} in the page and shows ${list.shown}% of its height. More rows load as it scrolls: await scrollRegion({ locator: ${locator}, by: ${list.atEnd ? '-1500 }) to go up' : '1500 }) to go down'}.${list.pitch && list.height / list.pitch > list.rows * 2 ? ` Its rows are ${list.pitch} px apart, about ${Math.round(list.height / list.pitch)} in all: row n starts (n - 1) × ${list.pitch} px from the top, so await scrollRegion({ locator: ${locator}, to: (n - 1) * ${list.pitch} }) brings it into view.` : ''}${list.key ? ` Track rows by their ${list.key} attribute${list.keyed < list.rows ? ` (${list.keyed} of ${list.rows} rows have it; tracking by it leaves out the others, often dividers or headers)` : ''}.` : ''}${list.flat ? ` Every row has aria-posinset="${list.flat}", so it gives no order: keep rows in screen order.` : ''}${list.key ? ` To open each row and read the pane it fills: await openEachRow({ list: ${list.name ? locator : '<the list>'}, key: '${list.key}', count: 10 }), with --timeout 60000.` : ''}${list.key ? ` To collect rows: await collectRows({ list: ${list.name ? locator : '<the list>'}, key: '${list.key}', count: 100 }).` : ' To collect rows: skill --ref snapshots --section "Collect a list".'}]`
    })
    .join('\n')
}

export async function describeScrollingLists(target: Page | Locator): Promise<string> {
  const lists =
    'goto' in target
      ? await evaluateIsolated({ target, fn: `(${findScrollingLists.toString()})(document)` })
      : await evaluateIsolated({ target: target.first(), fn: findScrollingLists })
  return formatScrollingLists(lists as ReturnType<typeof findScrollingLists>)
}

/**
 * Single isolated-world DOM probe for snapshot(): combines hidden regions, draggables,
 * clickables, load-more, scrolling lists, CSS bars, and optional inline styles into one
 * CDP round trip instead of seven separate evaluations.
 */
async function probeSnapshotPage(
  page: Page,
  includeInlineStyles: boolean,
): Promise<{ notes: string[]; inlineStyles?: Record<string, string> }> {
  const raw = (await evaluateIsolated({
    target: page,
    fn: `((includeStyles) => {
      const doc = globalThis.document
      const view = globalThis.window
      const findScrollingLists = ${findScrollingLists.toString()}

      // 1. Hidden regions (aria-hidden="true" with visible controls)
      const hiddenRegions = []
      const hiddenControls = 'a[href],button,input,select,textarea,[role=menuitem],[role=option]'
      for (const element of doc.querySelectorAll('[aria-hidden="true"]')) {
        if (hiddenRegions.length >= 3) break
        if (element.parentElement?.closest('[aria-hidden="true"]')) continue
        const inside = [...element.querySelectorAll(hiddenControls)].filter((control) =>
          control.checkVisibility ? control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true,
        )
        if (inside.length < 2) continue
        const box = inside[0].getBoundingClientRect()
        const x = box.left + box.width / 2
        const y = box.top + box.height / 2
        if (box.width < 4 || box.height < 4 || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) continue
        const top = doc.elementFromPoint(x, y)
        if (!top || !element.contains(top)) continue
        const tag = element.tagName.toLowerCase()
        const role = element.getAttribute('role')
        const id = element.id && /^[A-Za-z][\\w-]*$/.test(element.id) ? '#' + element.id : ''
        hiddenRegions.push({ selector: id || tag + (role ? '[role="' + role + '"]' : '') + '[aria-hidden="true"]', controls: inside.length })
      }

      // 2. Draggables without role
      const draggableItems = [...doc.querySelectorAll('[draggable="true"]')].filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && !el.getAttribute('role') && !['A', 'IMG', 'BUTTON'].includes(el.tagName)
      })
      const draggables = {
        count: draggableItems.length,
        texts: draggableItems
          .slice(0, draggableItems.length <= 12 ? 12 : 5)
          .map((el) => String(el.innerText || el.id || '').trim().replace(/\\s+/g, ' ').slice(0, 30)),
      }

      // 3. Clickables without role (cheap text check before closest() / getComputedStyle())
      const clickableOut = []
      let clickableCount = 0
      for (const el of doc.querySelectorAll('div, span, li, td')) {
        if (el.children.length > 1 || el.hasAttribute('role')) continue
        const rawText = el.textContent
        if (!rawText) continue
        const text = rawText.trim().replace(/\\s+/g, ' ')
        if (!text || text.length > 24) continue
        if (el.closest('a[href], button, [role], label, select, input, textarea')) continue
        const style = view.getComputedStyle(el)
        if (style.cursor !== 'pointer' && style.cursor !== 'not-allowed') continue
        if (el.parentElement && view.getComputedStyle(el.parentElement).cursor === style.cursor && el.parentElement.textContent.trim().replace(/\\s+/g, ' ') === text) continue
        const box = el.getBoundingClientRect()
        if (!box.width || !box.height) continue
        clickableCount++
        const states = []
        if (style.cursor === 'not-allowed') states.push('not-allowed')
        if (Number(style.opacity) < 0.6) states.push('dimmed')
        if (/line-through/.test(style.textDecorationLine)) states.push('struck through')
        if (clickableOut.length < 12) clickableOut.push(states.length ? '"' + text + '" (' + states.join(' ') + ')' : '"' + text + '"')
      }

      // 4. Load-more indicator at bottom of scrolling document
      let loadMore = ''
      const end = doc.scrollingElement?.scrollHeight ?? 0
      if (end >= view.innerHeight * 1.2) {
        for (const el of doc.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')) {
          const box = el.getBoundingClientRect()
          if (!box.height || box.bottom + view.scrollY < end - 600) continue
          loadMore = String(el.getAttribute('aria-label') || el.textContent || 'busy').trim().replace(/\\s+/g, ' ') || 'busy'
          break
        }
      }

      // 5. Scrolling lists
      const scrollingLists = findScrollingLists(doc)

      // 6. CSS bars + optional inline styles in one shared [style] + shadow-root pass
      const cssBars = []
      const inlineStyles = includeStyles ? {} : undefined
      const seenStyles = includeStyles ? new Map() : undefined
      let stylesLeft = 400
      const elName = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/)[0] : '')
      const walkStyles = (root, prefix) => {
        for (const el of root.querySelectorAll('[style]')) {
          const styleAttr = el.getAttribute('style') || ''
          if (includeStyles && stylesLeft > 0) {
            stylesLeft--
            const base = prefix + elName(el)
            const n = seenStyles.get(base) ?? 0
            seenStyles.set(base, n + 1)
            inlineStyles[n ? base + '[' + n + ']' : base] = styleAttr.trim().slice(0, 120)
          }
          if (cssBars.length < 4) {
            const size = /(?:^|;)\\s*(width|height)\\s*:\\s*([\\d.]+%)/.exec(styleAttr)
            if (size && /^(DIV|SPAN|I|B|EM|LI)$/.test(el.tagName) && !el.children.length && !el.textContent.trim() && !el.closest('[role=progressbar],[role=meter],[role=slider],progress,meter')) {
              const box = el.getBoundingClientRect()
              if (box.width && box.height && !(size[1] === 'width' ? box.height > 40 : box.width > 40)) {
                cssBars.push(prefix + elName(el) + ' ' + size[1] + ' ' + size[2])
              }
            }
          }
        }
        if (cssBars.length < 4 || (includeStyles && stylesLeft > 0)) {
          for (const host of root.querySelectorAll('*')) {
            if (host.shadowRoot && (cssBars.length < 4 || (includeStyles && stylesLeft > 0))) {
              walkStyles(host.shadowRoot, prefix + elName(host) + ' shadow > ')
            }
          }
        }
      }
      walkStyles(doc, '')

      return {
        hiddenRegions,
        draggables,
        clickables: { count: clickableCount, out: clickableOut },
        loadMore,
        scrollingLists,
        cssBars,
        inlineStyles,
      }
    })(${JSON.stringify(includeInlineStyles)})`,
  })) as {
    hiddenRegions: Array<{ selector: string; controls: number }>
    draggables: { count: number; texts: string[] }
    clickables: { count: number; out: string[] }
    loadMore: string
    scrollingLists: ReturnType<typeof findScrollingLists>
    cssBars: string[]
    inlineStyles?: Record<string, string>
  }

  const notes: string[] = []
  const hiddenNote = raw.hiddenRegions
    .map(
      (region) =>
        `[visible region not included: the page hides it from the accessibility tree (${region.controls} controls). Read it with getCleanHTML({ locator: page.locator('${region.selector}') })]`,
    )
    .join('\n')
  if (hiddenNote) notes.push(hiddenNote)
  if (raw.draggables.count) {
    const texts = raw.draggables.texts.filter(Boolean)
    notes.push(
      `[${raw.draggables.count} draggable element${raw.draggables.count > 1 ? 's' : ''} without a role ${raw.draggables.count > 1 ? 'are' : 'is'} not in this snapshot${texts.length ? ` (${texts.map((text) => JSON.stringify(text)).join(', ')}${raw.draggables.count > texts.length ? ', …' : ''})` : ''}: page.locator('[draggable="true"]') finds them; drag with locator.dragTo(target), and if that changes nothing, with page.mouse.down() and mouse.move(x, y, { steps: 10 }) to the target, then mouse.up().]`,
    )
  }
  if (raw.clickables.count >= 3) {
    notes.push(
      `[${raw.clickables.count} clickable items without a role are not in this snapshot: ${raw.clickables.out.join(', ')}${raw.clickables.count > raw.clickables.out.length ? ', …' : ''}. Click one with page.getByText('…', { exact: true }).]`,
    )
  }
  if (raw.loadMore) {
    notes.push(
      `[the page ends with "${raw.loadMore.slice(0, 30)}": it loads more as the window scrolls. Scroll with await page.mouse.wheel(0, 3000), wait a moment, and look again for what is not here yet.]`,
    )
  }
  const scrollNote = formatScrollingLists(raw.scrollingLists)
  if (scrollNote) notes.push(scrollNote)
  if (raw.cssBars.length) {
    notes.push(`[bars drawn with CSS, not in the accessibility tree: ${raw.cssBars.join(', ')}. The after-actions line reports when one changes.]`)
  }
  return { notes, inlineStyles: raw.inlineStyles }
}

/**
 * Bound the rendered tree on whole lines, keeping ancestor paths and giving
 * dialogs and status messages priority over other parts of a large page.
 */
export function limitSnapshotOutput({
  snapshot,
  maxChars,
  condense = true,
}: {
  snapshot: string
  maxChars: number
  /** Off for diffs and search results: their lines are not a tree. */
  condense?: boolean
}): string {
  if (snapshot.length <= maxChars) {
    return snapshot
  }

  const originalLineCount = snapshot.split('\n').length
  // Condensing reads the @ref notation. Legacy locator lines (role=button[name="Save"i]) carry no ref, so
  // a control would look like a plain label and could be dropped.
  const isRefTree = / @e\d+\b/.test(snapshot) && !/^\s*- (?:\[[^\]]*\] )*role=/m.test(snapshot)
  const condensed =
    condense && isRefTree
      ? condenseSnapshotLines(snapshot.split('\n'))
      : { lines: snapshot.split('\n'), disabled: 0, repeated: 0, empty: 0 }
  const lines = condensed.lines
  const dropped = [
    condensed.disabled ? `${condensed.disabled} disabled` : '',
    condensed.repeated ? `${condensed.repeated} repeated` : '',
    condensed.empty ? `${condensed.empty} empty` : '',
  ].filter(Boolean)
  const notice = (omitted: number) => {
    const detail = dropped.length ? ` (${dropped.join(', ')})` : ''
    return `[${omitted} snapshot lines omitted${detail}. Use locator or search to narrow the snapshot.]`
  }
  if (lines.join('\n').length + 1 + notice(originalLineCount).length <= maxChars) {
    return [...lines, notice(originalLineCount - lines.length)].join('\n')
  }
  // Room for the names of the regions that get cut, so the reader knows where to look next.
  const cutRoom = maxChars >= 1000 ? 220 : 0
  const readCallRoom = cutRoom ? 130 : 0
  let remaining = maxChars - notice(originalLineCount).length - cutRoom - readCallRoom
  const parents: number[] = []
  const ancestors: Array<{ index: number; indent: number }> = []
  const priority: number[] = []
  let priorityIndent: number | undefined
  // The main landmark holds what the page is about. Navigation and toolbars come first in the page and
  // used to take the whole budget, so the content was the part that got cut.
  const main: number[] = []
  let mainIndent: number | undefined
  // The page footer (links, legal text) comes last when there is no main landmark to put first.
  const footer = new Set<number>()
  let footerIndent: number | undefined

  for (const [index, line] of lines.entries()) {
    const body = line.trimStart()
    const indent = line.length - body.length
    while (ancestors.length && ancestors.at(-1)!.indent >= indent) {
      ancestors.pop()
    }
    parents[index] = ancestors.at(-1)?.index ?? -1
    ancestors.push({ index, indent })

    if (priorityIndent !== undefined && indent <= priorityIndent) {
      priorityIndent = undefined
    }
    if (/^- (?:alert|alertdialog|dialog|status|log)\b/i.test(body)) {
      priorityIndent ??= indent
    }
    if (priorityIndent !== undefined) {
      priority.push(index)
    }
    if (mainIndent !== undefined && indent <= mainIndent) {
      mainIndent = undefined
    }
    if (/^- main\b/i.test(body)) {
      mainIndent ??= indent
    }
    if (mainIndent !== undefined) {
      main.push(index)
    }
    if (footerIndent !== undefined && indent <= footerIndent) {
      footerIndent = undefined
    }
    if (/^- contentinfo\b/i.test(body)) {
      footerIndent ??= indent
    }
    if (footerIndent !== undefined) {
      footer.add(index)
    }
  }

  const included = new Set<number>()
  const include = (index: number) => {
    const pending: number[] = []
    let needed = 0
    for (let ancestor = index; ancestor >= 0 && !included.has(ancestor); ancestor = parents[ancestor]!) {
      pending.push(ancestor)
      needed += lines[ancestor]!.length + 1
    }
    if (needed <= remaining) {
      remaining -= needed
      for (const index of pending) {
        included.add(index)
      }
    }
  }
  priority.forEach(include)
  // Content gets most of what is left, not all: the page chrome holds the controls that change the view.
  if (main.length && main.length < lines.length) {
    const forOthers = Math.round(remaining * 0.3)
    remaining -= forOthers
    main.forEach(include)
    remaining += forOthers
  }
  for (const index of lines.keys()) {
    if (!footer.has(index)) include(index)
  }
  footer.forEach(include)

  // The largest cut subtrees, by name: "the message list is missing" tells the agent what to scope to.
  const cutSizes = new Map<number, number>()
  for (const index of lines.keys()) {
    if (included.has(index)) {
      continue
    }
    // Count a cut line under its nearest named ancestor: that is the region an agent can scope to.
    let top = parents[index]!
    while (top >= 0 && !SNAPSHOT_LINE.exec(lines[top]!)?.[3] && parents[top]! >= 0) {
      top = parents[top]!
    }
    if (top < 0) {
      top = index
    }
    cutSizes.set(top, (cutSizes.get(top) ?? 0) + 1)
  }
  const cut = [...cutSizes]
    .filter(([, size]) => size >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([index, size]) => {
      const match = SNAPSHOT_LINE.exec(lines[index]!)
      const name = match?.[3] ? ` "${match[3].length > 30 ? `${match[3].slice(0, 30)}…` : match[3]}"` : ''
      return `${match?.[2] ?? 'region'}${name} (${size} lines)`
    })
  // A ready call for the largest cut region that Playwright can find by role and name.
  const largest = [...cutSizes]
    .filter(([, size]) => size >= 3)
    .sort((a, b) => b[1] - a[1])
    .map(([index]) => SNAPSHOT_LINE.exec(lines[index]!))
    .find((match) => match?.[3] && LOCATABLE_REGION_ROLES.has(match[2]!.replace(/:$/, '')))
  const readCall = (() => {
    if (!largest) {
      return ''
    }
    const name = largest[3]!.replace(/\\(.)/g, '$1').slice(0, 40).replace(/[\\']/g, (char) => `\\${char}`)
    return `\n[Read it: snapshot({ locator: page.getByRole('${largest[2]!.replace(/:$/, '')}', { name: '${name}' }).first() })]`
  })()
  const cutNote = cutRoom && cut.length ? `\n[Cut: ${cut.join(', ')}]`.slice(0, cutRoom) + readCall : ''
  return [...lines.filter((_, i) => included.has(i)), notice(originalLineCount - included.size)].join('\n') + cutNote
}

const SNAPSHOT_LINE = /^(\s*)- ([^\s"]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/
const EMPTY_LEAF_ROLES = new Set(['status', 'alert', 'log', 'labeltext'])
const EMPTY_CONTAINER_ROLES = new Set(['group', 'generic', 'toolbar', 'tablist', 'tabpanel', 'list', 'region', 'navigation'])
const UNNAMED_CONTAINER_ROLES = new Set(['row', 'rowgroup', 'grid', 'table', 'listitem'])
const NUMBERED_GRID_ROLES = new Set(['button', 'gridcell', 'link'])
/** Roles that page.getByRole finds and that hold a region worth a snapshot of its own. */
const LOCATABLE_REGION_ROLES = new Set(['list', 'listbox', 'tree', 'grid', 'treegrid', 'table', 'navigation', 'main', 'region', 'toolbar', 'tablist', 'tabpanel', 'dialog', 'group', 'log', 'menu', 'feed', 'complementary', 'form', 'article'])
const NUMBERED_GRID_MIN = 15
const MAX_CONDENSED_NAME_CHARS = 120
const REPEATED_CONTROLS_KEPT = 3

/**
 * Make room in a snapshot that does not fit its budget. Large web apps spend most of it on toolbars: disabled
 * buttons, the same per-row button on every row, empty status regions and deep indentation. Only lines without
 * children are dropped, so every kept control still sits under its real ancestors.
 */
export function condenseSnapshotLines(input: string[]): { lines: string[]; disabled: number; repeated: number; empty: number } {
  const counts = { disabled: 0, repeated: 0, empty: 0 }
  type Node = { body: string; role: string; name?: string; rest: string; children: Node[] }

  // Parents come from indentation: the nearest line above with a smaller indent.
  const roots: Node[] = []
  const stack: Array<{ indent: number; node: Node }> = []
  for (const line of input) {
    const body = line.trimStart()
    const indent = line.length - body.length
    const match = SNAPSHOT_LINE.exec(body)
    const node: Node = { body, role: (match?.[2] ?? '').replace(/:$/, ''), name: match?.[3], rest: match?.[4] ?? '', children: [] }
    while (stack.length && stack.at(-1)!.indent >= indent) {
      stack.pop()
    }
    ;(stack.at(-1)?.node.children ?? roots).push(node)
    stack.push({ indent, node })
  }

  const hasRef = (node: Node) => /@\w+/.test(node.rest)
  // Day cells of a date grid ("1, May, 2030") and page-number rows ("7") differ only in their digits.
  // One number inside a longer name ("Order 1042") is content, not a grid.
  const numberedKey = (node: Node) => {
    if (node.name === undefined || !NUMBERED_GRID_ROLES.has(node.role) || !hasRef(node)) {
      return undefined
    }
    const isDateLike = (node.name.match(/\d+/g) ?? []).length >= 2 || /^\d+$/.test(node.name.trim())
    return isDateLike ? `${node.role} ${node.name.replace(/\d+/g, '#')}` : undefined
  }
  const numbered = new Map<string, number>()
  const countNumbered = (nodes: Node[]) => {
    for (const node of nodes) {
      const key = node.children.length === 0 ? numberedKey(node) : undefined
      if (key) numbered.set(key, (numbered.get(key) ?? 0) + 1)
      countNumbered(node.children)
    }
  }
  countNumbered(roots)
  const seen = new Map<string, number>()
  const condense = (nodes: Node[], parent?: Node): Node[] => {
    return nodes.flatMap((node) => {
      // A disabled control cannot be used, and neither can its tooltip text.
      if (/\[disabled\]/.test(node.rest)) {
        counts.disabled++
        return []
      }
      const childrenBefore = node.children.length
      const disabledBefore = counts.disabled
      // A row named by joining the names of its cells says everything twice.
      const [first, second] = node.children
      if (node.name && !hasRef(node) && first?.name && second?.name && node.name.startsWith(first.name) && node.name.includes(second.name)) {
        node.body = node.body.replace(`"${node.name}"`, () => '').replace(/\s+/g, ' ').replace(' :', ':')
        node.name = undefined
      }
      node.children = condense(node.children, node)
      if (node.children.length === 0) {
        const isEmptyRegion = node.name === undefined && EMPTY_LEAF_ROLES.has(node.role) && !hasRef(node)
        // Text that is only an ellipsis or a separator.
        const isEmptyText = node.role === 'text' && node.name !== undefined && !/[\p{L}\p{N}]/u.test(node.name)
        // An icon or label that repeats the name of the control it sits in, or a part of it.
        const repeatsParent = !!node.name && !hasRef(node) && !!parent?.name?.includes(node.name)
        // A group left with nothing in it: unnamed, or a toolbar section whose buttons were all disabled.
        // A named group that never had children is content, such as a chat message.
        const emptiedByDisabled = childrenBefore > 0 && counts.disabled - disabledBefore >= childrenBefore
        const isEmptyContainer =
          !hasRef(node) &&
          (node.name === undefined
            ? EMPTY_CONTAINER_ROLES.has(node.role) || UNNAMED_CONTAINER_ROLES.has(node.role)
            : EMPTY_CONTAINER_ROLES.has(node.role) && emptiedByDisabled)
        if (isEmptyRegion || isEmptyText || repeatsParent || isEmptyContainer) {
          counts.empty++
          return []
        }
        if (node.name !== undefined && hasRef(node)) {
          const gridKey = numberedKey(node)
          const key = gridKey && (numbered.get(gridKey) ?? 0) >= NUMBERED_GRID_MIN ? gridKey : `${node.role} ${node.name}`
          const count = (seen.get(key) ?? 0) + 1
          seen.set(key, count)
          if (count > REPEATED_CONTROLS_KEPT) {
            counts.repeated++
            return []
          }
        }
      }
      // A wrapper that only repeats the name of its single child adds a line and a level.
      const [only] = node.children
      if (node.children.length === 1 && node.name !== undefined && !hasRef(node) && only!.name === node.name) {
        return [only!]
      }
      return [node]
    })
  }

  const lines: string[] = []
  // Only plain data cells qualify. Keep both endpoints and describe the exact change between them.
  const nextRowColumn = (a: Node, b: Node): number => {
    if (a.body !== '- row:' || b.body !== '- row:' || a.children.length !== b.children.length) return -1
    let column = -1
    for (let i = 0; i < a.children.length; i++) {
      const left = a.children[i]!, right = b.children[i]!
      if (left.role !== 'cell' || right.role !== 'cell' || left.name === undefined || right.name === undefined ||
          left.rest || right.rest || left.children.length || right.children.length) return -1
      if (left.name === right.name) continue
      const digits = /[0-9]+$/.exec(left.name)
      if (column !== -1 || !digits || !Number.isSafeInteger(Number(digits[0]) + 1) ||
          String(Number(digits[0])) !== digits[0] ||
          right.name !== left.name.slice(0, digits.index) + String(Number(digits[0]) + 1)) return -1
      column = i
    }
    return column
  }
  const render = (nodes: Node[], depth: number, parentRole?: string) => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!
      let body = node.body
      if (node.role !== 'text') {
        // Only controls: the name of a paragraph or a message is the content the agent came to read.
        if (hasRef(node) && node.name !== undefined && node.name.length > MAX_CONDENSED_NAME_CHARS) {
          const head = node.name.slice(0, MAX_CONDENSED_NAME_CHARS).replace(/\\$/, '')
          body = body.replace(`"${node.name}"`, () => `"${head}…"`)
        }
        body = body.replace(/:$/, '') + (node.children.length ? ':' : '')
      }
      lines.push('  '.repeat(depth) + body)
      render(node.children, depth + 1, node.role)
      if ((parentRole === 'table' || parentRole === 'rowgroup') && node.role === 'row' && i + 3 < nodes.length) {
        const column = nextRowColumn(node, nodes[i + 1]!)
        if (column < 0) continue
        let last = i + 1
        while (last + 1 < nodes.length && nextRowColumn(nodes[last]!, nodes[last + 1]!) === column) last++
        if (last - i >= 3) {
          lines.push('  '.repeat(depth) + `[${last - i - 1} intervening rows: column ${column + 1} increments by 1; other cells identical]`)
          i = last - 1
        }
      }
    }
  }
  render(condense(roots), 0)

  return { lines, ...counts }
}

/** Matching snapshot lines with context. Strings match case-insensitively. */
/** The top-level alternatives of a pattern, "To|(?:Cc|Bcc)" giving "To" and "(?:Cc|Bcc)"; one when there is no "|". */
export function splitAlternatives(source: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inClass = false
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (char === '\\') {
      i++
    } else if (inClass) {
      inClass = char !== ']'
    } else if (char === '[') {
      inClass = true
    } else if (char === '(') {
      depth++
    } else if (char === ')') {
      depth--
    } else if (char === '|' && depth === 0) {
      parts.push(source.slice(start, i))
      start = i + 1
    }
  }
  parts.push(source.slice(start))
  return parts.length > 1 ? parts.filter(Boolean) : []
}

export function searchSnapshot({ snapshot, search }: { snapshot: string; search: string | RegExp }): string {
  const lines = snapshot.split('\n')
  const needle = typeof search === 'string' ? search.toLowerCase() : ''
  const isMatch = (line: string) => {
    // A ref is an address, not content: "@" or "e12" must not match every control.
    const text = line.replace(/ @e\d+\b/g, '')
    if (typeof search === 'string') {
      return text.toLowerCase().includes(needle)
    }
    // The name alone too, so an anchored pattern such as /^To/ finds textbox "To".
    const name = text.match(/^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/)?.[1] ?? text.match(/^\s*- [\w-]+: (.*)$/)?.[1]
    // A /g or /y regex keeps lastIndex between test() calls and skips matches
    search.lastIndex = 0
    if (search.test(text)) {
      return true
    }
    search.lastIndex = 0
    return name !== undefined && search.test(name)
  }
  // A list marker ("•", "1.") is decoration: a broad search such as /./ filled its whole output with them.
  const matchIndices = lines.flatMap((line, i) => (!/^\s*- listmarker\b/.test(line) && isMatch(line) ? [i] : []))
  if (matchIndices.length === 0) {
    // A guessed name usually shares a word with the real one: show controls that have one.
    const words = ((typeof search === 'string' ? search : search.source).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).slice(0, 8)
    const near = lines
      .filter((line) => / @e\d+\b/.test(line))
      .map((line) => line.trim().replace(/^- /, '').replace(/:$/, ''))
      .filter((line) => {
        const name = line.match(/"((?:[^"\\]|\\.)*)"/)?.[1]?.toLowerCase()
        return name !== undefined && name.length <= 60 && words.some((word) => name.split(/[^\p{L}\p{N}]+/u).some((part) => part.length >= 3 && (part.startsWith(word) || word.startsWith(part))))
      })
      .slice(0, 8)
    return near.length ? `No matches found. Controls that share a word with it: ${near.join(', ')}` : 'No matches found'
  }

  // In a tree the lines above a match that matter are its ancestors, which say where it is. Its
  // neighbours are other controls: showing them spent the output on the page chrome.
  const isTree = lines.filter((line) => /^\s*- /.test(line)).length * 2 > lines.length
  // With more matches than fit, a control is the likelier target than a description line.
  // A line whose whole name is the search, such as textbox "To" for /To|Cc/, comes before names that only contain it.
  const single = typeof search === 'string' ? undefined : new RegExp(search.source, search.flags.replace(/[gy]/g, ''))
  const isWholeName = (line: string) => {
    const name = line.match(/^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/)?.[1]
    // A name without a letter or a digit ("•", "|") is no control the search names.
    if (name === undefined || !/[\p{L}\p{N}]/u.test(name)) {
      return false
    }
    return single ? single.exec(name)?.[0] === name : name.toLowerCase() === needle
  }
  // Then what lies in the main content, a dialog or a form, before the page's bars and menus: short words
  // such as "To" or "Send" match many controls of the chrome around the part the agent works in.
  const inWorkArea = new Set<number>()
  if (isTree) {
    const stack: Array<{ indent: number; work: boolean }> = []
    lines.forEach((line, i) => {
      const indent = line.search(/\S/)
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop()
      if (stack.some((entry) => entry.work)) inWorkArea.add(i)
      stack.push({ indent, work: /^\s*- (?:main|dialog|alertdialog|form)\b/.test(line) })
    })
  }
  const rank = (i: number) => (isWholeName(lines[i]!) ? 0 : 4) + (inWorkArea.has(i) ? 0 : 2) + (/ @e\d+\b/.test(lines[i]!) ? 0 : 1)
  const wholeNames = isTree ? matchIndices.filter((i) => rank(i) < 4).slice(0, SNAPSHOT_SEARCH_MAX_TREE_MATCHES).length : 0
  const shown = isTree
    ? [...matchIndices]
        .sort((a, b) => rank(a) - rank(b) || a - b)
        .slice(0, SNAPSHOT_SEARCH_MAX_TREE_MATCHES)
        .sort((a, b) => a - b)
    : matchIndices.slice(0, SNAPSHOT_SEARCH_MAX_MATCHES)
  const includedLines = new Set<number>()
  for (const idx of shown) {
    if (isTree) {
      includedLines.add(idx)
      // A matched cell comes with the rest of its row: a label cell's value is the next cell.
      if (/^\s*- (?:cell|gridcell|rowheader)\b/.test(lines[idx]!)) {
        const cellIndent = lines[idx]!.search(/\S/)
        let row = idx - 1
        while (row >= 0 && lines[row]!.search(/\S/) >= cellIndent) row--
        if (row >= 0 && /^\s*- row\b/.test(lines[row]!)) {
          const rowIndent = lines[row]!.search(/\S/)
          for (let i = row + 1; i < lines.length && lines[i]!.search(/\S/) > rowIndent; i++) includedLines.add(i)
        }
      }
      // A label in its own text line ("Total Paid", "Confirmation #") has its value in the next one: show it.
      const next = lines[idx + 1]
      if (/^\s*- text: /.test(lines[idx]!) && next !== undefined && /^\s*- text: /.test(next) && next.search(/\S/) === lines[idx]!.search(/\S/)) {
        includedLines.add(idx + 1)
      }
      let indent = lines[idx]!.search(/\S/)
      for (let i = idx - 1; i >= 0 && indent > 0; i--) {
        const lineIndent = lines[i]!.search(/\S/)
        if (lineIndent >= 0 && lineIndent < indent) {
          includedLines.add(i)
          indent = lineIndent
        }
      }
      continue
    }
    const start = Math.max(0, idx - SNAPSHOT_SEARCH_CONTEXT_LINES)
    const end = Math.min(lines.length - 1, idx + SNAPSHOT_SEARCH_CONTEXT_LINES)
    for (let i = start; i <= end; i++) {
      includedLines.add(i)
    }
  }

  const total = matchIndices.length
  // Each alternative of a pattern such as /To|Attach|Send/ that matched nothing: a guessed name, said plainly.
  const missing =
    single === undefined
      ? []
      : splitAlternatives(single.source).filter((alternative) => {
          let part: RegExp
          try {
            part = new RegExp(alternative, single.flags)
          } catch {
            return false
          }
          return !matchIndices.some((i) => {
            const text = lines[i]!.replace(/ @e\d+\b/g, '')
            const name = text.match(/^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/)?.[1]
            return part.test(text) || (name !== undefined && part.test(name))
          })
        })
  const missingNote = missing.length ? ` Nothing matched ${missing.map((alternative) => `/${alternative}/`).join(', ')}.` : ''
  const header =
    (total > shown.length
      ? `${total} matches (showing ${shown.length}${wholeNames ? `, the ${wholeNames} whose whole name matches among them` : ''}). Use a more specific search to see the rest.`
      : `${total} ${total === 1 ? 'match' : 'matches'}`) + missingNote
  const result: string[] = [header]
  const sortedIndices = [...includedLines].sort((a, b) => a - b)
  for (let i = 0; i < sortedIndices.length; i++) {
    const lineIdx = sortedIndices[i]
    if (!isTree && i > 0 && sortedIndices[i - 1] !== lineIdx - 1) {
      result.push('---')
    }
    // A match shows where a thing is. A name that is a whole message or row is cut: a snapshot of that
    // element has all of it.
    const line = lines[lineIdx]!
    result.push(isTree ? line.replace(/"((?:[^"\\]|\\.){160})(?:[^"\\]|\\.)+"/, (_, head) => `"${head}…"`) : line)
  }
  return result.join('\n')
}

/** Answers to each watched dialog; a waitForEvent('dialog') listens without answering, so listeners alone overcount. */
const DIALOG_ANSWERS_PATCHED = Symbol('dialogAnswersPatched')
type DialogWatch = {
  count: number
  onSecond?: () => void
  onAnswer: (method: string, value: unknown) => void
  onFailure: (method: string) => void
}
const dialogAnswers = new WeakMap<object, DialogWatch>()
function watchDialogAnswers(dialog: object, watch: Omit<DialogWatch, 'count'>): void {
  const proto = Object.getPrototypeOf(dialog)
  if (proto && !proto[DIALOG_ANSWERS_PATCHED]) {
    proto[DIALOG_ANSWERS_PATCHED] = true
    for (const method of ['accept', 'dismiss']) {
      const original = proto[method]
      if (typeof original !== 'function') continue
      proto[method] = function (this: object, ...args: unknown[]) {
        const watch = dialogAnswers.get(this)
        if (!watch) return original.apply(this, args)
        if (++watch.count === 2) watch.onSecond?.()
        return original.apply(this, args).then(
          (result: unknown) => { watch.onAnswer(method, args[0]); return result },
          (error: unknown) => { watch.onFailure(method); throw error },
        )
      }
    }
  }
  dialogAnswers.set(dialog, { count: 0, ...watch })
}

/** A borrowed CDP session can outlive its tab. Its log callbacks must not retain the closed page. */
function listenForPageLog<K extends 'Runtime.exceptionThrown' | 'Runtime.consoleAPICalled'>(
  page: Page,
  cdp: ICDPSession,
  event: K,
  listener: (params: ProtocolMapping.Events[K][0]) => void,
): void {
  if (page.isClosed()) return
  cdp.on(event, listener)
  page.once('close', () => cdp.off(event, listener))
}

export class PlaywrightExecutor {
  private isConnected = false
  private browser: Browser | null = null
  private context: BrowserContext | null = null

  private userState: Record<string, any> = {}
  private browserLogs: Map<Page, string[]> = new Map()
  // Tracks the index up to which getLatestLogs({ sinceLastCall: true }) has
  // returned logs. 0 means "return everything" (first call gets full buffer).
  // When addBrowserLog shifts old entries (cap at MAX_LOGS_PER_PAGE), cursors
  // are decremented so they stay in sync with the array.
  private pageLogCursor: Map<Page, number> = new Map()
  private lastSnapshots: WeakMap<Page, Map<string, string>> = new WeakMap()
  private lastRefToLocator: WeakMap<Page, Map<string, string>> = new WeakMap()
  private snapshotReferences = new WeakMap<Page, PageSnapshotReferences>()
  private nextSnapshotReference = 1
  private lastScreenshotHashes = new WeakMap<Page, Map<string, string>>()
  private pageDocumentGenerations: WeakMap<Page, number> = new WeakMap()
  /** When the main frame of a page last navigated, so a snapshot taken right after can wait for the content. */
  private lastNavigationAt: WeakMap<Page, number> = new WeakMap()
  private lastLoadAt: WeakMap<Page, number> = new WeakMap()
  /** Snapshot cache keys whose last view was cut to maxChars, per page. */
  private cutSnapshotKeys: WeakMap<Page, Map<string, number>> = new WeakMap()
  /** Inline styles at the last snapshot of each page: a bar or a slider drawn with CSS changes nothing else. */
  private snapshotStyles: WeakMap<Page, Record<string, string>> = new WeakMap()
  /** When the main frame last requested a new document: an in-app address change requests none. */
  private lastDocumentAt: WeakMap<Page, number> = new WeakMap()
  /** When agent code last acted on or evaluated in a page, and last changed it. */
  private touchedAt: WeakMap<Page, number> = new WeakMap()
  private lastActionAt: WeakMap<Page, number> = new WeakMap()
  /** The state of each page before this execute's first action on it, to say what the actions changed. */
  private actionStates: Map<Page, PageActionState | undefined> | null = null
  /** Trusted input events each page had seen when this execute first clicked or typed in it. */
  private inputChecks: Map<Page, { base: number; at: number; done?: boolean; reported?: boolean } | undefined> | null = null
  /** Pages this execute dragged or pressed the mouse in by hand: checked for input that stopped coming through. */
  private mousePages: Set<Page> | null = null
  /** Fields this execute filled, checked again when it ends. */
  private filledFields: Array<{ page: Page; locator: Locator; text: string; url: string; at: number }> | null = null
  /** Script lines whose Enter sent a form in this call: a dialog over a later step is most likely its result. */
  private enterSubmits: string[] | null = null
  /** When this execute last clicked in each page. */
  private lastClickAt = new WeakMap<Page, number>()
  /** Completion time of the most recent successful click on each page in this execute. */
  private completedClicks: Map<Page, number> | null = null
  /** Values the agent's reads returned in this execute, shown if the script then fails. */
  private readValues: string[] | null = null
  /** Dialogs the agent's own handler answered in this execute, per page, as "confirm \"…\" accepted". */
  private answeredDialogs: Map<Page, string[]> | null = null

  private fixedWaitHintShown = false

  private onAgentAction = async (page: Page, method: string, args?: unknown[], frame?: unknown): Promise<void | (() => Promise<void>)> => {
    if (method === 'enterKey') {
      // Counted in the isolated world: the page sees neither the listener nor the counter.
      const target = (args?.[1] as Frame | undefined) ?? page.mainFrame()
      const before = await evaluateIsolated({ target, fn: watchSubmits, arg: true }).catch(() => null)
      if (!before) return
      const line = String(args?.[0] ?? '')
      return async () => {
        const after = await evaluateIsolated({ target, fn: watchSubmits, arg: false }).catch(() => null)
        if (!after || after.count <= before.count) return
        this.enterSubmits?.push(line)
        this.enqueueWarning(`Enter${line ? ` (line ${line})` : ''} in ${before.field ? `field "${before.field}"` : 'the focused element'} submitted its form${after.form ? ` (${after.form})` : ''}. If it was meant to pick an option or confirm a value, click the option or press Tab instead.`)
      }
    }
    if (method === 'typingIgnored') {
      this.enqueueWarning(`keyboard typing into the focused field (${String(args?.[0]).slice(0, 60)}) left its value unchanged: the field ignores typed keys (often a date picker or a masked input). Try locator.fill(), or pick the value in the widget's popup.`)
      return
    }
    if (method === 'typedAppended') {
      this.enqueueWarning(`The typed text went next to the field's old text ("${args?.[0]}" became "${args?.[1]}"): select-all did not reach this input. Use fill() with the whole value, or clear it first with locator.fill(''): a widget can block select-all whatever the key (on macOS Control+a only moves to the line start).`)
      return
    }
    if (method === 'typingLost') {
      this.enqueueWarning(`keyboard.type: ${args?.[0]} keys typed, but the fields took only ${args?.[1]}: the field holds fewer characters, or focus moves to the next box by itself and keys typed faster than it moves were lost. Type one key at a time, e.g. keyboard.type(text, { delay: 150 }), or fill each field.`)
      return
    }
    if (method === 'dragByEvents') {
      this.enqueueWarning('dragTo: the source and the target do not fit on one screen, so the drop was done with the page\'s drag events (dragstart, dragover, drop). Check that the page shows the result.')
      return
    }
    if (method === 'rawMouse') {
      this.mousePages?.add(page)
      return
    }
    if (method === 'staleTextWait') {
      this.enqueueWarning(`${String(args?.[0]).slice(0, 100)}.waitFor() returned at once: its text ${JSON.stringify(args?.[1])} was on the page before the last action, so it may be instructions or an old value, not the result. Wait for a change: a locator for the result's own element, or page.waitForFunction on its value.`)
      return
    }
    if (method === 'readValue') {
      const list = this.readValues
      if (list && list.length < 8) {
        const value = JSON.stringify(args?.[2]) ?? 'undefined'
        list.push(`${String(args?.[0]).slice(0, 80)}.${args?.[1]}() → ${value.length > 100 ? value.slice(0, 100) + '…' : value}`)
      }
      return
    }
    if (method === 'shadowText') {
      const texts = (args?.[2] as string[]) ?? []
      this.enqueueWarning(`${String(args?.[0]).slice(0, 100)}.${args?.[1]}() leaves out text inside shadow roots: ${texts.map((text) => JSON.stringify(text)).join(', ')}. Locators reach into open shadow roots: read the host's own element, e.g. page.locator('<host> p').innerText(), or snapshot({ page, search }).`)
      return
    }
    if (method === 'emptyRead') {
      this.enqueueWarning(`${String(args?.[0]).slice(0, 120)} matched no elements, so ${args?.[1]}() returned []. Check the selector against a snapshot, or wait for the elements first.`)
      return
    }
    if (method === 'filled') {
      this.filledFields?.push({ page, locator: args?.[1] as Locator, text: String(args?.[0]), url: page.url(), at: Date.now() })
      return
    }
    if (method === 'fillHadNoEffect') {
      // fill() set the value and the page took it back: a masked or covered field, or one that only takes keys.
      this.enqueueWarning(`fill() on ${String(args?.[0]).slice(0, 120)} returned, but the field is still empty: the page cleared it or takes typing only. Click it, type with pressSequentially(), then check inputValue().`)
      return
    }
    let markInputDone: (() => Promise<void>) | undefined
    if (INPUT_CHECK_METHODS.has(method) && this.inputChecks && (!frame || frame === page.mainFrame())) {
      if (!this.inputChecks.has(page)) {
        this.inputChecks.set(page, undefined)
        const base = (await evaluateIsolated({ target: page, fn: countTrustedInput }).catch(() => -1)) as number
        if (base >= 0) this.inputChecks.set(page, { base, at: Date.now() })
      }
      // Only a call that returned without error sent its input.
      const check = this.inputChecks.get(page)
      if (check) markInputDone = async () => { check.done = true }
    }
    if (method === 'waitForTimeout') {
      return this.watchFixedWait(page, Number(args?.[0]))
    }
    if (method === 'goto' && this.navigationStartHosts) {
      // Each goto starts anew: a script that visits several sites should hear only where one of them ended.
      try {
        this.navigationStartHosts.set(page, new URL(String(args?.[0]), page.url()).host)
      } catch {}
    }
    this.touchedAt.set(page, Date.now())
    if (!ACTION_METHODS.has(method)) {
      return
    }
    this.lastActionAt.set(page, Date.now())
    if (this.actionStates && !this.actionStates.has(page)) {
      this.actionStates.set(page, undefined)
      this.actionStates.set(page, await capturePageActionState(page).catch(() => undefined))
    }
    // Only a click that went through: a click that failed did nothing on purpose.
    return async () => {
      // A click or a key (Enter in a tag or search box) after a fill may hand the value to the page, which clears the field.
      const isClick = CLICK_METHODS.has(method)
      if (isClick || method === 'press') {
        const completedAt = Date.now()
        this.lastClickAt.set(page, completedAt)
        if (isClick) this.completedClicks?.set(page, completedAt)
      }
      await markInputDone?.()
    }
  }

  /**
   * A fixed wait of 2 s or more: watch the page while it runs, and say once per session when the page held
   * still long before the wait ended, so the agent learns to wait for the page instead of the clock.
   */
  private watchFixedWait(page: Page, ms: number): (() => Promise<void>) | undefined {
    if (!Number.isFinite(ms) || ms < FIXED_WAIT_HINT_MIN_MS || this.fixedWaitHintShown) {
      return undefined
    }
    const started = Date.now()
    let lastChange = started
    let last = ''
    let done = false
    const sampling = (async () => {
      while (!done && Date.now() - started < ms) {
        const size = await evaluateIsolated({
          target: page,
          fn: () => {
            const doc = (globalThis as any).document
            return `${doc.getElementsByTagName('*').length}:${doc.body?.textContent?.length ?? 0}`
          },
        }).catch(() => last)
        if (size !== last) {
          last = size
          lastChange = Date.now()
        }
        await sleep(250)
      }
    })()
    return async () => {
      done = true
      await sampling
      const stillAfter = lastChange - started
      if (ms - stillAfter >= FIXED_WAIT_HINT_SPARE_MS && !this.fixedWaitHintShown) {
        this.fixedWaitHintShown = true
        this.enqueueWarning(
          `waitForTimeout(${ms}) went on ${((ms - stillAfter) / 1000).toFixed(1)} s after the page stopped changing. await waitForSettled({ page }) returns as soon as it holds still; or wait for the element you need.`,
        )
      }
    }
  }

  /** One line per page that this execute acted on, with what changed: address, new status, dialogs, focus. */
  private async describeActionEffects(): Promise<string> {
    const states = this.actionStates ?? new Map<Page, PageActionState | undefined>()
    if (states.size === 0 && !this.mousePages?.size) {
      return ''
    }
    const lines: string[] = [...(await this.describeLostInput()), ...(await this.describeHeldMouse()), ...(await this.describeUndoneFills())]
    for (const [page, before] of states) {
      if (!before || page.isClosed()) {
        continue
      }
      // An action's effect, such as a status or a dialog, comes a moment after it returns.
      const lastActionAt = this.lastActionAt.get(page) ?? 0
      let since = Date.now() - lastActionAt
      if (since < ACTION_EFFECT_EARLY_MS) await sleep(ACTION_EFFECT_EARLY_MS - since)
      let after = await capturePageActionState(page).catch(() => undefined)
      if (!after) {
        continue
      }
      let parts = describeStateChange(before, after)
      // Most useful actions change the page right away. Return their feedback as soon as it is confirmed;
      // keep the full window when nothing changed yet, since some forms update after a short request.
      since = Date.now() - lastActionAt
      // A click can spend its entire feedback window waiting for the control to become actionable.
      // The page may create its first live region only after the click is delivered.
      const completedClickAt = this.completedClicks?.get(page)
      const clickedAt = completedClickAt !== undefined ? this.lastClickAt.get(page) : undefined
      const focusOnly = parts.length === 1 && after.focus && after.focus !== before.focus
      const slowClick = completedClickAt !== undefined && completedClickAt - lastActionAt >= ACTION_EFFECT_WAIT_MS
      const confirmStatus = clickedAt !== undefined && clickedAt >= lastActionAt
        && (slowClick || before.hasLiveRegion || after.hasLiveRegion)
        && (!parts.length || after.liveRegionBusy || (focusOnly && clickedAt - lastActionAt >= ACTION_EFFECT_WAIT_MS))
        && before.url === after.url && before.dialogs.join('\n') === after.dialogs.join('\n')
      const remaining = ACTION_EFFECT_WAIT_MS - (confirmStatus ? Date.now() - clickedAt : since)
      // When the DOM signature already changed and neither a live region nor an in-flight request is pending,
      // the action's effect has already landed; skip sleeping out the rest of the 400ms no-change window.
      const domAlreadyChanged = Boolean(before.signature && before.signature !== after.signature) && getNetworkActivity(page).inFlight === 0
      if (remaining > 0 && (confirmStatus || (!parts.length && !domAlreadyChanged))) {
        await sleep(remaining)
        after = await capturePageActionState(page).catch(() => undefined)
        if (!after) continue
        parts = describeStateChange(before, after)
      }
      if (after.liveRegionBusy && clickedAt !== undefined) parts.push('live region is still busy')
      parts.push(...(this.answeredDialogs?.get(page) ?? []).slice(0, 3))
      const bars = before.styles && after.styles ? describeBarChanges(before.styles, after.styles) : ''
      if (bars) parts.push(bars)
      // A submit or a button that did nothing at all: agents read on as if it had worked.
      if (!parts.length && this.completedClicks?.has(page) && before.signature && before.signature === after.signature) {
        parts.push('nothing on the page changed')
      }
      if (parts.length > 0) {
        lines.push(`[After your actions${states.size > 1 ? ` on ${shortUrl(after.url, after.url)}` : ''}: ${parts.join(' · ')}]`)
      }
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : ''
  }

  /** Invalid fields and error texts observed after waiting for navigation. */
  private async describeNavigationMessages(): Promise<string> {
    const pages = [...(this.actionStates?.keys() ?? [])].filter((page) => !page.isClosed()).slice(0, 3)
    const states = await Promise.all(pages.map((page) => capturePageActionState(page).catch(() => undefined)))
    const shown = states.flatMap((state) => [...(state?.invalid ?? []).map((name) => `invalid field "${name}"`), ...(state?.errors ?? []).map((text) => `error "${text}"`)]).slice(0, 3)
    return shown.length ? ` The page shows ${shown.join(', ')}.` : ''
  }

  /** A drag done in this call that left Chrome in a drag: input stops reaching the page until the mouse is let go. */
  private async describeHeldMouse(): Promise<string[]> {
    const lines: string[] = []
    for (const page of this.mousePages ?? []) {
      if (page.isClosed() || this.inputChecks?.get(page)?.reported) continue
      if (await inputComesThrough(page)) continue
      await releaseMouse(page)
      lines.push(
        (await inputComesThrough(page))
          ? '[WARNING: a drag in this call left the mouse held and the page stopped taking input; the mouse is released now. If the drop did not happen, the page may need its drag events from a script (dragstart, dragover, drop with a DataTransfer).]'
          : `[WARNING: after a drag in this call the page takes no input any more. Go on in a new tab: state.page = await context.newPage(); await state.page.goto(${JSON.stringify(page.url())}).]`,
      )
    }
    return lines
  }

  /** Fields this call filled that are empty again now: a widget (a date picker) took the value back on blur. */
  private async describeUndoneFills(): Promise<string[]> {
    const undone: string[] = []
    for (const { page, locator, text, url, at } of this.filledFields ?? []) {
      // A form that sent its values (a click after the fill) or moved on clears its fields: that is no lost value.
      if (page.isClosed() || page.url() !== url || (this.lastClickAt.get(page) ?? 0) > at || (this.lastDocumentAt.get(page) ?? 0) > (this.lastActionAt.get(page) ?? 0)) continue
      const value = await scriptActions
        // A type-ahead input empties itself once an option is picked: that is how it works, not a lost value.
        .exit(() => locator.first().evaluate((el: any) => ('value' in el && el.checkVisibility?.() !== false && el.getAttribute('role') !== 'combobox' && !el.getAttribute('aria-autocomplete') ? String(el.value) : null), undefined, { timeout: 500 }))
        .catch(() => null)
      if (value === '' && !undone.includes(text)) undone.push(text)
    }
    return undone.slice(0, 3).map((text) => `[WARNING: ${text.slice(0, 100)} was filled in this call and is empty again: the page took the value back, often a date picker on blur. Type it with click() and pressSequentially(), press Tab, then check inputValue().]`)
  }

  /**
   * A warning per page whose clicks and keys of this call reached none of it. A mouse button an earlier failed
   * drag left down blocks them, and letting go of it fixes that. Chrome also stops passing input to some pages'
   * renderer for good (seen after a navigation inside the page): a new tab gets it again, a reload does not.
   */
  private async describeLostInput(): Promise<string[]> {
    const lines: string[] = []
    for (const [page, check] of this.inputChecks ?? []) {
      // A new document has a new counter; a page that loaded one took the input that loaded it.
      if (!check?.done || check.reported || page.isClosed() || (this.lastDocumentAt.get(page) ?? 0) > check.at) continue
      const lastActionAt = this.lastActionAt.get(page) ?? 0
      let since = Date.now() - lastActionAt
      if (since < ACTION_EFFECT_EARLY_MS) await sleep(ACTION_EFFECT_EARLY_MS - since)
      let count = (await evaluateIsolated({ target: page, fn: readTrustedInput }).catch(() => -1)) as number
      since = Date.now() - lastActionAt
      if (count === check.base && since < ACTION_EFFECT_WAIT_MS) {
        await sleep(ACTION_EFFECT_WAIT_MS - since)
        count = (await evaluateIsolated({ target: page, fn: readTrustedInput }).catch(() => -1)) as number
      }
      if (count !== check.base) continue
      check.reported = true
      await releaseMouse(page)
      const back = await inputComesThrough(page)
      lines.push(
        back
          ? '[WARNING: the page received none of the clicks or keys of this call, so they did nothing. A mouse button left down by an earlier failed drag blocked them; it is released now and the page takes input again: repeat the step.]'
          : `[WARNING: the page received none of the clicks or keys of this call, so they did nothing. This tab has stopped taking input; a reload does not fix it. Go on in a new tab: state.page = await context.newPage(); await state.page.goto(${JSON.stringify(page.url())}), then repeat the step there.]`,
      )
    }
    return lines
  }

  private outputEvents: OutputEvent[] = []
  private shownPageErrors = new Set<string>()
  private shownSearchNotes = new WeakMap<Page, { generation: number; notes: Set<string> }>()
  private pageErrorOwnerShown = false
  private loadingErrorsShown = false
  private lostResultsShown = false

  /** Values the script read before it failed: a late error used to throw them away with the return value. */
  private readValuesNote(): string {
    const values = this.readValues ?? []
    return values.length ? `\n[Read before the error: ${values.join('; ')}]` : ''
  }

  /** Once a session: agents batched steps, returned the results at the end, and lost them all to a late error. */
  private lostResultsNote(logged: number): string {
    if (logged > 0 || this.lostResultsShown) return ''
    this.lostResultsShown = true
    return '\n[The steps before the error did run: their clicks and typing stay on the page, only their return values are lost. In a script of several steps, log each result as you get it with console.log(): logged lines print even when a later step throws.]'
  }
  private nextOutputEventId = 0
  private lastDeliveredOutputEventId = 0

  // Recording timestamp tracking: when recording is active, each execute()
  // call pushes {start, end} (seconds relative to recordingStartedAt).
  // Returned by the recording handle stop() so the model can speed up idle sections.
  private recordingStartedAt: number | null = null
  private executionTimestamps: Array<{ start: number; end: number }> = []
  private activeOutputScopes = new Set<OutputScope>()
  private pagesWithListeners = new WeakSet<Page>()
  /** Pages whose main frame navigated during the running execute script; null outside of one. */
  private navigatedPages: Set<Page> | null = null
  /** The host each page was first sent to in this execute, to say when it ended on another one. */
  private navigationStartHosts: Map<Page, string> | null = null
  private suppressPageCloseWarnings = false
  private operationTail: Promise<void> = Promise.resolve()
  /** Queued or running operations. Used with lastActivityAt for idle cleanup. */
  private pendingOperations = 0
  private lastActivityAt = Date.now()
  private disposing = false
  private disposePromise: Promise<void> | null = null
  /** Pending agent timers, cleared on reset and dispose. */
  private sandboxTimers = new Set<ReturnType<typeof setTimeout>>()
  private sandboxTimerGlobals = this.createSandboxTimerGlobals()

  private scopedFs: ScopedFS
  private sandboxedRequire: NodeRequire

  private cdpConfig: CdpConfig
  private logger: ExecutorLogger
  private sessionMetadata: SessionMetadata
  private sessionCwd: string | null
  private hasWarnedExtensionOutdated = false

  private ghostCursorController: GhostCursorController
  private patchright: boolean

  constructor(options: ExecutorOptions) {
    this.cdpConfig = options.cdpConfig
    this.logger = options.logger || { log: console.log, error: console.error }
    this.sessionMetadata = options.sessionMetadata || { extensionId: null, browser: null, profile: null }
    // Resolve cwd with cross-OS awareness (Windows CLI + Linux relay via WSL).
    // resolveSessionCwd handles WSL /mnt/ translation and rejects paths that
    // can't be resolved on the relay's platform to prevent mangled paths like
    // /home/user/C:\Users\... (see issue #107).
    const { cwd: resolvedCwd, warning: cwdWarning } = resolveSessionCwd(options.cwd)
    this.sessionCwd = resolvedCwd
    if (cwdWarning) {
      this.logger.log(`[session cwd] ${cwdWarning}`)
    }
    this.patchright = options.patchright ?? false
    // ScopedFS expects an array of allowed directories. If cwd is provided, use it; otherwise use defaults.
    this.scopedFs = new ScopedFS(
      this.sessionCwd ? [this.sessionCwd, '/tmp', os.tmpdir()] : undefined,
      this.sessionCwd || undefined,
    )
    this.sandboxedRequire = this.createSandboxedRequire(require)
    this.ghostCursorController = new GhostCursorController({
      logger: {
        error: (...args: unknown[]) => {
          this.logger.error(...args)
        },
      },
    })
  }

  /** Host timers for agent code. A throwing callback becomes a warning instead of killing the process. */
  private createSandboxTimerGlobals() {
    const timers = this.sandboxTimers
    const runCallback = ({ kind, callback, args }: { kind: string; callback: Function; args: unknown[] }) => {
      try {
        callback(...args)
      } catch (error) {
        const message = describeThrown(error)
        this.logger.error(`[sandbox] ${kind} callback threw:`, message)
        this.enqueueWarning(`${kind} callback threw: ${trimStackForAgent(message)}`, { fromAgentCode: true })
      }
    }
    const assertFunction = (callback: unknown) => {
      if (typeof callback !== 'function') {
        throw new TypeError('The "callback" argument must be a function')
      }
    }
    const clear = (timer: ReturnType<typeof setTimeout> | undefined) => {
      if (timer) {
        timers.delete(timer)
      }
      clearTimeout(timer)
    }
    return {
      setTimeout: (callback: Function, ms?: number, ...args: unknown[]) => {
        assertFunction(callback)
        const timer = setTimeout(() => {
          timers.delete(timer)
          runCallback({ kind: 'setTimeout', callback, args })
        }, ms)
        timers.add(timer)
        return timer
      },
      setInterval: (callback: Function, ms?: number, ...args: unknown[]) => {
        assertFunction(callback)
        const timer = setInterval(() => {
          runCallback({ kind: 'setInterval', callback, args })
        }, ms)
        timers.add(timer)
        return timer
      },
      clearTimeout: clear,
      clearInterval: clear,
    }
  }

  private clearSandboxTimers() {
    for (const timer of this.sandboxTimers) {
      clearTimeout(timer)
    }
    this.sandboxTimers.clear()
  }

  private createSandboxedRequire(originalRequire: NodeRequire): NodeRequire {
    const scopedFs = this.scopedFs
    const sandboxedRequire = ((id: string) => {
      if (!ALLOWED_MODULES.has(id)) {
        const error = new Error(
          `Module "${id}" is not allowed in the sandbox. ` +
            `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
        )
        error.name = 'ModuleNotAllowedError'
        throw error
      }
      if (id === 'fs' || id === 'node:fs') {
        return scopedFs
      }
      return originalRequire(id)
    }) as NodeRequire

    sandboxedRequire.resolve = originalRequire.resolve
    sandboxedRequire.cache = originalRequire.cache
    sandboxedRequire.extensions = originalRequire.extensions
    sandboxedRequire.main = originalRequire.main

    return sandboxedRequire
  }

  private async setDeviceScaleFactorForMacOS(context: BrowserContext): Promise<void> {
    if (os.platform() !== 'darwin') {
      return
    }
    const options = (context as any)._options
    if (!options || options.deviceScaleFactor === 2) {
      return
    }
    options.deviceScaleFactor = 2
  }

  private clearExecutionState() {
    this.userState = {}
    this.browserLogs = new Map()
    this.pageLogCursor = new Map()
    this.lastSnapshots = new WeakMap()
    this.lastRefToLocator = new WeakMap()
    this.snapshotReferences = new WeakMap()
    this.lastScreenshotHashes = new WeakMap()
    this.pageDocumentGenerations = new WeakMap()
    this.outputEvents = []
    this.nextOutputEventId = 0
    this.lastDeliveredOutputEventId = 0
    this.activeOutputScopes.clear()
    this.clearSandboxTimers()
  }

  private clearConnectionState() {
    this.isConnected = false
    this.browser = null
    this.context = null
  }

  private runExclusive<T>({
    operation,
    allowDuringDispose = false,
  }: {
    operation: () => Promise<T>
    allowDuringDispose?: boolean
  }): Promise<T> {
    if (this.disposing && !allowDuringDispose) {
      return Promise.reject(new Error('Session is being deleted'))
    }

    this.pendingOperations++
    const run = async () => {
      try {
        return await operation()
      } finally {
        this.pendingOperations--
        this.lastActivityAt = Date.now()
      }
    }
    const result = this.operationTail.then(run, run)
    this.operationTail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  /** Ms since the last operation finished, or 0 while one is queued or running. */
  idleMs(): number {
    return this.pendingOperations > 0 ? 0 : Date.now() - this.lastActivityAt
  }

  /** fromAgentCode: a fault of agent code. With no call running it is labelled as coming from an earlier call. */
  enqueueWarning(message: string, options?: { fromAgentCode?: boolean }) {
    const late = Boolean(options?.fromAgentCode) && this.activeOutputScopes.size === 0
    this.enqueueOutputEvent({ type: 'warning', message, late })
  }

  private enqueueOutputEvent(event: Omit<OutputEvent, 'id'>) {
    this.nextOutputEventId += 1
    this.outputEvents.push({ id: this.nextOutputEventId, ...event })
  }

  private beginOutputScope(): OutputScope {
    // Use lastDeliveredOutputEventId as cursor (not nextOutputEventId) so
    // events enqueued between execute() calls are picked up by the next scope.
    // Using nextOutputEventId would skip them.
    const scope: OutputScope = {
      cursor: this.lastDeliveredOutputEventId,
    }
    this.activeOutputScopes.add(scope)
    return scope
  }

  private flushOutputForScope(scope: OutputScope): string {
    const relevantEvents = this.outputEvents.filter((event) => {
      return event.id > scope.cursor
    })
    const latestEventId = relevantEvents.at(-1)?.id
    if (latestEventId && latestEventId > this.lastDeliveredOutputEventId) {
      this.lastDeliveredOutputEventId = latestEventId
    }

    this.activeOutputScopes.delete(scope)
    this.pruneDeliveredOutputEvents()

    if (relevantEvents.length === 0) {
      return ''
    }

    // A page can throw the same error many times, and its own script errors are rarely what the agent
    // came for: print each one once and only the first few.
    const lines: string[] = []
    const pageErrors = new Set<string>()
    let hiddenPageErrors = 0
    let loadingErrors = 0
    for (const event of relevantEvents) {
      if (event.type === 'warning') {
        lines.push(`[WARNING${event.late ? ' from an earlier call' : ''}] ${event.message}`)
        continue
      }
      // A page throws while it starts up on its own: count those, the agent rarely came for them.
      if (event.loading) {
        loadingErrors += 1
        continue
      }
      // The same error of a page's own script comes back on every call: say it once in a session. Ids,
      // counters and times in it change from one throw to the next.
      const errorKey = event.message.replace(/[0-9a-f]{8,}|\d+/gi, '#')
      if (pageErrors.has(errorKey) || this.shownPageErrors.has(errorKey)) {
        continue
      }
      pageErrors.add(errorKey)
      if (this.shownPageErrors.size < 500) {
        this.shownPageErrors.add(errorKey)
      }
      if (pageErrors.size > MAX_PAGE_ERRORS_PER_CALL) {
        hiddenPageErrors += 1
        continue
      }
      lines.push(`[ERROR IN PAGE SCRIPT] ${event.message.length > 300 ? `${event.message.slice(0, 300)}…` : event.message}`)
    }
    if (hiddenPageErrors > 0) {
      lines.push(`[${hiddenPageErrors} more page errors: getLatestLogs({ page, search: /pageerror/ })]`)
    }
    // Once a session: agents read it on every call of a site that always throws while it loads, as noise.
    if (loadingErrors > 0 && !this.loadingErrorsShown) {
      this.loadingErrorsShown = true
      lines.push(`[The page's scripts threw ${loadingErrors} error${loadingErrors > 1 ? 's' : ''} while it loaded, not your code: getLatestLogs({ page, search: /pageerror/ }) shows them.]`)
    }
    // Agents read a page error as a failure of their own code: say once whose it is.
    if (pageErrors.size > 0 && !this.pageErrorOwnerShown) {
      this.pageErrorOwnerShown = true
      lines.push('[The page\'s own scripts threw this, not your code.]')
    }
    return `${lines.join('\n')}\n`
  }

  private pruneDeliveredOutputEvents() {
    const activeCursors = [...this.activeOutputScopes].map((scope) => {
      return scope.cursor
    })
    const minActiveCursor = activeCursors.length > 0 ? Math.min(...activeCursors) : this.lastDeliveredOutputEventId
    const pruneBeforeOrAt = Math.min(this.lastDeliveredOutputEventId, minActiveCursor)
    this.outputEvents = this.outputEvents.filter((event) => {
      return event.id > pruneBeforeOrAt
    })
  }

  private stateKeysForPage(page: Page): string[] {
    return Object.entries(this.userState)
      .filter(([, value]) => {
        return value === page
      })
      .map(([key]) => key)
  }

  private warnIfExtensionOutdated(playwriterVersion: string | null) {
    if (this.hasWarnedExtensionOutdated) {
      return
    }
    const warning = getExtensionOutdatedWarning(playwriterVersion)
    if (warning) {
      this.logger.log(warning)
      // Enqueue so MCP agents see version-skew messages in their next execute
      // response — logger.log alone only reaches stdout, not the LLM.
      this.enqueueWarning(warning)
      this.hasWarnedExtensionOutdated = true
    }
  }

  private setupPageListeners(page: Page) {
    observeRequests(page)
    if (this.pagesWithListeners.has(page)) {
      return
    }
    this.pagesWithListeners.add(page)
    const driver = page.context().browser()?.browserType()
    if (driver) installMissingControlStop(page.locator('html'), driver.runWithAbortSignal.bind(driver))
    installPageActionNotice(page)
    this.setupPageCloseDetection(page)
    page.on('crash', () => {
      const keys = this.stateKeysForPage(page)
      if (keys.length === 0) {
        return
      }
      const key = `state.${keys[0]}`
      this.enqueueWarning(
        `Page crashed (url: ${page.url()}) for ${keys.map((key) => `state.${key}`).join(', ')}. ` +
          `Do not reset the session or repeat the last script. Create a new tab with ${key} = await context.newPage(), ` +
          `navigate to the intended URL, then check whether the last action completed before continuing. Other tabs and state are unchanged.`,
      )
    })
    this.setupPageConsoleListener(page)
    this.setupNewPageLogging(page)
    this.ghostCursorController.attachToPage({ page })
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        this.invalidateSnapshotState(page)
        this.navigatedPages?.add(page)
      }
    })
    page.on('load', () => {
      this.lastLoadAt.set(page, Date.now())
    })
    // From the start: a reply the page asked for before a wait began is what the wait is for.
    trackRequests(page)
    // Playwright dismisses a dialog nobody listens for, without a word: a prompt answered "Cancel" then
    // looked like a page bug. Dismiss it the same way and say so; an agent's own handler takes it instead.
    page.on('dialog', async (dialog) => {
      const handlers = ((page as unknown as { listenerCount?: (event: string) => number }).listenerCount?.('dialog') ?? 2) - 1
      const text = dialog.message().replace(/\s+/g, ' ').slice(0, 80)
      // A handler set in an earlier call stays on the page and answers this dialog too, often first.
      if (handlers > 0) {
        // The agent's own handler answered: say how, since the page often shows nothing of it.
        const answered = (method: string, value: unknown) => {
          const list = this.answeredDialogs?.get(page) ?? []
          list.push(`${dialog.type()} "${text.slice(0, 50)}" ${method === 'accept' ? 'accepted' : 'dismissed'}${method === 'accept' && typeof value === 'string' ? ` with ${JSON.stringify(value.slice(0, 40))}` : ''}`)
          this.answeredDialogs?.set(page, list)
        }
        watchDialogAnswers(dialog, {
          onAnswer: answered,
          onFailure: (method) => this.enqueueWarning(`Could not ${method} the ${dialog.type()} dialog "${text}". Check the page before repeating the action; another browser client may have already answered it.`),
          onSecond: handlers > 1 ? () => this.enqueueWarning(`Two dialog handlers tried to answer the ${dialog.type()} "${text}". A handler set in an earlier call stays on the page. Use page.once('dialog', ...), or remove the earlier handler before setting a new one.`) : undefined,
        })
        return
      }
      try {
        await dialog.dismiss()
        this.enqueueWarning(`A ${dialog.type()} dialog "${text}" opened and was dismissed, as no dialog handler was set. To answer it, call page.once('dialog', (d) => d.accept()) (or d.accept('text') for a prompt) before the action that opens it.`)
      } catch {
        this.enqueueWarning(`Could not dismiss the ${dialog.type()} dialog "${text}". Check the page before repeating the action.`)
      }
    })
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        this.lastDocumentAt.set(page, Date.now())
      }
      const starts = this.navigationStartHosts
      if (!starts || starts.has(page) || !request.isNavigationRequest() || request.frame() !== page.mainFrame() || request.redirectedFrom()) {
        return
      }
      try {
        starts.set(page, new URL(request.url()).host)
      } catch {}
    })
    page.on('framedetached', (frame) => {
      const references = this.snapshotReferences.get(page)
      if (references) {
        this.forgetFrameReferences(references, frame)
      }
    })
    page.on('close', () => {
      this.invalidateSnapshotState(page)
      this.snapshotReferences.delete(page)
      this.ghostCursorController.detachFromPage({ page })
    })
  }

  /**
   * What the snapshots the agent already has say about a role that getByRole did not find: the ref of the
   * line it meant, or the names this role does have. Saves the snapshot call that would come next.
   */
  private describeSnapshotRole(message: string): string {
    // The snapshot shows the text as CSS draws it: the early stop already said to match without case.
    if (/letter case than shown/.test(message)) {
      return ''
    }
    const call = [...message.matchAll(/getByRole\('([a-z]+)'(?:, \{ name: (?:'((?:[^'\\]|\\.)*)'|\/((?:[^/\\]|\\.)+)\/([a-z]*)))?/g)].at(-1)
    if (!call) {
      return ''
    }
    const [, role, text, pattern, flags] = call
    const wanted = (name: string) => {
      if (text !== undefined) {
        return name.toLowerCase().includes(text.toLowerCase())
      }
      try {
        return pattern ? new RegExp(pattern, flags.replace(/[gy]/g, '')).test(name) : false
      } catch {
        return false
      }
    }
    const line = new RegExp(`^\\s*- ${role} "((?:[^"\\\\]|\\\\.)*)".* (@e\\d+)\\b`)
    const found = new Map<string, string>()
    for (const page of Object.values(this.userState)) {
      for (const snapshot of this.lastSnapshots.get(page as Page)?.values() ?? []) {
        for (const snapshotLine of snapshot.split('\n')) {
          const match = line.exec(snapshotLine)
          if (match) {
            found.set(match[2]!, match[1]!)
          }
        }
      }
    }
    const show = ([ref, name]: [string, string]) => `${role} "${name.length > 40 ? `${name.slice(0, 40)}…` : name}" ${ref}`
    const same = [...found].filter(([, name]) => wanted(name))
    if (same.length) {
      return ` Your last snapshot has ${same.slice(0, 3).map(show).join(', ')}: Playwright gives that element another role, so use the ref.`
    }
    if (found.size) {
      return ` Your last snapshot has these with role ${role}: ${[...found].slice(0, 8).map(show).join(', ')}.`
    }
    // No snapshot to read: give the call that returns the ref.
    return text ? ` Get its ref with snapshot({ page, search: '${text.slice(0, 40)}' }).` : ''
  }

  /**
   * What the page has now for a role that getByRole did not find: a label locator that does match the
   * name, and the names this role has. A guess at a name then costs one failed call, not two.
   */
  private async describeLiveRole(message: string): Promise<string> {
    const calls = [...message.matchAll(/getByRole\('([a-z]+)'(?:, \{ name: (?:'((?:[^'\\]|\\.)*)'|\/((?:[^/\\]|\\.)+)\/))?/g)]
    const call = calls.at(-1)
    // The page saved in state last is the likeliest one the failed call was about.
    const pages = [...new Set(Object.values(this.userState).filter((value): value is Page => this.pagesWithListeners.has(value as Page)))]
      .reverse()
      .slice(0, 4)
    if (!call || pages.length === 0) {
      return ''
    }
    const [, role, text, pattern] = call
    // Words of the name that was asked for: names that share one come first.
    const words = (text ?? pattern ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
    const notes: string[] = []
    const chromium = await getChromium({ patchright: this.patchright })
    await chromium
      .runWithAbortSignal(AbortSignal.timeout(2000), async () => {
        for (const page of pages) {
          if (page.isClosed()) {
            continue
          }
          // A chain fails at its first step that matches nothing.
          for (const [, stepRole] of calls.slice(0, -1)) {
            if ((await page.getByRole(stepRole as Parameters<Page['getByRole']>[0]).count()) === 0) {
              notes.push(` The page has no element with role ${stepRole}, the scope of this locator.`)
              return
            }
          }
          if (text) {
            const byLabel = await page.getByLabel(text, { exact: true }).count()
            if (byLabel > 0) {
              notes.push(` page.getByLabel('${text}', { exact: true }) matches ${byLabel === 1 ? 'one element' : `${byLabel} elements`}: use it.`)
              return
            }
          }
          const names = await page.getByRole(role as Parameters<Page['getByRole']>[0]).evaluateAll((elements: any[]) => {
            return elements
              .filter((element) => (element.checkVisibility ? element.checkVisibility() : true))
              .map((element) => {
                const whole = (element.getAttribute('aria-label') || element.innerText || element.value || '').trim().replace(/\s+/g, ' ')
                return whole.length > 60 ? `${whole.slice(0, 60)}…` : whole
              })
              .filter(Boolean)
          })
          const close = (name: string) => words.some((word) => name.toLowerCase().includes(word))
          const unique = [...new Set(names)].sort((a, b) => Number(close(b)) - Number(close(a)))
          if (unique.length) {
            notes.push(` The page has ${unique.length} named ${role} elements: ${unique.slice(0, 12).map((name) => `"${name}"`).join(', ')}${unique.length > 12 ? ', …' : ''}.`)
            return
          }
        }
      })
      .catch(() => {})
    return notes.join('')
  }

  /**
   * Wait until the page's content stops changing, up to timeoutMs; returns how long it waited. Mail and chat
   * apps keep fetching for many seconds after their content is on screen, so a quiet network is a late signal.
   * The content itself is the signal: its size stops changing.
   */
  private async settlePage(page: Page, timeoutMs: number): Promise<number> {
    const settleUntil = Date.now() + timeoutMs
    // Mail and chat apps keep fetching for many seconds after their content is on screen, so a quiet
    // network is a late signal. The content itself is the signal: its size stops changing.
    const measure = () => {
      return evaluateIsolated({
        target: page,
        fn: () => {
          const doc = (globalThis as any).document
          const body = doc?.body
          return {
            text: body ? body.innerText.trim().length : 0,
            controls: body ? body.querySelectorAll('a[href],button,input,select,textarea,[contenteditable]').length : 0,
            // A splash screen can hold the app's hidden controls: only one that shows counts as content.
            shown: body
              ? [...body.querySelectorAll('a[href],button,input,select,textarea,[contenteditable]')]
                  .slice(0, 50)
                  .some((element: any) => {
                    return element.checkVisibility
                      ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
                      : element.getClientRects().length > 0
                  })
              : false,
            complete: doc?.readyState === 'complete',
            scripts: doc?.scripts?.length ?? 0,
            // An app that says it is loading (aria-busy, a progress bar with no value) is not settled yet.
            busy: body
              ? [...body.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])')].filter((element: any) => element.getClientRects().length > 0).length
              : 0,
          }
        },
        // A redirect destroyed the document under the check: the next one is still on its way.
      }).catch(() => undefined)
    }
    const settleStart = Date.now()
    let base: { text: number; controls: number } | undefined
    let stableSince = 0
    while (Date.now() < settleUntil) {
      const size = await measure()
      const network = getNetworkActivity(page)
      const networkIdle = network.inFlight === 0 && network.quietForMs >= SNAPSHOT_SETTLE_QUIET_MS
      // No text and nothing to act on: a splash screen, complete and quiet while the app's scripts start.
      if (!size || (size.text === 0 && !size.shown)) {
        base = undefined
        // An image or an empty document stays blank for good: once nothing has been fetched for a
        // second, this is the page. A blank page with scripts is an app starting, and a chat app's
        // splash was seen to fetch nothing for almost two seconds before its content came.
        const blankQuietMs = size && size.scripts > 0 ? SNAPSHOT_SETTLE_APP_START_MS : 1000
        if (size && Date.now() - settleStart >= blankQuietMs && network.inFlight === 0 && network.quietForMs >= blankQuietMs) {
          break
        }
        await sleep(SNAPSHOT_SETTLE_POLL_MS)
        continue
      }
      if (base && isSameContentSize(base, size)) {
        const stableFor = Date.now() - stableSince
        // A loaded page that fetches nothing is ready after one confirming look; one showing a busy mark waits,
        // up to the settle timeout.
        if (!size.busy && (stableFor >= SNAPSHOT_SETTLE_STABLE_MS || (size.complete && networkIdle))) {
          break
        }
      } else {
        base = size
        stableSince = Date.now()
      }
      await sleep(SNAPSHOT_SETTLE_POLL_MS)
    }
    return Date.now() - settleStart
  }

  /** Elements of the pages in state whose name or text has a word of a locator that matched nothing. */
  private async describeElementsWithWords(message: string): Promise<string> {
    const locatorText =
      /Nothing matches (.+?) after \d+ s\./.exec(message)?.[1] ?? message.split('\n').find((line) => line.includes('waiting for '))?.split('waiting for ')[1] ?? ''
    if (!locatorText || /getByRole\(/.test(locatorText)) {
      return ''
    }
    // Words from the quoted strings and patterns of the locator; selector syntax says nothing.
    const literals = [...locatorText.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\/((?:[^/\\]|\\.)+)\//g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '')
    const stop = new Set(['data', 'aria', 'role', 'name', 'class', 'div', 'span', 'button', 'input', 'first', 'last', 'nth', 'text', 'has', 'internal', 'label', 'true', 'false', 'html', 'body'])
    const words = [...new Set(literals.join(' ').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((word) => !stop.has(word)).slice(0, 5)
    if (words.length === 0) {
      return ''
    }
    const pages = [...new Set(Object.values(this.userState).filter((value): value is Page => this.pagesWithListeners.has(value as Page)))]
      .reverse()
      .slice(0, 2)
    const found: string[] = []
    const chromium = await getChromium({ patchright: this.patchright })
    await chromium
      .runWithAbortSignal(AbortSignal.timeout(1500), async () => {
        for (const page of pages) {
          if (page.isClosed()) continue
          const lines = await evaluateIsolated({
            target: page,
            fn: (wanted: string[]) => {
              const doc = (globalThis as any).document
              const roleOf = (element: any) => {
                const role = element.getAttribute('role')
                if (role) return role
                const tag = element.tagName.toLowerCase()
                if (tag === 'a') return 'link'
                if (tag === 'select') return 'combobox'
                if (tag === 'textarea') return 'textbox'
                if (tag === 'input') return /^(checkbox|radio)$/.test(element.type) ? element.type : element.type === 'submit' || element.type === 'button' ? 'button' : 'textbox'
                if (/^h[1-6]$/.test(tag)) return 'heading'
                return tag
              }
              const out: string[] = []
              for (const element of [...doc.querySelectorAll('a[href],button,input,textarea,select,[role],h1,h2,h3,label,[aria-label],[title],[placeholder]')].slice(0, 3000) as any[]) {
                const name = (element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.getAttribute('title') || element.innerText || '').trim().replace(/\s+/g, ' ')
                if (!name || name.length > 80 || !wanted.some((word) => name.toLowerCase().includes(word))) continue
                if (element.checkVisibility && !element.checkVisibility()) continue
                const line = `${roleOf(element)} "${name}"`
                if (!out.includes(line)) out.push(line)
                if (out.length >= 6) break
              }
              return out
            },
            arg: words,
          })
          found.push(...lines)
          if (found.length) return
        }
      })
      .catch(() => {})
    return found.length ? ` Elements with its words: ${found.slice(0, 6).join(', ')}. Act on one by role and name, or on its ref from a snapshot.` : ''
  }

  /**
   * A CSS locator with attribute values that matched nothing: which value is wrong. Without it the same
   * selector finds elements, so the agent fixes that value instead of scrolling or waiting longer.
   */
  private async describeAttributeMiss(message: string): Promise<string> {
    const waiting = message.split('\n').find((line) => line.includes('waiting for ')) ?? ''
    const css = [...waiting.matchAll(/(?:^|[\s.])locator\('((?:[^'\\]|\\.)*)'\)/g)].at(-1)?.[1]?.replace(/\\(.)/g, '$1')
    if (!css) {
      return ''
    }
    const parts = [...css.matchAll(/\[\s*([\w:-]+)\s*[~|^$*]?=\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\]\s]+)\s*[is]?\s*\]/g)]
    if (parts.length === 0) {
      return ''
    }
    const pages = [...new Set(Object.values(this.userState).filter((value): value is Page => this.pagesWithListeners.has(value as Page)))]
      .reverse()
      .slice(0, 4)
    let note = ''
    const chromium = await getChromium({ patchright: this.patchright })
    await chromium
      .runWithAbortSignal(AbortSignal.timeout(2000), async () => {
        for (const page of pages) {
          if (page.isClosed() || (await page.locator(css).count()) > 0) {
            continue
          }
          const without = (index?: number) =>
            parts.reduce((text, part, at) => (index === undefined || at === index ? text.replace(part[0], `[${part[1]}]`) : text), css)
          const wrong: string[] = []
          let matches = 0
          for (const [index, part] of parts.entries()) {
            const count = await page.locator(without(index)).count()
            if (count > 0) {
              wrong.push(`[${part[1]}]`)
              matches = Math.max(matches, count)
            }
          }
          if (wrong.length) {
            note = ` Without the value of ${wrong.join(' or ')} it matches ${matches} element${matches === 1 ? '' : 's'}: ${wrong.length === 1 ? 'that value is' : 'one of these values is'} wrong.`
            return
          }
          const all = parts.length > 1 ? await page.locator(without()).count() : 0
          if (all > 0) {
            note = ` Without the attribute values it matches ${all} element${all === 1 ? '' : 's'}: more than one value is wrong.`
            return
          }
        }
      })
      .catch(() => {})
    return note
  }

  /** The whole note of a scrolling list is shown once per document: later snapshots get a short form. */
  private firstSearchNote(page: Page, note: string): boolean {
    // Per page, not per document: an app changes its address on every click without loading a new one.
    let shown = this.shownSearchNotes.get(page)
    if (!shown) {
      shown = { generation: 0, notes: new Set() }
      this.shownSearchNotes.set(page, shown)
    }
    // The same list is the same note: its counts change as it scrolls, and the end of its name often says
    // what is selected. Its role, the first word of its name and its row attribute stay.
    const match = /^\[scrolls: (\S+)(?: "([^"]*)")?/.exec(note)
    const rowKey = /Track rows by their (\S+) attribute/.exec(note)?.[1] ?? ''
    const key = match ? `${match[1]} ${(match[2] ?? '').split(/\s+/)[0]} ${rowKey}` : note.replace(/\d+/g, '#')
    if (shown.notes.has(key)) {
      return false
    }
    shown.notes.add(key)
    return true
  }

  private invalidateSnapshotState(page: Page) {
    this.lastSnapshots.delete(page)
    this.lastRefToLocator.delete(page)
    this.lastScreenshotHashes.delete(page)
    this.pageDocumentGenerations.set(page, (this.pageDocumentGenerations.get(page) || 0) + 1)
    this.lastNavigationAt.set(page, Date.now())
  }

  private forgetFrameReferences(references: PageSnapshotReferences, frame: Frame) {
    const frameReferences = references.byFrame.get(frame)
    if (frameReferences) {
      for (const id of frameReferences.ids.values()) {
        references.byRef.delete(id)
      }
      references.byFrame.delete(frame)
    }
  }

  private rememberSnapshotReference(page: Page, reference: SnapshotReference): string {
    let references = this.snapshotReferences.get(page)
    if (!references) {
      references = { byRef: new Map(), byFrame: new Map() }
      this.snapshotReferences.set(page, references)
    }

    const { frame, documentId, backendNodeId } = reference
    let frameReferences = references.byFrame.get(frame)
    if (frameReferences?.documentId !== documentId) {
      this.forgetFrameReferences(references, frame)
      frameReferences = { documentId, ids: new Map() }
      references.byFrame.set(frame, frameReferences)
    }

    let id = frameReferences.ids.get(backendNodeId)
    if (!id) {
      id = `e${this.nextSnapshotReference++}`
      frameReferences.ids.set(backendNodeId, id)
      references.byRef.set(id, reference)
    }
    return id
  }

  private setupPageCloseDetection(page: Page) {
    page.on('close', () => {
      const stateKeysForClosedPage = this.stateKeysForPage(page)
      if (!this.isConnected || this.suppressPageCloseWarnings || stateKeysForClosedPage.length === 0) {
        return
      }

      const stateKeyLabel = stateKeysForClosedPage.map((key) => `state.${key}`).join(', ')
      const closedUrl = page.url() || 'unknown'
      this.enqueueWarning(
        `Page closed (url: ${closedUrl}) for ${stateKeyLabel}. ` +
          `Assign a new open page to ${stateKeyLabel} before reusing it, e.g. ${stateKeyLabel.split(', ')[0]} = await context.newPage().`,
      )
    })
  }

  private setupNewPageLogging(page: Page) {
    // page.on('popup') fires for window.open, target=_blank, and cmd+click
    // (but not context.newPage() or CDP reconnection). The extension
    // auto-relocates popups to tabs, so these pages are controllable via
    // context.pages(). Enqueue synchronously so the warning lands in the
    // enclosing execute() call's scope. initialUrl may be 'about:blank'
    // for blank-then-scripted popups.
    page.on('popup', (popup) => {
      const pages = popup.context().pages()
      const rawIndex = pages.indexOf(popup)
      const pageIndex = rawIndex >= 0 ? String(rawIndex) : 'unknown'
      const initialUrl = popup.url() || 'about:blank'
      this.enqueueWarning(
        `New page opened from current page (index ${pageIndex}, initial url: ${initialUrl}). ` +
          `Access it via context.pages()[${pageIndex}] to interact with it.`,
      )
    })
  }

  private setupPageConsoleListener(page: Page) {
    if (!this.browserLogs.has(page)) {
      this.browserLogs.set(page, [])
    }

    // Logs are NOT cleared on navigation so that getLatestLogs({ sinceLastCall: true })
    // can return errors from the previous page load. The MAX_LOGS_PER_PAGE cap (5000)
    // prevents unbounded growth; old entries are shifted out in addBrowserLog.

    page.on('close', () => {
      this.browserLogs.delete(page)
      this.pageLogCursor.delete(page)
    })

    if (this.patchright) {
      this.setupPatchrightLogListener(page)
      return
    }

    page.on('console', (msg) => {
      try {
        const logEntry = `[${msg.type()}] ${msg.text()}`
        this.addBrowserLog({ page, logEntry })
      } catch (e) {
        this.logger.error('[Executor] Failed to get console message text:', e)
      }
    })

    // Playwright's pageerror names a thrown plain object only by its class ("Object"). The raw CDP event has
    // a preview of its properties, and the two arrive in no fixed order, so a bare class name waits briefly.
    const thrownObjects = new Map<string, string[]>()
    const takeThrownObject = (className: string) => thrownObjects.get(className)?.shift()
    // Playwright reads a thrown string as "Name: message", split at its first colon, and drops the character
    // after that colon: "Loader:Create failed" became "reate failed". The raw event keeps the whole string.
    const thrownStrings: string[] = []
    const takeThrownString = (error: Error) => {
      const index = thrownStrings.findIndex((text) => text.startsWith(`${error.name}:`) && text.endsWith(error.message))
      return index === -1 ? undefined : thrownStrings.splice(index, 1)[0].replace(UNCAUGHT_PREFIX, '')
    }
    const takeThrown = (error: Error) => takeThrownObject(error.message) ?? takeThrownString(error) ?? restoreCutMessage(error)
    let previewsArrive = false
    getCDPSessionForPage({ page })
      .then((cdp) => {
        listenForPageLog(page, cdp, 'Runtime.exceptionThrown', ({ exceptionDetails }) => {
          // A promise rejected with a string can arrive with no exception object, only its text.
          if (exceptionDetails.exception?.type === 'string' || !exceptionDetails.exception) {
            thrownStrings.push(exceptionDetails.exception ? String(exceptionDetails.exception.value) : exceptionDetails.text)
            if (thrownStrings.length > 20) {
              thrownStrings.shift()
            }
            return
          }
          const text = describeThrownObject(exceptionDetails.exception)
          const className = exceptionDetails.exception?.description
          if (!text || !className) {
            return
          }
          const waiting = thrownObjects.get(className) ?? []
          thrownObjects.set(className, [...waiting.slice(-20), text])
        })
        previewsArrive = true
      })
      .catch(() => {})

    page.on('pageerror', (error) => {
      const text = takeThrown(error)
      // A bare class name may be a thrown object; a name other than Error with no stack, a split string.
      const mayWait = /^[A-Z][\w$]*$/.test(error.message) || (!error.stack && error.name !== 'Error')
      if (text || !previewsArrive || !mayWait) {
        this.addPageError({ page, message: text ?? error.message })
        return
      }
      setTimeout(() => {
        this.addPageError({ page, message: takeThrown(error) ?? error.message })
      }, THROWN_OBJECT_PREVIEW_WAIT_MS)
    })
  }

  // Patchright keeps Runtime off, so page.on('console') stays silent. Raw Runtime events still arrive while
  // another client keeps Runtime on, or while getLatestLogs turns it on to make Chrome replay its buffered
  // messages. Every replay repeats all buffered messages, so timestamps drop the ones already stored.
  private setupPatchrightLogListener(page: Page) {
    let lastTimestamp = 0
    const isNew = (timestamp: number) => {
      if (timestamp <= lastTimestamp) {
        return false
      }
      lastTimestamp = timestamp
      return true
    }
    getCDPSessionForPage({ page })
      .then((cdp) => {
        listenForPageLog(page, cdp, 'Runtime.consoleAPICalled', (event) => {
          if (isNew(event.timestamp)) {
            this.addBrowserLog({ page, logEntry: `[${event.type}] ${event.args.map(describeRemoteObject).join(' ')}` })
          }
        })
        listenForPageLog(page, cdp, 'Runtime.exceptionThrown', ({ timestamp, exceptionDetails }) => {
          if (isNew(timestamp)) {
            this.addPageError({
              page,
              message:
                describeThrownObject(exceptionDetails.exception) ??
                exceptionDetails.exception?.description?.split('\n')[0] ??
                (exceptionDetails.exception?.type === 'string' ? String(exceptionDetails.exception.value) : undefined) ??
                exceptionDetails.text,
            })
          }
        })
      })
      .catch((e) => {
        this.logger.error('[Executor] Failed to listen for Patchright page logs:', e)
      })
  }

  // Chrome replays buffered console messages and exceptions on Runtime.enable. Patchright turns Runtime
  // on only for this read, so the page sees a debugger for a few milliseconds, not the whole session.
  private async readPatchrightLogs(page: Page) {
    const cdp = await getCDPSessionForPage({ page })
    await cdp.send('Runtime.enable')
    await cdp.send('Runtime.disable')
  }

  private addPageError(options: { page: Page; message: string }) {
    this.addBrowserLog({ page: options.page, logEntry: `[pageerror] ${options.message}` })
    if (this.stateKeysForPage(options.page).length > 0) {
      // Once agent code acted on the page, an error may be its doing: show it in full.
      const touchedAt = this.touchedAt.get(options.page) ?? 0
      const loading = this.isPageLoading(options.page) && touchedAt < (this.lastDocumentAt.get(options.page) ?? 0)
      this.enqueueOutputEvent({ type: 'page-error', message: options.message, loading })
    }
  }

  /** From a document request until 2 s after its load event: errors then come from the page starting up. */
  private isPageLoading(page: Page): boolean {
    const navigatedAt = this.lastDocumentAt.get(page)
    if (navigatedAt === undefined) {
      return false
    }
    const loadedAt = this.lastLoadAt.get(page)
    if (loadedAt === undefined || loadedAt < navigatedAt) {
      return Date.now() - navigatedAt < PAGE_LOADING_CAP_MS
    }
    return Date.now() - loadedAt < PAGE_LOADED_GRACE_MS
  }

  private addBrowserLog(options: { page: Page; logEntry: string }) {
    if (!this.browserLogs.has(options.page)) {
      this.browserLogs.set(options.page, [])
    }
    const pageLogs = this.browserLogs.get(options.page)!
    pageLogs.push(options.logEntry)
    if (pageLogs.length > MAX_LOGS_PER_PAGE) {
      pageLogs.shift()
      // Decrement cursor so it stays in sync with the shifted array.
      // Clamp to 0 so the cursor never goes negative.
      const cursor = this.pageLogCursor.get(options.page)
      if (cursor !== undefined && cursor > 0) {
        this.pageLogCursor.set(options.page, cursor - 1)
      }
    }
  }

  private pagesRelatedToPage(page: Page): Page[] {
    const frameUrls = new Set(
      page
        .frames()
        .map((frame) => {
          return frame.url()
        })
        .filter((url) => {
          return url && url !== 'about:blank'
        }),
    )

    return page
      .context()
      .pages()
      .filter((candidate) => {
        return candidate === page || frameUrls.has(candidate.url())
      })
  }

  private async checkExtensionStatus(): Promise<{
    connected: boolean
    activeTargets: number
    playwriterVersion: string | null
  }> {
    const { host = '127.0.0.1', port = getRelayPort(), extensionId, token } = this.cdpConfig
    const { httpBaseUrl } = parseRelayHost(host, port)
    const notConnected = { connected: false, activeTargets: 0, playwriterVersion: null }
    const headers: Record<string, string> = {}
    const effectiveToken = token || readEnv('TOKEN')
    if (effectiveToken) {
      headers['Authorization'] = `Bearer ${effectiveToken}`
    }
    try {
      if (extensionId) {
        const response = await fetch(`${httpBaseUrl}/extensions/status`, {
          signal: AbortSignal.timeout(2000),
          headers,
        })
        if (!response.ok) {
          const fallback = await fetch(`${httpBaseUrl}/extension/status`, {
            signal: AbortSignal.timeout(2000),
            headers,
          })
          if (!fallback.ok) {
            return notConnected
          }
          return (await fallback.json()) as {
            connected: boolean
            activeTargets: number
            playwriterVersion: string | null
          }
        }
        const data = (await response.json()) as {
          extensions: Array<{
            extensionId: string
            stableKey?: string
            activeTargets: number
            playwriterVersion?: string | null
          }>
        }
        const extension = data.extensions.find((item) => {
          return item.extensionId === extensionId || item.stableKey === extensionId
        })
        if (!extension) {
          return notConnected
        }
        return {
          connected: true,
          activeTargets: extension.activeTargets,
          playwriterVersion: extension?.playwriterVersion || null,
        }
      }

      const response = await fetch(`${httpBaseUrl}/extension/status`, {
        signal: AbortSignal.timeout(2000),
        headers,
      })
      if (!response.ok) {
        return notConnected
      }
      return (await response.json()) as { connected: boolean; activeTargets: number; playwriterVersion: string | null }
    } catch {
      return notConnected
    }
  }

  /** Remote dials drop and retry; wait instead of showing the local-extension error. */
  private async requireConnectedExtension(): Promise<{
    connected: boolean
    activeTargets: number
    playwriterVersion: string | null
  }> {
    let status = await this.checkExtensionStatus()
    const remote = isRemoteExtensionKey(this.cdpConfig.extensionId || '')
    if (!status.connected && remote) {
      const deadline = Date.now() + 8000
      while (!status.connected && Date.now() < deadline) {
        await sleep(200)
        status = await this.checkExtensionStatus()
      }
    }
    if (!status.connected) {
      throw new Error(remote ? REMOTE_EXTENSION_NOT_CONNECTED_ERROR : EXTENSION_NOT_CONNECTED_ERROR)
    }
    return status
  }

  private isDirectCdpMode(): boolean {
    return !!this.cdpConfig.directCdpUrl
  }

  isHeadlessMode(): boolean {
    return !!this.cdpConfig.headless
  }

  /**
   * Connect to Chrome and set up the context. Shared by ensureConnection and reset.
   * Never opens a tab: the sandbox has no default page, code creates or picks its own.
   * In headless mode, launches Chrome via chromium.launch().
   * In direct CDP mode, connects straight to Chrome's WebSocket.
   * In extension mode, checks extension status then connects via relay.
   */
  private async connectToBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    // Headless mode: launch Chrome directly via Playwright (no extension, no relay CDP routing)
    if (this.isHeadlessMode()) {
      return this.connectHeadlessBrowser()
    }

    if (this.isDirectCdpMode()) {
      // Direct CDP: connect straight to Chrome, no relay or extension needed
      const chromium = await getChromium({ patchright: this.patchright })
      const browser = await chromium.connectOverCDP(this.cdpConfig.directCdpUrl!)

      browser.on('disconnected', () => {
        this.logger.log('Browser disconnected, clearing connection state')
        this.clearConnectionState()
      })

      const contexts = browser.contexts()
      const context = contexts.length > 0 ? contexts[0] : await browser.newContext()

      context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
      context.setDefaultNavigationTimeout(10000)

      context.on('page', (page) => {
        this.setupPageListeners(page)
      })

      context.pages().forEach((p) => this.setupPageListeners(p))

      await this.setDeviceScaleFactorForMacOS(context)

      return { browser, context }
    }

    // Extension mode: check status first for better error messages
    const extensionStatus = await this.requireConnectedExtension()
    this.warnIfExtensionOutdated(extensionStatus.playwriterVersion)

    const cdpUrl = getCdpUrl({ ...this.cdpConfig, patchright: this.patchright })
    const chromium = await getChromium({ patchright: this.patchright })
    const browser = await chromium.connectOverCDP(cdpUrl)

    browser.on('disconnected', () => {
      this.logger.log('Browser disconnected, clearing connection state')
      this.clearConnectionState()
    })

    const contexts = browser.contexts()
    const context = contexts.length > 0 ? contexts[0] : await browser.newContext()

    // Action timeout (click, fill, hover, etc.) is longer to tolerate slower
    // SPA/Turbo navigations and post-click settling on real sites.
    // Navigation timeout (goto, reload) remains separate.
    context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
    context.setDefaultNavigationTimeout(10000)

    context.on('page', (page) => {
      this.setupPageListeners(page)
    })

    context.pages().forEach((p) => this.setupPageListeners(p))

    await this.setDeviceScaleFactorForMacOS(context)

    return { browser, context }
  }

  /**
   * Launch a headless Chrome via chromium.launch(). No extension, no relay CDP routing.
   * Reuses an existing shared browser if one was already launched for headless mode.
   * Does NOT add per-session disconnect listeners to avoid accumulation on the shared
   * browser; instead, ensureConnection checks browser.isConnected() on each call.
   */
  private async connectHeadlessBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    const browser = await PlaywrightExecutor.getOrLaunchHeadlessBrowser()

    const context = await browser.newContext()
    try {
      context.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
      context.setDefaultNavigationTimeout(10000)

      context.on('page', (page) => {
        this.setupPageListeners(page)
      })

      await this.setDeviceScaleFactorForMacOS(context)

      PlaywrightExecutor._headlessExecutors.add(this)
      return { browser, context }
    } catch (e) {
      await context.close().catch(() => {})
      throw e
    }
  }

  private static _sharedHeadlessBrowser: Browser | null = null
  private static _sharedHeadlessBrowserPromise: Promise<Browser> | null = null
  private static _headlessExecutors = new Set<PlaywrightExecutor>()

  private static async getOrLaunchHeadlessBrowser(): Promise<Browser> {
    if (PlaywrightExecutor._sharedHeadlessBrowser?.isConnected()) {
      return PlaywrightExecutor._sharedHeadlessBrowser
    }

    if (PlaywrightExecutor._sharedHeadlessBrowserPromise) {
      return PlaywrightExecutor._sharedHeadlessBrowserPromise
    }

    const launchPromise = (async () => {
      const chromium = await getChromium()
      const { resolveBrowserExecutablePath } = await import('./browser-config.js')
      const executablePath = resolveBrowserExecutablePath()

      const browser = await chromium.launch({
        headless: true,
        // Playwright passes --no-sandbox unless chromiumSandbox is true.
        // Agents browse untrusted pages, so keep the Chromium sandbox on,
        // except as root on Linux (Docker), where Chromium cannot start sandboxed.
        chromiumSandbox: !(process.platform === 'linux' && process.getuid?.() === 0),
        executablePath,
      })

      browser.on('disconnected', () => {
        if (PlaywrightExecutor._sharedHeadlessBrowser !== browser) {
          return
        }
        PlaywrightExecutor._sharedHeadlessBrowser = null
        PlaywrightExecutor._sharedHeadlessBrowserPromise = null
        PlaywrightExecutor._headlessExecutors.clear()
      })

      PlaywrightExecutor._sharedHeadlessBrowser = browser
      PlaywrightExecutor._sharedHeadlessBrowserPromise = null
      return browser
    })()

    PlaywrightExecutor._sharedHeadlessBrowserPromise = launchPromise
    try {
      return await launchPromise
    } catch (error) {
      PlaywrightExecutor._sharedHeadlessBrowserPromise = null
      throw error
    }
  }

  async closeHeadlessContext(): Promise<void> {
    if (!this.isHeadlessMode()) {
      return
    }
    const context = this.context
    this.clearConnectionState()

    if (context) {
      await context.close().catch((e) => {
        this.logger.error('Error closing headless context:', e)
      })
    }

    const wasTracked = PlaywrightExecutor._headlessExecutors.delete(this)
    if (wasTracked && PlaywrightExecutor._headlessExecutors.size === 0) {
      await PlaywrightExecutor.closeSharedHeadlessBrowser()
    }
  }

  static async closeSharedHeadlessBrowser(): Promise<void> {
    const browser = PlaywrightExecutor._sharedHeadlessBrowser
    if (browser) {
      PlaywrightExecutor._sharedHeadlessBrowser = null
      PlaywrightExecutor._sharedHeadlessBrowserPromise = null
      await browser.close().catch(() => {})
    }
  }

  private async ensureConnection(): Promise<{ browser: Browser; context: BrowserContext }> {
    // In headless mode, check that this session's browser is still alive.
    const browserAlive = this.isHeadlessMode() ? this.browser?.isConnected() : true
    if (this.isConnected && this.browser && this.context && browserAlive) {
      return { browser: this.browser, context: this.context }
    }

    const { browser, context } = await this.connectToBrowser()
    this.browser = browser
    this.context = context
    this.isConnected = true

    return { browser, context }
  }

  /** Used by the action recorder (`better-playwriter recorder`) to attach
   *  context-level instrumentation. Connects to the browser if needed. */
  withBrowserContext<T>({ operation }: { operation: (context: BrowserContext) => Promise<T> }): Promise<T> {
    return this.runExclusive({
      operation: async () => {
        const { context } = await this.ensureConnection()
        return operation(context)
      },
    })
  }

  async reset(): Promise<{ context: BrowserContext }> {
    return this.runExclusive({ operation: () => this.resetInternal() })
  }

  /** Switch between Playwright and Patchright. A connected session reconnects like reset(), so tabs stay open and state is cleared. */
  async setPatchright(patchright: boolean): Promise<{ reconnected: boolean }> {
    return this.runExclusive({
      operation: async () => {
        if (this.patchright === patchright) {
          return { reconnected: false }
        }
        this.patchright = patchright
        if (!this.isConnected) {
          return { reconnected: false }
        }
        await this.resetInternal()
        return { reconnected: true }
      },
    })
  }

  private async resetInternal(): Promise<{ context: BrowserContext }> {
    this.suppressPageCloseWarnings = true
    try {
      if (this.isHeadlessMode()) {
        if (this.context) {
          await this.context.close().catch((e) => {
            this.logger.error('Error closing context:', e)
          })
        }
      } else if (this.browser) {
        await this.browser.close()
      }
    } catch (e) {
      this.logger.error('Error closing browser:', e)
    } finally {
      this.suppressPageCloseWarnings = false
    }

    this.clearConnectionState()
    this.clearExecutionState()

    const { browser, context } = await this.connectToBrowser()

    this.browser = browser
    this.context = context
    this.isConnected = true

    return { context }
  }

  /** `signal` aborts the script like a timeout does, for example when the HTTP caller disconnects. */
  async execute(
    code: string,
    {
      timeout = 10000,
      signal,
      onStart,
      diagnostics,
      onHandoffChange,
    }: {
      timeout?: number
      signal?: AbortSignal
      diagnostics?: ExecutionDiagnostics
      onStart?: () => void
      onHandoffChange?: (targetId: string, waiting: boolean) => void
    } = {},
  ): Promise<ExecuteResult> {
    return this.runExclusive({
      operation: () => this.executeInternal({ code, timeout, signal, diagnostics, onStart, onHandoffChange }),
    })
  }

  private async executeInternal({
    code,
    timeout,
    signal,
    onStart,
    diagnostics,
    onHandoffChange,
  }: {
    code: string
    timeout: number
    signal?: AbortSignal
    diagnostics?: ExecutionDiagnostics
    onStart?: () => void
    onHandoffChange?: (targetId: string, waiting: boolean) => void
  }): Promise<ExecuteResult> {
    const consoleLogs: Array<{ method: string; args: any[] }> = []
    const outputScope = this.beginOutputScope()
    const handoffPages = new Set<Page>()

    const abortController = new AbortController()
    let phase: 'queue' | 'connection' | undefined = 'queue'
    let scriptWatchdogError: CodeExecutionTimeoutError | undefined
    let synchronousVmError: unknown
    let scriptStarted = false
    const timing = diagnostics && { record: diagnostics.record, actionTimeouts: new WeakMap<object, BrowserAction>() }
    let scriptStartedAt = 0
    // Bot challenge checks use what is left of the execute timeout, so they never extend a successful call.
    const challengeDeadline = () => {
      return Math.min(scriptStartedAt + timeout, Date.now() + MAX_CHALLENGE_WAIT_MS)
    }

    try {
      // The caller left while this execute waited for the session lock.
      if (signal?.aborted) {
        throw new ExecuteCancelledError()
      }
      phase = undefined
      onStart?.()
      phase = 'connection'
      const { context } = await this.ensureConnection()
      phase = undefined
      if (signal?.aborted) {
        throw new ExecuteCancelledError()
      }
      context.setDefaultTimeout(actionTimeoutFor(timeout))
      context.setDefaultNavigationTimeout(navigationTimeoutFor(timeout))
      this.logger.log('Executing code:', code)

      const customConsole = {
        log: (...args: any[]) => {
          consoleLogs.push({ method: 'log', args })
        },
        info: (...args: any[]) => {
          consoleLogs.push({ method: 'info', args })
        },
        warn: (...args: any[]) => {
          consoleLogs.push({ method: 'warn', args })
        },
        error: (...args: any[]) => {
          consoleLogs.push({ method: 'error', args })
        },
        debug: (...args: any[]) => {
          consoleLogs.push({ method: 'debug', args })
        },
      }

      const snapshot = async (options: {
        page?: Page
        /** Optional frame to scope the snapshot (e.g. from iframe.contentFrame() or page.frames()) */
        frame?: Frame | FrameLocator
        /** Optional locator to scope the snapshot to a subtree */
        locator?: Locator
        search?: string | RegExp
        showDiffSinceLastCall?: boolean
        mode?: SnapshotMode
        maxDepth?: number
        maxChars?: number
        /** Snapshot format (currently raw only) */
        format?: SnapshotFormat
        /** Select a legacy locator-based view. */
        interactiveOnly?: boolean
        /** Right after a navigation, wait up to 3 s for the page to stop loading. Default true. */
        waitForLoad?: boolean
      } = {}) => {
        // A Locator passed as the page is the scope the caller meant.
        const given = options.page as unknown as Locator | undefined
        if (given && typeof (given as any).mainFrame !== 'function' && typeof given.count === 'function' && !options.locator) {
          options = { ...options, page: undefined, locator: given }
        }
        const usesLegacyView = options.interactiveOnly !== undefined || options.format === 'raw'
        let {
          page: targetPage,
          frame,
          locator,
          search,
          showDiffSinceLastCall = !search,
          // A search looks for text as often as for a control, so it reads the compact view: text and refs.
          mode = usesLegacyView ? undefined : options.search ? 'compact' : 'interactive',
          interactiveOnly,
          maxDepth,
          maxChars = mode && mode !== 'full' ? DEFAULT_SNAPSHOT_MAX_CHARS : undefined,
        } = options
        if (mode !== undefined && !['interactive', 'compact', 'full'].includes(mode)) {
          throw new Error("snapshot mode must be 'interactive', 'compact', or 'full'")
        }
        if (maxChars !== undefined && (!Number.isSafeInteger(maxChars) || maxChars < MIN_SNAPSHOT_MAX_CHARS)) {
          throw new Error(`snapshot maxChars must be an integer of at least ${MIN_SNAPSHOT_MAX_CHARS}`)
        }
        // A CSS selector given as a string ('main', '#cart'): scope to it on the page instead of failing.
        if (typeof (locator as unknown) === 'string' && targetPage) {
          locator = targetPage.locator(locator as unknown as string)
        }
        const resolvedPage = resolveSandboxPage({ helper: 'snapshot', page: targetPage, locator, frame })
        if (locator && (await locator.count()) === 0) {
          // The region may still be rendering, but a selector that matches nothing must not cost the whole timeout.
          await locator.first().waitFor({ state: 'attached', timeout: SNAPSHOT_SCOPE_WAIT_MS }).catch(() => {
            throw new Error(
              `snapshot: the locator matched 0 elements (${locator}). Take a snapshot of the page to find the region, or find it by its label with getByLabel().${/getByRole\('(?:form|region)'/.test(String(locator)) ? " A <form> or <section> without a name has no role for getByRole: use locator('form') or locator('section')." : ''}`,
            )
          })
        }
        // goto(..., { waitUntil: 'domcontentloaded' }) returns on the empty shell of a single-page app.
        // A snapshot taken then would show a progress bar and cost the agent a second call.
        const navigatedAt = this.lastNavigationAt.get(resolvedPage)
        if (options.waitForLoad !== false && navigatedAt !== undefined && Date.now() - navigatedAt < SNAPSHOT_SETTLE_WINDOW_MS) {
          await this.settlePage(resolvedPage, SNAPSHOT_SETTLE_TIMEOUT_MS)
        } else if (options.waitForLoad !== false && !frame && (await pageShowsBusy(resolvedPage))) {
          // A submit that shows "Sending…" (aria-busy, a progress bar without a value): the snapshot taken then
          // showed the busy state, and agents added a fixed wait and a second call for the result.
          await this.settlePage(resolvedPage, SNAPSHOT_BUSY_WAIT_MS)
        } else if (options.waitForLoad !== false && !frame && Date.now() - (this.lastClickAt.get(resolvedPage) ?? 0) < SNAPSHOT_AFTER_CLICK_MS && getNetworkActivity(resolvedPage).inFlight > 0) {
          // A click a moment ago whose request is still out (a sign-in, a search): the snapshot showed the old
          // view, and agents took a second one.
          await this.settlePage(resolvedPage, SNAPSHOT_AFTER_CLICK_MS)
        }
        const shouldCacheSnapshot = !frame
        const wantInlineStyles = shouldCacheSnapshot && !search && !locator
        // Start page DOM probes in parallel with getAriaSnapshot instead of blocking capture() on them.
        const pageProbePromise: Promise<{ frameNotes: string; inlineStyles?: Record<string, string> }> =
          !frame && mode !== undefined
            ? (locator
                ? describeScrollingLists(locator)
                    .catch(() => '')
                    .then((note) => ({ notes: note ? [note] : [], inlineStyles: undefined as Record<string, string> | undefined }))
                : Promise.all([
                    describeChildFrames(resolvedPage).catch(() => ''),
                    probeSnapshotPage(resolvedPage, wantInlineStyles).catch(() => ({
                      notes: [] as string[],
                      inlineStyles: undefined as Record<string, string> | undefined,
                    })),
                  ]).then(([childFrames, probed]) => ({
                    notes: [childFrames, ...probed.notes].filter(Boolean),
                    inlineStyles: probed.inlineStyles,
                  }))
              ).then(({ notes, inlineStyles }) => ({
                frameNotes: notes
                  .join('\n')
                  .split('\n')
                  .filter(Boolean)
                  // The whole note once per list and document; later snapshots get its first sentence only.
                  .map((note) =>
                    !note.startsWith('[scrolls') || this.firstSearchNote(resolvedPage, note)
                      ? note
                      : note.replace(/ More rows load[\s\S]*\]$/, (tail) => {
                          const rowKey = /Track rows by their (\S+) attribute/.exec(tail)?.[1]
                          return `${rowKey ? ` Rows carry ${rowKey}.` : ''} Its scrollRegion, openEachRow and collectRows calls are in this page's first [scrolls] note.]`
                        }),
                  )
                  .join('\n'),
                inlineStyles,
              }))
            : Promise.resolve({ frameNotes: '', inlineStyles: undefined })
        let frameNotes = ''
        const withPageUrl = (body: string, { condense = false }: { condense?: boolean } = {}) => {
          // A frame's snapshot says which frame it read: agents could not tell with the page's address.
          const frameUrl = frame && typeof (frame as Frame).url === 'function' ? (frame as Frame).url() : undefined
          const url = frameUrl ? `${frameUrl} (frame of ${resolvedPage.url()})` : resolvedPage.url()
          const boundedUrl = maxChars !== undefined ? shortenUrlForOutput(url) : url
          // The iframe notes are part of the answer, so they come out of the same budget.
          const budget =
            maxChars === undefined ? undefined : Math.max(MIN_SNAPSHOT_MAX_CHARS, maxChars - (frameNotes ? frameNotes.length + 1 : 0))
          const bounded = budget === undefined ? body : limitSnapshotOutput({ snapshot: body, maxChars: budget, condense })
          return `URL: ${boundedUrl}\n${bounded}${frameNotes ? `\n${frameNotes}` : ''}`
        }
        const navigatedMessage = 'Page navigated while the accessibility snapshot was being captured. Try again.'
        const capture = async () => {
          const documentGeneration = this.pageDocumentGenerations.get(resolvedPage) || 0
          const checkDocument = () => {
            if ((this.pageDocumentGenerations.get(resolvedPage) || 0) !== documentGeneration) {
              throw new Error(navigatedMessage)
            }
          }
          const result = await getAriaSnapshot({
            page: resolvedPage,
            frame,
            locator,
            interactiveOnly,
            mode,
            maxDepth,
            // A search must still find every option by its name.
            collapseOptions: !search && mode !== 'full',
            reference: mode && mode !== 'full'
              ? (reference) => {
                  checkDocument()
                  return this.rememberSnapshotReference(resolvedPage, reference)
                }
              : undefined,
          })
          checkDocument()
          return result
        }
        // A redirect right after goto() swaps the document mid-capture. Take the snapshot of the page that
        // loads next instead of handing the agent a retry.
        const retryUntil = Date.now() + SNAPSHOT_NAVIGATION_RETRY_MS
        let captured: Awaited<ReturnType<typeof capture>>
        while (true) {
          try {
            captured = await capture()
            break
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const navigated = message === navigatedMessage || NAVIGATION_RACE_ERROR.test(message)
            if (!navigated || locator || Date.now() >= retryUntil) {
              throw error
            }
            await sleep(200)
          }
        }
        // An app that draws itself after DOMContentLoaded gave an empty first snapshot and cost the agent a
        // second call: wait for its first control, once, while the page is fresh.
        // A page of text only (a result page after a submit) has nothing to wait for: show its text instead.
        if (mode === 'interactive' && options.waitForLoad !== false && !captured.snapshot.trim() && !(captured.hiddenText ?? 0) && !locator && !frame && navigatedAt !== undefined && Date.now() - navigatedAt < EMPTY_SNAPSHOT_RETRY_WINDOW_MS) {
          const appeared = await resolvedPage
            .locator('button, a[href], input, select, textarea, [role="button"], [role="link"], [role="textbox"], [tabindex="0"]')
            .first()
            .waitFor({ state: 'visible', timeout: EMPTY_SNAPSHOT_WAIT_MS })
            .then(() => true, () => false)
          if (appeared) {
            await this.settlePage(resolvedPage, SNAPSHOT_SETTLE_TIMEOUT_MS)
            captured = await capture().catch(() => captured)
          }
        }
        // A short page: its few lines of text (a code to type, a step title, a total) cost agents a second call
        // in compact mode. Show them at once when they are few and no mode was asked for.
        const hiddenLines = captured.hiddenText ?? 0
        if (mode === 'interactive' && options.mode === undefined && !locator && captured.refs.length <= SMALL_PAGE_CONTROLS && hiddenLines <= SMALL_PAGE_TEXT_LINES && (hiddenLines >= HIDDEN_TEXT_NOTE_MIN || (hiddenLines > 0 && !captured.snapshot.trim()))) {
          mode = 'compact'
          captured = await capture().catch(() => captured)
        }
        const { snapshot: rawSnapshot, refs, getSelectorForRef, hiddenText = 0 } = captured
        const snapshotStr = rawSnapshot.toWellFormed?.() ?? rawSnapshot

        const refToLocator = new Map<string, string>()
        for (const entry of refs) {
          const locatorStr = getSelectorForRef(entry.ref)
          if (locatorStr) {
            refToLocator.set(entry.shortRef, locatorStr)
          }
        }
        this.lastRefToLocator.set(resolvedPage, refToLocator)

        // Cache keyed by locator selector so full-page and locator-scoped snapshots
        // don't pollute each other's diff baselines
        const detail = mode ?? (interactiveOnly ? 'legacy-interactive' : 'legacy-full')
        const snapshotKey = JSON.stringify([locator?.selector(), detail, maxDepth])
        let pageSnapshots = this.lastSnapshots.get(resolvedPage)
        if (!pageSnapshots) {
          pageSnapshots = new Map()
          this.lastSnapshots.set(resolvedPage, pageSnapshots)
        }
        const previousSnapshot = shouldCacheSnapshot ? pageSnapshots.get(snapshotKey) : undefined
        // The cache holds what the agent last saw. A search shows only the matching lines, so it must not
        // make the next snapshot answer "no changes" about content the agent never got.
        // A view cut to a smaller maxChars left part of the page unseen: a call with a larger budget asks for
        // that part, and "no changes" would hide it. The budget each cut view had is kept for this.
        let cutKeys = this.cutSnapshotKeys.get(resolvedPage)
        if (!cutKeys) {
          cutKeys = new Map()
          this.cutSnapshotKeys.set(resolvedPage, cutKeys)
        }
        const cutAt = cutKeys.get(snapshotKey)
        const asksForMore = cutAt !== undefined && (maxChars === undefined || maxChars > cutAt)
        if (shouldCacheSnapshot && (!search || showDiffSinceLastCall)) {
          pageSnapshots.delete(snapshotKey)
          pageSnapshots.set(snapshotKey, snapshotStr)
          // A long-lived tab scoped to many locators would keep every baseline: keep the latest few.
          for (const oldKey of [...pageSnapshots.keys()].slice(0, Math.max(0, pageSnapshots.size - MAX_SNAPSHOT_BASELINES))) {
            pageSnapshots.delete(oldKey)
            cutKeys.delete(oldKey)
          }
          if (!search && maxChars !== undefined && snapshotStr.length > maxChars) {
            cutKeys.set(snapshotKey, maxChars)
          } else {
            cutKeys.delete(snapshotKey)
          }
        }

        const probed = await pageProbePromise
        frameNotes = probed.frameNotes
        const stylesBefore = this.snapshotStyles.get(resolvedPage)
        const stylesNow =
          probed.inlineStyles ??
          (wantInlineStyles
            ? await evaluateIsolated({ target: resolvedPage, fn: readInlineStyles }).catch(() => undefined)
            : undefined)
        if (stylesNow) this.snapshotStyles.set(resolvedPage, stylesNow)

        // Diff defaults off when search is provided, but agent can explicitly enable both
        if (showDiffSinceLastCall && previousSnapshot && shouldCacheSnapshot) {
          const diffResult = createSmartDiff({
            oldContent: previousSnapshot,
            newContent: snapshotStr,
            label: 'snapshot',
          })
          if (diffResult.type === 'no-change' && asksForMore && !search) {
            return withPageUrl(snapshotStr, { condense: true })
          }
          if (diffResult.type === 'no-change') {
            const restyled = stylesBefore && stylesNow ? describeStyleChanges(stylesBefore, stylesNow) : ''
            return withPageUrl(
              restyled
                ? `No changes in the accessibility tree since last snapshot, but inline styles changed (a bar, slider or animation drawn with CSS): ${restyled}. Read such state with evaluate.`
                : 'No changes since last snapshot. Use showDiffSinceLastCall: false to see full content.',
            )
          }
          return withPageUrl(search ? searchSnapshot({ snapshot: diffResult.content, search }) : diffResult.content)
        }

        if (!search) {
          if (mode === 'interactive' && !snapshotStr.trim()) {
            return withPageUrl("No interactive elements found. Use mode: 'compact' to read visible text.")
          }
          // Agents read prices, counts and messages from page text that this view leaves out, and wrote
          // their own innerText reads for it: say where that text is.
          const textNote =
            mode === 'interactive' && hiddenText >= HIDDEN_TEXT_NOTE_MIN
              ? `\n[${hiddenText} lines of page text are not shown (descriptions, prices, messages): snapshot({ page, mode: 'compact' }) shows them with the controls; snapshot({ page, search: /words/ }) finds one.]`
              : ''
          const body = mode
            ? `${snapshotStr}${textNote}`
            : `${snapshotStr}\n\nuse refToLocator({ ref: 'e3', page: state.page }) to get locators for ref strings.`
          return withPageUrl(body, { condense: true })
        }

        return withPageUrl(searchSnapshot({ snapshot: snapshotStr, search }))
      }

      const refToLocator = (options: { ref: string; page?: Page }): string | null => {
        const targetPage = resolveSandboxPage({ helper: 'refToLocator', page: options.page })
        const map = this.lastRefToLocator.get(targetPage)
        if (!map) {
          return null
        }
        return map.get(String(options.ref ?? '').replace(/^@/, '')) ?? null
      }

      /**
       * Scroll the region that holds an element. The scroller of a list is often a wrapper above it or a
       * child inside it, and setting scrollTop does not always load more rows: a wheel over it does.
       */
      const scrollRegion = async (options: { locator?: Locator; ref?: string; page?: Page; by?: number; to?: number }) => {
        // to: a position from the top, as for a row far down a long list whose row height is known.
        const absolute = typeof options?.to === 'number' && Number.isFinite(options.to)
        if (!absolute && (typeof options?.by !== 'number' || !Number.isFinite(options.by))) {
          throw new Error('scrollRegion requires by: a number of pixels, negative to scroll up (or to: a position from the top).')
        }
        if (options.locator && !options.ref && (await options.locator.count()) === 0) {
          // A selector that matches nothing must not cost the whole timeout, but a list may still be rendering.
          await options.locator.first().waitFor({ state: 'attached', timeout: SNAPSHOT_SCOPE_WAIT_MS }).catch(() => {
            throw new Error(
              `scrollRegion: the locator matched 0 elements (${options.locator}). Take a snapshot to find the list, or pass the ref of a row in it.`,
            )
          })
        }
        const handle = options.ref
          ? await elementForRef({ ref: options.ref, page: options.page })
          : await options.locator?.first().elementHandle()
        if (!handle) {
          throw new Error('scrollRegion requires a locator or a ref of the list, or of an element in it.')
        }
        const targetPage = options.ref ? resolveSandboxPage({ helper: 'scrollRegion', page: options.page }) : options.locator!.page()
        const scroller = (
          await handle.evaluateHandle((start: any) => {
            const view = (globalThis as any).window
            const range = (element: any) => {
              const overflow = view.getComputedStyle(element).overflowY
              return overflow === 'auto' || overflow === 'scroll' ? element.scrollHeight - element.clientHeight : 0
            }
            if (range(start) > 20) {
              return start
            }
            // A list is often a wrapper around its scroller: take the scroller inside that fills most of it.
            let inside: any
            for (const element of [...start.querySelectorAll('*')].slice(0, 3000) as any[]) {
              if (element.clientHeight * 2 >= start.clientHeight && range(element) > 20 && range(element) > (inside ? range(inside) : 0)) {
                inside = element
              }
            }
            if (inside) {
              return inside
            }
            for (let element = start.parentElement; element && element !== view.document.documentElement; element = element.parentElement) {
              if (range(element) > 20) {
                return element
              }
            }
            return view.document.scrollingElement
          })
        ).asElement()
        if (!scroller) {
          throw new Error('scrollRegion: found no scrolling element at, above or inside the locator.')
        }
        if (absolute) {
          options = { ...options, by: options.to! - (await scroller.evaluate((element: any) => element.scrollTop)) }
        }
        const read = () => {
          return scroller.evaluate((element: any) => {
            const view = (globalThis as any).window
            const box = element.getBoundingClientRect()
            const left = Math.max(box.left, 0)
            const top = Math.max(box.top, 0)
            return {
              top: Math.round(element.scrollTop),
              height: element.scrollHeight,
              viewHeight: element.clientHeight,
              // A point inside the part of the scroller that is on screen.
              x: (left + Math.min(box.right, view.innerWidth)) / 2,
              y: (top + Math.min(box.bottom, view.innerHeight)) / 2,
            }
          })
        }
        const before = await read()
        await targetPage.mouse.move(before.x, before.y)
        const by = options.by ?? 0
        await targetPage.mouse.wheel(0, by)
        let after = before
        for (let attempt = 0; attempt < 6; attempt++) {
          await sleep(100)
          after = await read()
          if (after.top !== before.top || after.height !== before.height) {
            break
          }
        }
        const short = absolute && Math.abs(after.top - options.to!) > 2 && after.height - after.viewHeight >= options.to!
        if (short) {
          // A long jump the wheel did not finish: set the position itself.
          await scroller.evaluate((element: any, to: number) => (element.scrollTop = to), options.to!)
          await sleep(150)
          after = await read()
        } else if (after.top === before.top && after.height === before.height) {
          // The wheel went to something else, such as an overlay: scroll the element itself.
          await scroller.evaluate((element: any, distance: number) => element.scrollBy(0, distance), by)
          await sleep(150)
          after = await read()
        }
        return {
          scrolled: after.top !== before.top || after.height !== before.height,
          top: after.top,
          height: after.height,
          viewHeight: after.viewHeight,
          atStart: after.top <= 0,
          atEnd: after.top + after.viewHeight >= after.height - 2,
        }
      }

      const elementForRef = async (options: { ref: string; page?: Page }): Promise<ElementHandle> => {
        const targetPage = resolveSandboxPage({ helper: 'elementForRef', page: options.page })
        if (!/^@?e[1-9]\d*$/.test(options.ref)) {
          throw new Error('elementForRef requires a reference such as @e3 from a recent snapshot.')
        }
        const reference = this.snapshotReferences.get(targetPage)?.byRef.get(options.ref.replace(/^@/, ''))
        if (!reference) {
          throw new Error(`Snapshot reference ${options.ref} is unavailable on this page. Take a fresh snapshot.`)
        }
        const element = await resolveSnapshotReference({ page: targetPage, reference })
        // A styled checkbox or radio keeps the real input under its own drawn mark, so a click on the input
        // waits for something that never moves. The mark belongs to the same control: click it instead.
        // An action through a ref is an action of agent code: say so, as the Locator calls do.
        for (const method of ['fill', 'press', 'type', 'check', 'uncheck', 'setChecked', 'selectOption', 'dblclick', 'tap', 'setInputFiles', 'dispatchEvent'] as const) {
          const original = (element as any)[method]?.bind(element)
          if (original) {
            ;(element as any)[method] = (...args: unknown[]) => notifyAction(targetPage, method).then(() => original(...args))
          }
        }
        const click = element.click.bind(element)
        element.click = async (clickOptions) => {
          await notifyAction(targetPage, 'click')
          const ownCover = clickOptions?.force || clickOptions?.position ? null : await element.evaluateHandle((node) => {
            const input = node as unknown as { type?: string; getAttribute(name: string): string | null; getBoundingClientRect(): any; contains(other: unknown): boolean; parentElement: any; labels?: Iterable<unknown>; ownerDocument: any }
            const isToggle = input.type === 'checkbox' || input.type === 'radio' || /^(checkbox|radio|switch)$/.test(input.getAttribute('role') ?? '')
            if (!isToggle) {
              return null
            }
            const box = input.getBoundingClientRect()
            const top = input.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
            if (!top || top === node || input.contains(top)) {
              return null
            }
            // Only a cover that is part of this control: its label, a sibling inside the same small wrapper, or
            // a cell around it (a file list's row-selection cell) that holds no other control.
            const inLabel = [...(input.labels ?? [])].some((label: any) => label.contains(top))
            const wrapper = input.parentElement
            const scope = top.contains(node) ? top : wrapper && wrapper.contains(top) ? wrapper : null
            const ownScope = scope && scope.querySelectorAll('input,button,a[href],select,textarea').length === 1
            return inLabel || ownScope ? top : null
          }).then((handle) => handle.asElement()).catch(() => null)
          if (ownCover) {
            return await ownCover.click(clickOptions)
          }
          return await click(clickOptions)
        }
        return element
      }

      const getLocatorStringForElement = async (element: Locator | ElementHandle) => {
        if (!element || typeof element.evaluate !== 'function') {
          throw new Error('getLocatorStringForElement: argument must be a Playwright Locator or ElementHandle')
        }
        const elementPage = 'page' in element ? element.page() : (await element.ownerFrame())?.page()
        if (!elementPage) {
          throw new Error('getLocatorStringForElement: could not get the page of this element')
        }
        const hasGenerator = await elementPage.evaluate(() => !!(globalThis as any).__selectorGenerator)
        if (!hasGenerator) {
          const scriptPath = path.join(__dirname, '..', 'dist', 'selector-generator.js')
          const scriptContent = fs.readFileSync(scriptPath, 'utf-8')
          const cdp = await getCDPSession({ page: elementPage })
          await cdp.send('Runtime.evaluate', { expression: scriptContent })
        }
        const generateLocator = (el: any) => {
          const { createSelectorGenerator, toLocator } = (globalThis as any).__selectorGenerator
          const generator = createSelectorGenerator(globalThis)
          const result = generator(el)
          return toLocator(result.selector, 'javascript')
        }
        return 'page' in element ? await element.evaluate(generateLocator) : await element.evaluate(generateLocator)
      }

      const getLatestLogs = async (options: {
        page?: Page
        count?: number
        search?: string | RegExp
        // When true, only return logs added since the last getLatestLogs call
        // with sinceLastCall: true. First call returns all buffered logs.
        // Cursors are tracked per page so navigations and new logs are
        // never missed. Useful for checking page errors after each action.
        sinceLastCall?: boolean
      } = {}) => {
        const { page: requestedPage, count, search, sinceLastCall = false } = options
        const filterPage = resolveSandboxPage({ helper: 'getLatestLogs', page: requestedPage })
        let allLogs: string[] = []

        // Collect logs, optionally slicing from cursor when sinceLastCall is set
        const collectLogs = (targetPage: Page): string[] => {
          const logs = this.browserLogs.get(targetPage) || []
          if (!sinceLastCall) {
            return logs
          }
          const cursor = this.pageLogCursor.get(targetPage) || 0
          return logs.slice(cursor)
        }

        const relatedPages = this.pagesRelatedToPage(filterPage)
        if (this.patchright) {
          await Promise.all(
            relatedPages
              .filter((relatedPage) => !relatedPage.isClosed())
              .map((relatedPage) => {
                return this.readPatchrightLogs(relatedPage).catch((e) => {
                  this.logger.error('[Executor] Failed to read Patchright page logs:', e)
                })
              }),
          )
        }
        allLogs = relatedPages.flatMap((relatedPage) => {
          return collectLogs(relatedPage)
        })

        // Advance cursors after collecting so next sinceLastCall call starts fresh
        if (sinceLastCall) {
          for (const p of relatedPages) {
            const logs = this.browserLogs.get(p)
            if (logs) {
              this.pageLogCursor.set(p, logs.length)
            }
          }
        }

        if (search) {
          const matchIndices: number[] = []
          for (let i = 0; i < allLogs.length; i++) {
            const log = allLogs[i]
            const isMatch = typeof search === 'string' ? log.includes(search) : isRegExp(search) && search.test(log)
            if (isMatch) matchIndices.push(i)
          }

          const CONTEXT_LINES = 5
          const includedIndices = new Set<number>()
          for (const idx of matchIndices) {
            const start = Math.max(0, idx - CONTEXT_LINES)
            const end = Math.min(allLogs.length - 1, idx + CONTEXT_LINES)
            for (let i = start; i <= end; i++) {
              includedIndices.add(i)
            }
          }

          const sortedIndices = [...includedIndices].sort((a, b) => a - b)
          const result: string[] = []
          for (let i = 0; i < sortedIndices.length; i++) {
            const logIdx = sortedIndices[i]
            if (i > 0 && sortedIndices[i - 1] !== logIdx - 1) {
              result.push('---')
            }
            result.push(allLogs[logIdx])
          }
          allLogs = result
        }

        return count !== undefined ? allLogs.slice(-count) : allLogs
      }

      const clearAllLogs = () => {
        this.browserLogs.clear()
        this.pageLogCursor.clear()
      }

      const getCDPSession = async (options: { page: Page }) => {
        if (options.page.isClosed()) {
          throw new Error('Cannot create CDP session for closed page')
        }
        return await getCDPSessionForPage({ page: options.page })
      }

      const createDebugger = (options: { cdp: ICDPSession }) => new Debugger(options)
      const createEditor = (options: { cdp: ICDPSession }) => new Editor(options)

      const getStylesForLocatorFn = async (options: { locator: any }) => {
        const cdp = await getCDPSession({ page: options.locator.page() })
        return getStylesForLocator({ locator: options.locator, cdp })
      }

      const getReactSourceFn = async (options: { locator: any }) => {
        const cdp = await getCDPSession({ page: options.locator.page() })
        return getReactSource({ locator: options.locator, cdp })
      }

      const getReactComponentInfoFn = async (options: { locator: Locator | ElementHandle }) => {
        const targetPage = await (async (): Promise<Page | null> => {
          if ('page' in options.locator) {
            return options.locator.page()
          }

          return (await options.locator.ownerFrame())?.page() ?? null
        })()
        if (!targetPage) {
          throw new Error('Could not get page from locator')
        }
        const cdp = await getCDPSession({ page: targetPage })
        return getReactComponentInfo({ locator: options.locator, cdp })
      }

      const inspectPinnedElement = async (pageUrl: string, elementExpression: string) => {
        const targetPage = context.pages().findLast((candidate) => candidate.url() === pageUrl)
        if (!targetPage) {
          throw new Error(`No Better Playwriter tab with url ${pageUrl}. Enable Better Playwriter on that tab and pin the element again.`)
        }

        this.userState.page = targetPage
        const handle = (await targetPage.evaluateHandle((expression) => {
          return Function(`return (${expression})`)()
        }, elementExpression)).asElement()

        const result = await (async () => {
          if (!handle) {
            return { url: targetPage.url(), outerHTML: null, react: null }
          }
          return {
            url: targetPage.url(),
            outerHTML: await handle.evaluate((el) => el.outerHTML),
            react: await getReactComponentInfoFn({ locator: handle }),
          }
        })()

        console.log(result)
        return result
      }

      const screenshotCollector: ScreenshotResult[] = []
      // Separate collector for images produced by resizeImageForAgent() calls.
      // These get merged into result.images so the CLI can emit them via Kitty Graphics.
      const resizedImageCollector: Array<{ data: string; mimeType: string }> = []

      const resizeImageForAgentFn: typeof resizeImageForAgent = async (options) => {
        const result = await resizeImageForAgent(options)
        resizedImageCollector.push({ data: result.buffer.toString('base64'), mimeType: result.mimeType })
        return result
      }

      const screenshotWithAccessibilityLabelsFn = async (options: {
        page: Page
        locator?: Locator
        interactiveOnly?: boolean
        ifChanged?: boolean
      }): Promise<void> => {
        const targetPage = resolveSandboxPage({ helper: 'screenshotWithAccessibilityLabels', page: options?.page })
        const { locator, interactiveOnly, ifChanged } = options
        const scope = JSON.stringify([locator?.selector(), interactiveOnly ?? true])
        const documentGeneration = this.pageDocumentGenerations.get(targetPage) || 0
        const capture: ScreenshotResult[] = []
        let fingerprint: string | undefined
        const { refToLocator } = await screenshotWithAccessibilityLabels({
          page: targetPage,
          locator,
          interactiveOnly,
          // Same refs as snapshot(): the label e12 on the image is @e12 in the text and in elementForRef.
          reference: interactiveOnly === false
            ? undefined
            : (reference) => this.rememberSnapshotReference(targetPage, reference),
          collector: capture,
          shouldEmit: (buffer) => {
            fingerprint = crypto.createHash('sha256').update(buffer).digest('hex')
            return !ifChanged || fingerprint !== this.lastScreenshotHashes.get(targetPage)?.get(scope)
          },
          logger: {
            info: (...args) => {
              this.logger.error('[playwriter]', ...args)
            },
            error: (...args) => {
              this.logger.error('[playwriter]', ...args)
            },
          },
        })
        // Labels show these refs, so refToLocator must resolve them, not an older snapshot's
        if ((this.pageDocumentGenerations.get(targetPage) || 0) === documentGeneration) {
          this.lastRefToLocator.set(targetPage, refToLocator)
          if (capture.length && fingerprint) {
            let hashes = this.lastScreenshotHashes.get(targetPage)
            if (!hashes) {
              hashes = new Map()
              this.lastScreenshotHashes.set(targetPage, hashes)
            }
            hashes.set(scope, fingerprint)
          }
        }
        for (const shot of capture) {
          screenshotCollector.push({
            ...shot,
            snapshot: limitSnapshotOutput({ snapshot: shot.snapshot, maxChars: DEFAULT_SNAPSHOT_MAX_CHARS }),
          })
        }
        if (capture.length === 0) {
          customConsole.log('Screenshot unchanged.')
        }
      }

      const self = this
      const ghostCursorController = this.ghostCursorController

      const showGhostCursor = async (options?: ({ page?: Page } & GhostCursorClientOptions)) => {
        const targetPage = resolveSandboxPage({ helper: 'ghostCursor.show', page: options?.page })
        const cursorOptions: GhostCursorClientOptions | undefined = (() => {
          if (!options) {
            return undefined
          }

          const { page: _ignoredPage, ...rest } = options
          return rest
        })()

        await ghostCursorController.show({ page: targetPage, cursorOptions })
      }

      const hideGhostCursor = async (options?: { page?: Page }) => {
        const targetPage = resolveSandboxPage({ helper: 'ghostCursor.hide', page: options?.page })
        await ghostCursorController.hide({ page: targetPage })
      }

      // Native screen recording
      const captureLogger = {
        log: (...args: unknown[]) => {
          this.logger.log('[playwriter]', ...args)
        },
        error: (...args: unknown[]) => {
          this.logger.error('[playwriter]', ...args)
        },
      }
      const recordingApi = createRecordingApi({
        ghostCursorController,
        logger: captureLogger,
        cwd: self.sessionCwd,
        onWarning: (message) => {
          self.enqueueWarning(message)
        },
        onStart: () => {
          self.recordingStartedAt = Date.now()
          self.executionTimestamps = []
        },
        onFinish: () => {
          self.recordingStartedAt = null
          self.executionTimestamps = []
        },
        getExecutionTimestamps: () => {
          return self.executionTimestamps
        },
      })

      let streamApi: Promise<ReturnType<typeof createStreamApi>> | undefined
      const getStreamApi = () => {
        streamApi ??= import('./screen-stream.js').then(({ createStreamApi }) => createStreamApi({ logger: captureLogger }))
        return streamApi
      }

      const sandboxedGetBuiltinModule = (id: string) => {
        if (!ALLOWED_MODULES.has(id)) {
          throw Object.assign(
            new Error(
              `Module "${id}" is not allowed in the sandbox. ` +
                `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
            ),
            { name: 'ModuleNotAllowedError' },
          )
        }
        if (id === 'fs' || id === 'node:fs') {
          return self.scopedFs
        }
        return process.getBuiltinModule(id)
      }

      const DEFAULT_INSPECT_PROPS = ['overflow-y', 'overflow-x', 'position', 'max-height', 'display', 'flex-direction', 'flex-shrink']
      const INSPECT_ARIA = ['aria-expanded', 'aria-selected', 'aria-hidden', 'aria-disabled', 'aria-checked', 'aria-pressed', 'aria-current']

      const inspect = async (options: { locator: Locator; properties?: string[] }) => {
        const { locator, properties } = options
        const box = await locator.boundingBox()
        const boxStr = box ? `x=${Math.round(box.x)} y=${Math.round(box.y)} w=${Math.round(box.width)} h=${Math.round(box.height)}` : 'not visible'
        const domInfo = await locator.evaluate((el, args) => {
          const cs = window.getComputedStyle(el as any)
          const h = el as any
          const tag = el.tagName.toLowerCase()
          const cls = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean)[0]
          const lines = [
            `Element: ${cls ? tag + '.' + cls : tag}`,
            `Box: ${args.box}`,
            `Children: ${el.children.length}  Text length: ${(el.textContent || '').trim().length}`,
            `Scroll Y: size=${el.scrollHeight} client=${el.clientHeight} overflowing=${el.scrollHeight > el.clientHeight} top=${el.scrollTop}`,
            `Scroll X: size=${el.scrollWidth} client=${el.clientWidth} overflowing=${el.scrollWidth > el.clientWidth} left=${el.scrollLeft}`,
            `Styles: ${args.props.map((p: string) => `${p}=${cs.getPropertyValue(p) || 'unset'}`).join(' ')}`,
          ]
          // Visibility (only non-defaults)
          const vis = [
            cs.opacity !== '1' && `opacity=${cs.opacity}`,
            cs.visibility !== 'visible' && `visibility=${cs.visibility}`,
            cs.pointerEvents !== 'auto' && `pointer-events=${cs.pointerEvents}`,
            !args.hasBox && 'not rendered',
          ].filter(Boolean)
          if (vis.length) lines.push(`Visibility: ${vis.join(' ')}`)
          // Input state (form controls only)
          if (el.matches('input, textarea, select, button, option')) {
            const parts = [
              el.matches('input, textarea, select, option') && `value="${String(h.value).slice(0, 200)}"`,
              el.matches('input') && 'checked' in h && `checked=${h.checked}`,
              h.disabled && 'disabled',
              h.readOnly && 'readOnly',
            ].filter(Boolean)
            if (parts.length) lines.push(`Input: ${parts.join(' ')}`)
          }
          // Aria attributes (only ones that are set)
          const aria = args.aria.map((a: string) => { const v = el.getAttribute(a); return v !== null ? `${a}=${v}` : null }).filter(Boolean)
          if (aria.length) lines.push(`Aria: ${aria.join(' ')}`)
          return lines.join('\n')
        }, { props: properties?.length ? properties : DEFAULT_INSPECT_PROPS, aria: INSPECT_ARIA, box: boxStr, hasBox: !!box })
        return domInfo
      }


      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      // The list a row helper works on and the attribute that tells its rows apart: given, or found.
      const resolveRows = async (helper: string, options: { list?: Locator; page?: Page; key?: string }): Promise<{ listEl: Locator; key: string }> => {
        let { list, key } = options ?? {}
        // No list given: the tallest named list that scrolls inside the page, the one a [scrolls] note names first.
        if (!list && options?.page) {
          // A single-page app draws its list after domcontentloaded: wait for one, up to 15 s.
          let main = await mainScrollingList(options.page)
          for (const started = Date.now(); !main && Date.now() - started < 15_000; ) {
            await sleep(500)
            main = await mainScrollingList(options.page)
          }
          if (!main) {
            throw new Error(`${helper}: the page has no named list that scrolls after 15 s. Take a snapshot to find the list and pass list: a locator of it.`)
          }
          list = main.list
          key ||= main.key || undefined
        }
        if (!list || typeof (list as Locator).count !== 'function') {
          throw new Error(`${helper} requires list: a locator of the list, e.g. ${helper}({ list: state.page.getByRole('listbox').first() }), or page: a page with a named list that scrolls.`)
        }
        if (key !== undefined && (typeof key !== 'string' || !key)) {
          throw new Error(`${helper}: key is the row attribute the [scrolls] note names, e.g. key: 'data-id', or leave it out.`)
        }
        const listEl = list.first()
        if ((await list.count()) === 0) {
          await listEl.waitFor({ state: 'attached', timeout: SNAPSHOT_SCOPE_WAIT_MS }).catch(() => {
            throw new Error(`${helper}: the list locator matched 0 elements (${list}). Take a snapshot to find the list.`)
          })
        }
        // No key given for a list passed in: the row attribute the [scrolls] note finds, when the note is about
        // this list. Both must agree, or the helper tracks parts of rows the note does not mean.
        if (!key) {
          const main = await mainScrollingList(listEl.page()).catch(() => undefined)
          const mainHandle = main?.key ? await main.list.elementHandle().catch(() => null) : null
          const sameList = mainHandle ? await listEl.evaluate((node: any, other: any) => node.contains(other) || other.contains(node), mainHandle).catch(() => false) : false
          key = sameList ? main!.key : undefined
        }
        // Else the id or data attribute that most rows carry, each with its own value: the row's own first, then
        // a data attribute inside it. A plain id inside a row is usually on one of its parts.
        key ||= await listEl.evaluate((listNode: any) => {
          let rows: any[] = [...listNode.querySelectorAll('[role=option],[role=row],[role=listitem],[role=treeitem],[role=article],li,tr')]
          rows = rows.filter((row) => !rows.some((other) => other !== row && other.contains(row)))
          if (rows.length < 2) rows = [...listNode.children]
          const sample = rows.slice(0, 60)
          const rank = (name: string) => (name.startsWith('data-') && /(?:id|key)$/i.test(name) ? 0 : name === 'id' ? 1 : 2)
          const pick = (inside: boolean) => {
            const carriers = new Map<string, number>()
            const values = new Map<string, Set<string>>()
            for (const row of sample) {
              const seen = new Set<string>()
              for (const element of inside ? [...row.querySelectorAll('*')].slice(0, 200) : [row]) {
                for (const attribute of element.attributes) {
                  const name = attribute.name
                  const allowed = inside ? name.startsWith('data-') : name === 'id' || name.startsWith('data-')
                  if (!allowed || !attribute.value || attribute.value.length > 80 || seen.has(name)) continue
                  seen.add(name)
                  carriers.set(name, (carriers.get(name) ?? 0) + 1)
                  values.set(name, (values.get(name) ?? new Set()).add(attribute.value))
                }
              }
            }
            return (
              [...carriers]
                .filter(([name, carried]) => carried >= 2 && carried >= sample.length * 0.6 && (values.get(name)?.size ?? 0) >= carried - 1)
                .sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1])[0]?.[0] ?? ''
            )
          }
          return pick(false) || pick(true)
        })
        if (!key) {
          throw new Error(`${helper}: found no attribute that tells the rows apart. Pass key: one, e.g. key: 'data-id'; getCleanHTML of one row shows its attributes.`)
        }
        return { listEl, key }
      }

      // Open each row of a list in screen order and read the pane the click fills. The pane is the region
      // whose text changes after the first click, unless the caller names it.
      const openEachRowInner = async (options: { list?: Locator; page?: Page; key?: string; pane?: Locator; count?: number }) => {
        const { count = 10 } = options ?? {}
        const { listEl, key } = await resolveRows('openEachRow', options ?? {})
        const listPage = listEl.page()
        const landmarks = listPage.locator('[role=main], main, [role=region][aria-label], [role=complementary], [role=document], article')
        // A main region is the pane far more often than a labelled toolbar or side region that also redraws.
        const landmarkRanks = async (): Promise<number[]> =>
          landmarks.evaluateAll((elements: any[]) =>
            elements.map((element) => (element.matches('main, [role=main]') ? 0 : element.matches('[role=document], article') ? 1 : 2)),
          )
        const landmarkTexts = async (): Promise<Array<string | null>> => {
          const listHandle = await listEl.elementHandle()
          return landmarks.evaluateAll(
            (elements: any[], listNode: any) => elements.map((element) => (element.contains(listNode) || listNode.contains(element) ? null : String(element.innerText))),
            listHandle,
          )
        }
        // Changed and then unchanged for a second. Two rows can show the same text: after 4 s a selected row counts.
        const settle = async (read: () => Promise<string>, before: string, row: Locator): Promise<boolean> => {
          let text = before
          for (let i = 0, same = 0; i < 60 && same < 4; i++) {
            await sleep(250)
            const now = await read()
            const changed = now !== before || (i >= 16 && (await row.getAttribute('aria-selected').catch(() => null)) === 'true')
            same = now.trim() && changed && now === text ? same + 1 : 0
            text = now
          }
          return text !== before
        }
        let pane = options.pane
        const readBody = async (): Promise<{ text: string; from: 'body' | 'pane' }> => {
          const body = pane!.locator('[role=document], article').first()
          // The header can come first and hold still while the body is still on its way: give it 3 s more.
          for (let i = 0; i < 12 && !(await body.count()); i++) {
            await sleep(250)
          }
          return (await body.count()) ? { text: (await body.innerText()).trim(), from: 'body' } : { text: (await pane!.innerText()).trim(), from: 'pane' }
        }
        await scrollRegion({ locator: listEl, by: -1_000_000 }).catch(() => {})
        const results: Array<{ id: string; row: string; text: string; from: 'body' | 'pane'; fresh: boolean; check?: string }> = []
        const opened = new Set<string>()
        let step = 300
        for (let round = 0; round < 60 && results.length < count; round++) {
          const ids = [
            ...new Set(
              await listEl.locator(`[${key}]`).evaluateAll(
                (rows: any[], name: string) =>
                  rows
                    // Only the outermost element with the key is a row: one nested in another is a part of it.
                    .filter((row) => row.getBoundingClientRect().height > 0 && !row.parentElement?.closest(`[${name}]`))
                    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
                    .map((row) => row.getAttribute(name) as string),
                key,
              ),
            ),
          ].filter((id) => id && !opened.has(id))
          let redrawn = false
          for (const id of ids.slice(0, count - results.length)) {
            const row = listEl.locator(`[${key}=${JSON.stringify(id)}]`).first()
            if (!(await row.count())) {
              redrawn = true
              break
            }
            opened.add(id)
            // The row's own text, to match the pane to it: the list may redraw the row after the click.
            const rowFull = (await row.innerText()).replace(/\s+/g, ' ').trim()
            const rowText = rowFull.slice(0, 80)
            let fresh = false
            if (options.pane) {
              const before = await pane!.innerText()
              await row.click()
              fresh = await settle(() => pane!.innerText(), before, row)
            } else {
              const before = await landmarkTexts()
              await row.click()
              fresh = await settle(async () => JSON.stringify(await landmarkTexts()), JSON.stringify(before), row)
              const after = await landmarkTexts()
              const ranks = await landmarkRanks()
              // A region that changed, of the best kind, then the outermost one: it holds the most text. With no
              // change the row was open already.
              const score = (index: number) => [after[index] !== before[index] ? 0 : 1, ranks[index] ?? 2, -(after[index]?.length ?? 0)]
              let best = -1
              after.forEach((text, index) => {
                if (text === null) return
                const [a, b] = [score(index), best < 0 ? undefined : score(best)]
                if (!b || a[0]! < b[0]! || (a[0] === b[0] && (a[1]! < b[1]! || (a[1] === b[1] && a[2]! < b[2]!)))) {
                  best = index
                }
              })
              if (best < 0) {
                throw new Error('openEachRow: found no region outside the list for the pane. Pass pane: a locator of it.')
              }
              // Found again for each row: a pane can replace its body element on each click.
              pane = landmarks.nth(best)
            }
            const read = await readBody()
            // A read that may be wrong says why, so the caller checks those rows and trusts the rest.
            const same = results.findIndex((earlier) => earlier.text === read.text)
            // A repeat whose start the row itself shows, as a preview, is this row's own text.
            const bodyStart = read.text.replace(/\s+/g, ' ').slice(0, 40)
            const shownInRow = bodyStart.length >= 8 && rowFull.includes(bodyStart)
            const check = !fresh
              ? 'the pane did not change after the click'
              : read.from === 'pane'
                ? 'no separate body: the text is the whole pane'
                : same >= 0 && !shownInRow
                  ? `same text as results[${same}]`
                  : undefined
            results.push({ id, row: rowText, ...read, fresh, ...(check && { check }) })
          }
          if (results.length >= count || redrawn) {
            continue
          }
          const moved = await scrollRegion({ locator: listEl, by: step })
          if (!moved.scrolled && ids.length === 0) {
            break
          }
          // Less than the visible height: a longer jump skips rows the page never drew.
          step = Math.round(moved.viewHeight * 0.7) || step
        }
        // Back at the top, where the rows start, so the caller's next look finds them in order.
        await scrollRegion({ locator: listEl, by: -1_000_000 }).catch(() => {})
        return results
      }

      // Its clicks are its own: the "after your actions" line would only describe the last row it opened.
      const openEachRow = (options: Parameters<typeof openEachRowInner>[0]) =>
        scriptActions.run(async (page) => {
          this.touchedAt.set(page, Date.now())
        }, () => openEachRowInner(options))

      // Collect the rows of a list that scrolls inside the page, each by the attribute that tells it apart.
      const collectRows = async (options: { list?: Locator; page?: Page; key?: string; count?: number; by?: number }) => {
        const { count = 100 } = options ?? {}
        const { listEl, key } = await resolveRows('collectRows', options ?? {})
        const readRows = (): Promise<Array<[string, string]>> =>
          listEl.locator(`[${key}]`).evaluateAll(
            (rows: any[], name: string) =>
              rows
                // Only the outermost element with the key is a row: one nested in another is a part of it.
                    .filter((row) => row.getBoundingClientRect().height > 0 && !row.parentElement?.closest(`[${name}]`))
                .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
                .map((row) => [row.getAttribute(name) as string, String(row.innerText).trim()] as [string, string]),
            key,
          )
        // A history opens at its end and grows upward; a feed grows downward.
        let by = options?.by
        if (by === undefined) {
          const view = await scrollRegion({ locator: listEl, by: 0 })
          by = view.top > (view.height - view.viewHeight) / 2 ? -1500 : 1500
        }
        const texts = new Map<string, string>()
        let order: string[] = []
        for (let round = 0, idle = 0; round < 200 && texts.size < count && idle < 3; round++) {
          const seen = await readRows()
          const added = [...new Set(seen.map(([id]) => id).filter((id) => id && !texts.has(id)))]
          // A row seen half drawn comes back with its whole text.
          for (const [id, text] of seen) {
            if (id && text.length >= (texts.get(id)?.length ?? 0)) texts.set(id, text)
          }
          order = by < 0 ? [...added, ...order] : [...order, ...added]
          idle = added.length ? 0 : idle + 1
          if (texts.size >= count) break
          const before = seen.map(([id]) => id).join()
          await scrollRegion({ locator: listEl, by })
          // Older rows come a moment after the scroll: wait for the rows to change, up to 2 s.
          for (let i = 0; i < 8; i++) {
            await sleep(250)
            if ((await readRows()).map(([id]) => id).join() !== before) break
          }
        }
        const picked = by < 0 ? order.slice(-count) : order.slice(0, count)
        return picked.map((id) => ({ id, text: texts.get(id)! }))
      }

      let vmContextObj: any = {
        context,
        browser: this.browser,
        state: this.userState,
        signal: abortController.signal,
        // Yield a host event-loop turn so other sessions and Stop agent can run between CPU batches.
        yieldToRelay: async () => {
          abortController.signal.throwIfAborted()
          await nextTurn()
          abortController.signal.throwIfAborted()
        },
        console: customConsole,
        snapshot,
        accessibilitySnapshot: (options?: Parameters<typeof snapshot>[0]) => snapshot({ format: 'raw', ...options }),
        inspect,
        refToLocator,
        elementForRef,
        scrollRegion,
        openEachRow,
        // Agents reach for sleep() out of habit; a ReferenceError midway lost the steps before it.
        sleep: (ms: number) => sleep(Math.max(0, Number(ms) || 0)),
        waitForSettled: async (options: { page?: Page; timeout?: number } = {}) => {
          const targetPage = resolveSandboxPage({ helper: 'waitForSettled', page: options.page })
          return { waitedMs: await this.settlePage(targetPage, options.timeout ?? 8000) }
        },
        collectRows,
        getCleanHTML: async (options: GetCleanHTMLOptions) => {
          if (options?.ref) {
            // A snapshot ref reaches elements that no role or label locator finds.
            const refPage = resolveSandboxPage({ helper: 'getCleanHTML', page: options.page })
            const element = await elementForRef({ ref: options.ref, page: refPage })
            return getCleanHTML({ ...options, locator: undefined, page: refPage, element })
          }
          if (!options?.locator) {
            throw new Error("getCleanHTML requires { locator } or { ref, page }, e.g. getCleanHTML({ locator: state.page }) or getCleanHTML({ ref: '@e12', page: state.page }).")
          }
          return getCleanHTML(options)
        },
        getPageMarkdown: (options: GetPageMarkdownOptions) => {
          resolveSandboxPage({ helper: 'getPageMarkdown', page: options?.page })
          return getPageMarkdown(options)
        },
        getLocatorStringForElement,
        getLatestLogs,
        getLatestRequests: (options: RecentRequestsOptions) => {
          resolveSandboxPage({ helper: 'getLatestRequests', page: options?.page })
          return getLatestRequests(options)
        },
        clearAllLogs,
        waitForPageLoad: (options: WaitForPageLoadOptions) => {
          const loadPage = resolveSandboxPage({ helper: 'waitForPageLoad', page: options?.page })
          return waitForPageLoad({ network: () => getNetworkActivity(loadPage), ...options })
        },
        getCDPSession,
        createDebugger,
        createEditor,
        getStylesForLocator: getStylesForLocatorFn,
        formatStylesAsText,
        getReactSource: getReactSourceFn,
        getReactComponentInfo: getReactComponentInfoFn,
        inspectPinnedElement,
        screenshotWithAccessibilityLabels: screenshotWithAccessibilityLabelsFn,
        resizeImageForAgent: resizeImageForAgentFn,
        // Backward-compatible alias for resizeImageForAgent
        resizeImage: resizeImageForAgentFn,
        ghostCursor: {
          show: showGhostCursor,
          hide: hideGhostCursor,
        },
        handoff: (options: HandoffOptions) => {
          const page = resolveSandboxPage({ helper: 'handoff', page: options?.page })
          handoffPages.add(page)
          return handoff(options)
        },
        waitForHandoff: async (options: WaitForHandoffOptions) => {
          const page = resolveSandboxPage({ helper: 'waitForHandoff', page: options?.page })
          handoffPages.add(page)
          const targetId = page.targetId()
          if (targetId) onHandoffChange?.(targetId, true)
          try {
            return await waitForHandoff(options)
          } finally {
            if (targetId) onHandoffChange?.(targetId, false)
          }
        },
        clearHandoff: (options: { page: Page }) => {
          resolveSandboxPage({ helper: 'clearHandoff', page: options?.page })
          return clearHandoff(options)
        },
        recording: {
          start: recordingApi.start,
          stop: recordingApi.stop,
        },
        stream: {
          start: async (options: Omit<StartStreamOptions, 'logger'>) => (await getStreamApi()).start(options),
          stop: async (options?: CaptureTargetOptions) => (await getStreamApi()).stop(options),
          status: async (options?: CaptureTargetOptions) => (await getStreamApi()).status(options),
        },
        createDemoVideo,
        resetPlaywright: async () => {
          const { context: newContext } = await self.resetInternal()
          vmContextObj.context = newContext
          vmContextObj.browser = self.browser
          vmContextObj.state = self.userState
          return { context: newContext }
        },
        require: this.sandboxedRequire,
        // Restricted alternative to native import() for allowlisted built-ins.
        importModule: (specifier: string) => {
          if (!ALLOWED_MODULES.has(specifier)) {
            throw Object.assign(
              new Error(
                `Module "${specifier}" is not allowed in the sandbox. ` +
                  `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
              ),
              { name: 'ModuleNotAllowedError' },
            )
          }
          if (specifier === 'fs' || specifier === 'node:fs') {
            return Promise.resolve(this.scopedFs)
          }
          return import(specifier)
        },
        ...usefulGlobals,
        ...this.sandboxTimerGlobals,
        // Expose process with safety overrides:
        // - cwd() returns the session's cwd instead of the relay server's cwd
        // - exit() is blocked to prevent killing the relay server
        // - chdir() is blocked to prevent affecting other sessions
        // - getBuiltinModule() is blocked because it bypasses ALLOWED_MODULES (issue #105)
        //   Uses getOwnPropertyDescriptor trap too, otherwise
        //   Object.getOwnPropertyDescriptor(process, 'getBuiltinModule').value() bypasses get trap
        process: new Proxy(process, {
          get(target, prop, receiver) {
            if (prop === 'cwd') return () => self.sessionCwd || target.cwd()
            if (prop === 'exit') return () => { throw new Error('process.exit() is not allowed in the sandbox') }
            if (prop === 'chdir') return () => { throw new Error('process.chdir() is not allowed in the sandbox, use a new session with a different cwd instead') }
            if (prop === 'getBuiltinModule') return sandboxedGetBuiltinModule
            return Reflect.get(target, prop, receiver)
          },
          // Prevent Object.getOwnPropertyDescriptor(process, 'getBuiltinModule').value()
          // from bypassing the Proxy get trap
          getOwnPropertyDescriptor(target, prop) {
            const desc = Object.getOwnPropertyDescriptor(target, prop)
            if (!desc) return desc
            if (prop === 'getBuiltinModule') {
              return { ...desc, value: sandboxedGetBuiltinModule }
            }
            return desc
          },
        }),
      }

      if (diagnostics) observeToolMethods(vmContextObj, toolHelpers)
      const vmContext = vm.createContext(vmContextObj)
      // No default page: reading `page` throws so agents pick or create their own tab.
      // The getter lives on the global's prototype, inside the context: vm swallows errors thrown by
      // sandbox getters (host-side always, own properties of globalThis too since Node 26), and the
      // global would just read as "page is not defined".
      vm.runInContext(
        `Object.setPrototypeOf(globalThis, Object.create(Object.getPrototypeOf(globalThis), { page: { get() { throw new Error(${JSON.stringify(PAGE_GLOBAL_REMOVED_ERROR)}) } } }))`,
        vmContext,
      )
      const sandboxEntryPath = path.join(this.sessionCwd || process.cwd(), SANDBOX_FILENAME)
      const autoReturnExpr = getAutoReturnExpression(code)
      const wrappedCode = autoReturnExpr !== null
        ? `(async () => { return await (${autoReturnExpr}) })()`
        : `(async () => { ${code} })()`
      const hasExplicitReturn = autoReturnExpr !== null || /\breturn\b/.test(code)
      // Native imports use normal Node permissions and resolve from the session cwd.
      const script = new vm.Script(wrappedCode, {
        filename: sandboxEntryPath,
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      })

      // Track execution timestamps relative to recording start (seconds).
      // Used to identify idle gaps that can be sped up in demo videos.
      // Captured before execution so we can record timing even if it throws.
      const recordingStartSnapshot = this.recordingStartedAt
      const execStartSec = recordingStartSnapshot !== null
        ? (Date.now() - recordingStartSnapshot) / 1000
        : -1

      scriptStartedAt = Date.now()
      this.navigatedPages = new Set()
      this.navigationStartHosts = new Map()
      this.actionStates = new Map()
      this.inputChecks = new Map()
      this.completedClicks = new Map()
      this.readValues = []
      this.answeredDialogs = new Map()
      this.filledFields = []
      this.enterSubmits = []
      this.mousePages = new Set()
      const result = await (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        let onCallerAbort: (() => void) | undefined
        try {
          const chromium = await getChromium({ patchright: this.patchright })
          if (signal?.aborted) {
            throw new ExecuteCancelledError()
          }
          // Runs in this executor's async context, so a forgotten await becomes a warning in this session.
          const runScript = () => runAsFaultOwner({
            owner: this,
            run: () => {
              scriptStarted = true
              try {
                return script.runInContext(vmContext, { timeout, displayErrors: true })
              } catch (error) {
                // The VM's synchronous deadline throws here. Script rejections arrive through its Promise.
                synchronousVmError = error
                throw error
              }
            },
          })
          return await Promise.race([
            chromium.runWithAbortSignal(abortController.signal, () =>
              scriptSignal.run(abortController.signal, () => scriptActions.run(this.onAgentAction, () => timing ? toolTiming.run(timing, runScript) : runScript())),
            ),
            new Promise((_, reject) => {
              // The race does not stop the script. Abort it so its running and later Playwright calls fail.
              const stop = (error: Error) => {
                abortController.abort(error)
                reject(error)
              }
              timer = setTimeout(() => {
                const error = new CodeExecutionTimeoutError(timeout)
                scriptWatchdogError = error
                stop(error)
              }, timeout)
              onCallerAbort = () => {
                stop(new ExecuteCancelledError())
              }
              signal?.addEventListener('abort', onCallerAbort, { once: true })
            }),
          ])
        } finally {
          clearTimeout(timer)
          if (onCallerAbort) {
            signal?.removeEventListener('abort', onCallerAbort)
          }
          // Record timestamp even on error — the execution still occupied real time
          // that should not be sped up in the demo video.
          // Compare against snapshot to avoid cross-session contamination if
          // recording was stopped and restarted inside the same execute() call.
          if (recordingStartSnapshot !== null && execStartSec >= 0 && this.recordingStartedAt === recordingStartSnapshot) {
            const execEndSec = (Date.now() - recordingStartSnapshot) / 1000
            this.executionTimestamps.push({ start: execStartSec, end: execEndSec })
          }
        }
      })()

      let returnText = ''
      // Only show return value if user explicitly used return
      if (hasExplicitReturn) {
        const resolvedResult = isPromise(result) ? await result : result
        // Auto-returned Playwright handles (Response, Page, Browser, Request,
        // Frame, etc.) are silently skipped — they're programmatic references,
        // not useful display data. Users can `console.log(response)` or
        // return specific fields (`return response.url()`) to see values.
        // See issue #82.
        if (resolvedResult !== undefined && !isPlaywrightChannelOwner(resolvedResult)) {
          const formatted = formatValue(resolvedResult)
          if (formatted.trim()) {
            returnText = `[return value] ${formatted}\n`
          }
        }
      }

      await this.reportBotChallenges({ pages: this.navigatedPages, deadline: challengeDeadline(), signal })
      this.reportHostChanges()
      const actionEffects = await this.describeActionEffects().catch(() => '')

      const responseText = boundExecuteOutput({
        before: this.flushOutputForScope(outputScope) + actionEffects + formatConsoleLogs({ logs: consoleLogs }),
        after: returnText,
      })
      const finalText = responseText.trim() || 'Code executed successfully (no output)'

      const images = [
        ...screenshotCollector.map((s) => ({ data: s.base64, mimeType: s.mimeType })),
        ...resizedImageCollector,
      ]
      const screenshots: ExecuteScreenshot[] = screenshotCollector.map((s) => ({
        path: s.path,
        base64: s.base64,
        mimeType: s.mimeType,
        snapshot: s.snapshot,
        labelCount: s.labelCount,
      }))

      return { text: finalText, images, screenshots, isError: false }
    } catch (error: any) {
      const executionOutcome = scriptStarted ? 'unknown' : 'not_sent'
      if (scriptStarted) abortController.abort(error)
      const errorStack = error?.stack || error?.message || String(error)
      const isCodeExecutionTimeout = error instanceof CodeExecutionTimeoutError
      const isVmExecutionTimeout = !isCodeExecutionTimeout && error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
      const isExecutionTimeout = isCodeExecutionTimeout || isVmExecutionTimeout
      const isTimeoutError =
        isExecutionTimeout ||
        error instanceof ExecuteCancelledError ||
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError'

      if (diagnostics) {
        const outcome = signal?.aborted || error instanceof ExecuteCancelledError
          ? 'cancelled'
          : isExecutionTimeout ? 'timeout' : diagnosticFailure(error)
        let terminalStage: ExecuteTerminalStage | undefined
        let action: BrowserAction | undefined
        if (outcome === 'timeout') {
          if (phase === 'connection') terminalStage = 'connection'
          else if (error === scriptWatchdogError || (isVmExecutionTimeout && error === synchronousVmError)) {
            terminalStage = 'script_watchdog'
          } else {
            action = timing?.actionTimeouts.get(error)
            terminalStage = action ? 'action' : 'unknown'
          }
        } else if (outcome === 'cancelled' && phase === 'queue') {
          terminalStage = 'queue'
        }
        diagnostics.failed(outcome, terminalStage, action)
      }
      this.logger.error('Error in execute:', errorStack)

      if (error instanceof ExecuteCancelledError && handoffPages.size > 0) {
        const chromium = await getChromium({ patchright: this.patchright })
        await chromium.runWithAbortSignal(AbortSignal.timeout(1000), () => {
          return Promise.all([...handoffPages].map((page) => clearHandoff({ page })))
        }).catch(() => {})
      }

      // A failed action often means a challenge appeared, also without a navigation, so check state pages too.
      if (this.navigatedPages && !(error instanceof ExecuteCancelledError)) {
        const statePages = Object.values(this.userState).filter((value) => this.pagesWithListeners.has(value))
        await this.reportBotChallenges({
          pages: new Set([...this.navigatedPages, ...statePages]),
          // The call already failed, often by timing out behind a captcha: allow one probe even with no time left.
          deadline: Math.max(challengeDeadline(), Date.now() + PROBE_TIMEOUT_MS),
          signal,
        })
      }

      const logsText = formatConsoleLogs({ logs: consoleLogs, title: 'Console output (before error)' })
      // A step that failed after an earlier one navigated: the agent looked for the old page's element.
      const moved = [...(this.actionStates ?? [])]
        .filter(([page, before]) => before && !page.isClosed() && page.url() !== before.url)
        .map(([page, before]) => `[The page's address changed during this call: ${shortUrl(before!.url, page.url())} → ${shortUrl(page.url(), before!.url)}. A later step may have looked for the old page.]`)
        .join('\n')
      const outputText = this.flushOutputForScope(outputScope)

      const coveringDialog = /intercepts pointer events/.test(error instanceof Error ? error.message : String(error))
        ? await this.describeOpenDialog()
        : undefined
      // "locator resolved to" means the element was found: what timed out came after the lookup.
      const resolvedThenTimedOut = /Timeout \d+ms exceeded/.test(String(error?.message)) && /locator resolved to/.test(String(error?.message))
      const failedRole =
        !resolvedThenTimedOut && /Timeout \d+ms exceeded/.test(String(error?.message)) && /waiting for .*getByRole\(/.test(String(error?.message))
      const liveRole = failedRole ? await this.describeLiveRole(String(error.message)).catch(() => '') : ''
      // A locator that is not a role and name matched nothing: what on the page carries its words.
      const missedLocator =
        !resolvedThenTimedOut && !failedRole && (/^locator\.\w+: Nothing matches /m.test(String(error?.message)) || (/Timeout \d+ms exceeded/.test(String(error?.message)) && /waiting for /.test(String(error?.message))))
      const withWords = missedLocator ? await this.describeElementsWithWords(String(error.message)).catch(() => '') : ''
      const attributeMiss =
        !resolvedThenTimedOut && /Timeout \d+ms exceeded/.test(String(error?.message)) && /waiting for .*locator\('[^\n]*\[[^\n]*=/.test(String(error?.message))
          ? await this.describeAttributeMiss(String(error.message)).catch(() => '')
          : ''
      const navigationMessages = /^page\.(?:waitForURL|waitForNavigation): Timeout/m.test(String(error?.message))
        ? await this.describeNavigationMessages().catch(() => '')
        : ''
      const resetHint = (() => {
        const message = error instanceof Error ? error.message : String(error)
        const sentBy = this.enterSubmits?.at(-1)
        if (sentBy !== undefined && /is covered by|intercepts pointer events|hides the rest of the page/.test(message)) {
          return `\n\n[HINT: Enter${sentBy ? ` at line ${sentBy}` : ''} sent the form earlier in this script. Inspect the overlay for any result of that submission.]`
        }
        if (/intercepts pointer events/.test(message)) {
          if (coveringDialog === undefined) {
            // The error names what covers the target: the root of the subtree that takes the click, as the page wrote
            // it. A layer laid over the page (a notice, a panel) is closed or removed; a part of the same row is clicked.
            const cover = /<(\w+)([^>]*)>(?:(?!<\/?\w).)*(?:<\/\w+>)? from <(\w+)([^>]*)>.*? subtree intercepts pointer events/.exec(message) ?? /<(\w+)([^>]*)>.*? intercepts pointer events/.exec(message)
            const tag = cover ? (cover[3] ?? cover[1]) : undefined
            const attributes = cover ? (cover[4] ?? cover[2] ?? '') : ''
            const id = /\bid="([^"]+)"/.exec(attributes)?.[1]
            const firstClass = /\bclass="([^"]+)"/.exec(attributes)?.[1]?.trim().split(/\s+/)[0]
            const selector = tag ? (id ? `#${id}` : `${tag}${firstClass && !firstClass.includes('…') ? `.${firstClass}` : ''}`) : undefined
            if (selector && selector !== tag) {
              return `\n\n[HINT: ${selector} covers the target. Check the result with a screenshot or snapshot first. If you still need to act and the overlay blocks the target, use its close control or remove it with await page.locator(${JSON.stringify(selector)}).evaluate((el) => el.remove()).]`
            }
            // No dialog: often a control that only shows on hover, such as a message's menu button.
            return '\n\n[HINT: Another element covers the target and no dialog is open. Inspect the covered area with a screenshot.]'
          }
          const dialog = coveringDialog ? `the dialog "${coveringDialog}"` : 'an open dialog'
          return `\n\n[HINT: The target is covered by ${dialog}. Read it with snapshot({ page, search: /dialog|modal/i }).]`
        }
        // Snapshot roles come from Chrome. Playwright computes its own, and the two differ for some elements,
        // such as an editable div without a role.
        // An index past the last match waits like a missing element. A list that keeps only the rows near
        // the viewport in the page is the usual cause.
        if (resolvedThenTimedOut) {
          return '\n\n[HINT: The locator found the element. The call log shows what timed out after the lookup.]'
        }
        if (/Timeout \d+ms exceeded/.test(message) && /waiting for .*\.nth\([1-9]\d*\)/.test(message)) {
          return '\n\n[HINT: The locator ends with an index. Fewer elements may match than the index needs: check count() first. A long list often keeps only the rows near the viewport in the page; load more with scrollRegion({ locator, by }).]'
        }
        // An early stop already lists the names the page has: add the ref of a snapshot line getByRole misses.
        if (/^locator\.\w+: No [a-z]+ named /m.test(message)) {
          const fromSnapshot = this.describeSnapshotRole(message)
          if (fromSnapshot) {
            return `\n\n[HINT:${fromSnapshot}]`
          }
        }
        // Only when the role is the last step: a row looked up inside a list found by role is another case.
        if (/Timeout \d+ms exceeded/.test(message) && /waiting for .*getByRole\((?:(?!\)\.(?:locator|getBy)).)*$/m.test(message)) {
          return `\n\n[HINT: No element matched this role and name.${liveRole || this.describeSnapshotRole(message)} If it came from a snapshot, act on its ref instead: elementForRef({ ref, page }). A line without a ref can be found by its name: page.getByLabel(name, { exact: true }). Chrome and Playwright can name the role differently.]`
        }
        if (/\b(?:Target|Page) crashed\b/i.test(message)) {
          return '\n\n[HINT: This tab crashed. Create a new tab with context.newPage(), replace the crashed reference in state, and navigate to the intended URL. Do not reset the session or repeat the last script: first check whether its actions completed.]'
        }
        if (/Target page, context or browser has been closed/i.test(message) && this.browser?.isConnected()) {
          return '\n\n[HINT: This page reference is closed, but the browser is connected. Select an open page from context.pages() or create one with context.newPage(), then replace the closed reference in state. Do not reset the whole session.]'
        }
        if (/^page\.(?:waitForURL|waitForNavigation): Timeout/m.test(message)) {
          // The address the page did reach answers the agent's next question.
          const urls = [...new Set([...(this.actionStates?.keys() ?? []), ...(this.navigatedPages ?? [])].filter((page) => !page.isClosed()).map((page) => page.url()))].slice(0, 3)
          if (urls.length) {
            return `\n\n[HINT: The page is at ${urls.map((url) => shortenUrlForOutput(url)).join(', ')} now.${navigationMessages} Use a read-only check to verify the result.]`
          }
        }
        if (/strict mode violation: .* resolved to \d+ elements/i.test(message)) {
          // A hidden copy (a native select behind a custom one, a closed menu) often makes the second match.
          // Playwright counts the options of a native select as visible while the select is closed.
          const nativeOption = /\n\s*\d+\) <option\b/.test(message)
            ? " One match is an <option> of a native <select>, which counts as visible even while it is closed: pick it with selectOption() on its select, and reach the custom list's option with page.locator('[role=option]', { hasText: ... }), which leaves native options out."
            : ''
          return `\n\n[HINT: Several elements match.${nativeOption} When only one of them is visible, add .filter({ visible: true }); otherwise narrow it to its container (a row, a dialog, a form) or take the ref from a snapshot. Add exact: true when one name only contains the other.]`
        }
        // A combobox that is a text field with a list of suggestions: selectOption has nothing to pick from.
        if (/Element is not a <select> element/.test(message)) {
          return "\n\n[HINT: This combobox is a text field that shows suggestions, not a <select>. Type into it with pressSequentially('…'), then click the suggestion: page.getByRole('option', { name: '…' }).click(). Enter often submits the form instead of picking.]"
        }
        if (/net::ERR_BLOCKED_BY_CLIENT/i.test(message)) {
          // Chrome's "Always use secure connections" warning page, or an extension that blocks the address.
          return `\n\n[HINT: The browser itself blocked this address, so retrying will not help${/https?:\/\/|at http:/.test(message) && /\bat http:\/\//.test(message) ? ': for a plain http:// address it is usually Chrome\'s "Always use secure connections" warning page. Try the https:// address, or ask the user to open the site once and accept the warning' : ': an extension or a policy of this browser blocks it. Tell the user'}. This tab now shows Chrome's error page and may refuse the next goto: open a new tab with context.newPage() for the next address.]`
        }
        if (/interrupted by another navigation to "chrome-error:/i.test(message)) {
          return '\n\n[HINT: This tab is on Chrome\'s error page from an earlier failed navigation. Open a new tab with context.newPage() and go there instead.]'
        }
        if (/net::ERR_/i.test(message)) {
          return '\n\n[HINT: Navigation failed. Check page.url() and the network error before retrying. Do not reset the session or replay a script that may have submitted a form or changed data.]'
        }
        if (attributeMiss) {
          return `\n\n[HINT: Nothing matched this locator.${attributeMiss} Read the values from one element with getAttribute(), or act on a ref from a snapshot.]`
        }
        if (/^locator\.\w+: Nothing matches /m.test(message) && withWords) {
          return `\n\n[HINT:${withWords}]`
        }
        if (/Timeout \d+ms exceeded/.test(message) && /waiting for /.test(message) && withWords) {
          return `\n\n[HINT: Nothing matched this locator.${withWords} Or take a snapshot to see what is there now.]`
        }
        if (/Timeout \d+ms exceeded/.test(message) && /waiting for /.test(message)) {
          return '\n\n[HINT: Nothing matched this locator. Take a snapshot to see what is there now. If the target is a row of a list that scrolls inside the page, bring it back with scrollRegion({ locator, by }).]'
        }
        if (isTimeoutError) return ''
        if (NAVIGATION_RACE_ERROR.test(message)) {
          return '\n\n[HINT: The page navigated while this ran. Wait for it to load before inspecting the result.]'
        }
        // A child frame read by index right after goto: the page had not attached it yet.
        if (/Cannot read properties of (undefined|null)/.test(message) && /\b(frames|childFrames)\(\)\s*\[|\.frame\(/.test(code)) {
          return "\n\n[HINT: page.frames() lists only the frames attached so far: right after goto a child frame may not be there yet. Use page.frameLocator('iframe') (nested: .frameLocator('iframe') again), which waits for the frame, or wait for the iframe element first.]"
        }
        // A script's own error (a TypeError, a denied file path) is not a connection problem: no reset advice.
        if (!/Protocol error|Target closed|has been closed|WebSocket|Connection closed|Session closed|not connected|ECONNREFUSED|ECONNRESET|socket hang up|Internal error/i.test(message)) {
          return ''
        }
        return '\n\n[HINT: If this is an internal Playwright error, page/browser closed, or connection issue, call reset to reconnect.]'
      })()

      // timeout stacks are internal noise (Promise.race / setTimeout); only show the message
      // Playwright dims its call log with ANSI codes: noise when the reader is not a terminal.
      // Frames of this package carry local paths and nothing the agent can act on: keep those of its own code.
      const errorText = shortenCallLog(
        trimStackForAgent(String(isTimeoutError ? error?.message ?? errorStack : errorStack).replace(/\u001b\[[0-9;]*m/g, '')),
      )
      return {
        text: boundExecuteOutput({
          before: outputText + logsText,
          after: `${moved ? `\n${moved}` : ''}\nError executing code: ${errorText}${resetHint}${describeActionCap(String(error?.message), timeout)}${this.readValuesNote()}${this.lostResultsNote(consoleLogs.length)}`,
        }),
        images: [],
        screenshots: [],
        isError: true,
        executionOutcome,
      }
    } finally {
      this.navigatedPages = null
      this.navigationStartHosts = null
      this.actionStates = null
      this.inputChecks = null
      this.completedClicks = null
      this.readValues = null
      this.answeredDialogs = null
      this.filledFields = null
      this.enterSubmits = null
      this.mousePages = null
    }
  }

  /** Name of a dialog that is open on one of the session's pages: '' when it has none, undefined when no dialog is open. */
  private async describeOpenDialog(): Promise<string | undefined> {
    const pages = Object.values(this.userState).filter((value): value is Page => this.pagesWithListeners.has(value))
    for (const page of pages) {
      const name = await Promise.race([
        evaluateIsolated({
          target: page,
          fn: () => {
            const doc = (globalThis as any).document
            // Apps keep closed dialogs in the page: only one a person can see counts.
            const dialog = [...doc.querySelectorAll('[role=dialog][aria-modal=true],[role=alertdialog],dialog[open]')].find((element: any) => {
              const shown = element.checkVisibility
                ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
                : element.getClientRects().length > 0
              const box = element.getBoundingClientRect()
              return shown && box.width > 0 && box.height > 0 && !element.closest('[aria-hidden="true"]')
            }) as any
            if (!dialog) {
              return undefined
            }
            const labelledBy = dialog.getAttribute('aria-labelledby')
            const label = dialog.getAttribute('aria-label') || (labelledBy && doc.getElementById(labelledBy.split(' ')[0])?.textContent) || ''
            return String(label).trim().slice(0, 80)
          },
        }),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500)),
      ]).catch(() => undefined)
      if (name !== undefined) {
        return name
      }
    }
    return undefined
  }

  /** A navigation that ends on another host was usually sent to a sign-in or start page. */
  private reportHostChanges() {
    for (const [page, start] of this.navigationStartHosts ?? []) {
      let final = ''
      try {
        final = new URL(page.url()).host
      } catch {}
      if (final && start && final !== start && !page.isClosed()) {
        // chromewebdata is the host of Chrome's own error page, not a site.
        this.enqueueWarning(final === 'chromewebdata' ? `Navigation to ${start} ended on Chrome's error page.` : `Navigation to ${start} ended on ${final}.`)
      }
    }
  }

  private async reportBotChallenges({
    pages,
    deadline,
    signal,
  }: {
    pages: Set<Page> | null
    deadline: number
    signal?: AbortSignal
  }) {
    if (!pages || pages.size === 0) {
      return
    }
    const probeStartedAt = Date.now()
    const outcomes = await Promise.all(
      [...pages].map((page) => {
        return detectChallenge({ page, deadline, signal }).catch(() => undefined)
      }),
    )
    const probeMs = Date.now() - probeStartedAt
    if (probeMs >= 100) {
      this.logger.log(`[Executor] Bot challenge check took ${probeMs}ms for ${pages.size} page(s)`)
    }
    for (const outcome of outcomes) {
      if (!outcome) {
        continue
      }
      this.logger.log(`[Executor] Bot challenge ${outcome.status}: ${outcome.kind} (${outcome.signal}) after ${outcome.waitedMs}ms`)
      const warning = challengeWarning(outcome)
      if (warning) {
        this.enqueueWarning(warning)
      }
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise
    }

    this.disposing = true
    this.disposePromise = this.runExclusive({
      allowDuringDispose: true,
      operation: async () => {
        if (this.isHeadlessMode()) {
          await this.closeHeadlessContext()
        } else {
          await this.browser?.close().catch((error) => {
            this.logger.error('Error disconnecting deleted session:', error)
          })
          this.clearConnectionState()
        }
        this.clearExecutionState()
      },
    })
    return this.disposePromise
  }

  /** Get keys of user-defined state */
  getStateKeys(): string[] {
    return Object.keys(this.userState)
  }

  getSessionMetadata(): SessionMetadata {
    return this.sessionMetadata
  }

  getSessionInfo({ id }: { id: string }): SessionInfo {
    return {
      id,
      idleMs: this.idleMs(),
      stateKeys: this.getStateKeys(),
      extensionId: this.sessionMetadata.extensionId,
      browser: this.sessionMetadata.browser,
      profile: this.sessionMetadata.profile,
      cwd: this.sessionCwd,
      tabGroup: this.cdpConfig.tabGroup || null,
      tabGroupColor: this.cdpConfig.tabGroupColor || null,
      patchright: this.patchright,
    }
  }

  getConnectedPages(): Page[] | undefined {
    return this.browser?.contexts()[0]?.pages()
  }

  getTabGroup(): string | null {
    return this.cdpConfig.tabGroup || null
  }

  getTabGroupColor(): TabGroupColor | null {
    return this.cdpConfig.tabGroupColor || null
  }

  /** Change the tab group future connections/tabs of this session use.
   *  Existing relay clients are updated separately via updateClientsTabGroup.
   *  Absent fields keep their current value. */
  setTabGroupConfig({ tabGroup, tabGroupColor }: { tabGroup?: string; tabGroupColor?: TabGroupColor }): void {
    this.cdpConfig = {
      ...this.cdpConfig,
      tabGroup: tabGroup ?? this.cdpConfig.tabGroup,
      tabGroupColor: tabGroupColor ?? this.cdpConfig.tabGroupColor,
    }
  }
}

/**
 * Session manager for multiple executors, keyed by session ID.
 */
export class ExecutorManager {
  private executors = new Map<string, PlaywrightExecutor>()
  private cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig)
  private logger: ExecutorLogger

  constructor(options: { cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig); logger?: ExecutorLogger }) {
    this.cdpConfig = options.cdpConfig
    this.logger = options.logger || { log: console.log, error: console.error }
  }

  getExecutor(options: {
    sessionId: string
    cwd?: string
    sessionMetadata?: SessionMetadata
    /** Override cdpConfig for this session (e.g. direct CDP connection) */
    cdpConfig?: CdpConfig
    /** Tab group title new tabs of this session join (extension mode only) */
    tabGroup?: string
    /** Explicit tab group color (extension mode only) */
    tabGroupColor?: TabGroupColor
    /** Connect with Patchright instead of Playwright */
    patchright?: boolean
  }): PlaywrightExecutor {
    const { sessionId, cwd, sessionMetadata } = options
    let executor = this.executors.get(sessionId)
    if (!executor) {
      const cdpConfig = (() => {
        // Per-session override takes priority (used for direct CDP sessions)
        if (options.cdpConfig) {
          return options.cdpConfig
        }
        const baseConfig: CdpConfig = {
          ...(typeof this.cdpConfig === 'function' ? this.cdpConfig(sessionId) : this.cdpConfig),
          sessionId,
          tabGroup: options.tabGroup || undefined,
          tabGroupColor: options.tabGroupColor || undefined,
        }
        if (sessionMetadata?.extensionId) {
          return { ...baseConfig, extensionId: sessionMetadata.extensionId }
        }
        return baseConfig
      })()
      executor = new PlaywrightExecutor({
        cdpConfig,
        sessionMetadata,
        logger: this.logger,
        cwd,
        patchright: options.patchright,
      })
      this.executors.set(sessionId, executor)
    }
    return executor
  }

  async deleteExecutor(sessionId: string): Promise<boolean> {
    const executor = this.executors.get(sessionId)
    if (!executor) {
      return false
    }
    this.executors.delete(sessionId)
    await executor.dispose()
    return true
  }

  /** Delete headless sessions idle longer than idleTimeoutMs. The shared headless
   *  Chrome closes with the last headless session. Returns the deleted session IDs. */
  async deleteIdleHeadlessSessions({ idleTimeoutMs }: { idleTimeoutMs: number }): Promise<string[]> {
    const deleted: string[] = []
    for (const [sessionId, executor] of [...this.executors]) {
      // Re-check per session: deleting earlier ones awaits, and new executes may start meanwhile
      if (!executor.isHeadlessMode() || executor.idleMs() <= idleTimeoutMs) {
        continue
      }
      if (await this.deleteExecutor(sessionId)) {
        deleted.push(sessionId)
      }
    }
    return deleted
  }

  async disposeAll(): Promise<void> {
    const executors = [...this.executors.values()]
    this.executors.clear()
    await Promise.all(
      executors.map((executor) => {
        return executor.dispose()
      }),
    )
  }

  getSession(sessionId: string): PlaywrightExecutor | null {
    return this.executors.get(sessionId) || null
  }

  listSessions(): SessionInfo[] {
    return [...this.executors.entries()].map(([id, executor]) => {
      return executor.getSessionInfo({ id })
    })
  }
}
