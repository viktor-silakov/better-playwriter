import {
  diagnosticFailure, observeToolMethods, toolHelpers, toolTiming,
  type ExecuteTerminalStage, type BrowserAction,
} from './local-diagnostics.js'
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
import { createRequire, isBuiltin } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { setImmediate as nextTurn } from 'node:timers/promises'
import * as acorn from 'acorn'
import { createSmartDiff } from './diff-utils.js'
import { sleep } from './utils.js'
import type { TabGroupColor } from './protocol.js'
import { getExtensionOutdatedWarning } from './relay-client.js'
import { waitForPageLoad, WaitForPageLoadOptions, WaitForPageLoadResult } from './wait-for-page-load.js'
import { getLatestRequests, getNetworkActivity, observeRequests, type RecentRequestsOptions } from './network-requests.js'
import { ICDPSession, getCDPSessionForPage } from './cdp-session.js'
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
  type SnapshotMode,
  type SnapshotReference,
  NAVIGATION_RACE_ERROR,
} from './aria-snapshot.js'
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
import {
  CodeExecutionTimeoutError,
  ExecuteCancelledError,
  type SnapshotFormat,
  type ExecuteScreenshot,
  type ExecutionDiagnostics,
  type ExecuteResult,
  type OutputEvent,
  type OutputScope,
  type PageSnapshotReferences,
  type ExecutorLogger,
  type CdpConfig,
  type SessionMetadata,
  type SessionInfo,
  type ExecutorOptions,
} from './executor/types.js'
import {
  limitSnapshotOutput,
  condenseSnapshotLines,
  splitAlternatives,
  searchSnapshot,
  LOCATABLE_REGION_ROLES,
} from './executor/snapshot-format.js'
import {
  ID_LIKE_SEGMENT,
  UNCAUGHT_PREFIX,
  describeRemoteObject,
  describeThrownObject,
  restoreCutMessage,
  isPromise,
  isPlaywrightChannelOwner,
  shortenCallLog,
  formatValue,
  DEFAULT_ACTION_TIMEOUT_MS,
  ACTION_TIMEOUT_CAP_MS,
  actionTimeoutFor,
  NAVIGATION_TIMEOUT_CAP_MS,
  navigationTimeoutFor,
  describeActionCap,
  formatConsoleLogs,
  shortenUrlForOutput,
  MAX_EXECUTE_OUTPUT_LENGTH,
  boundExecuteOutput,
} from './executor/formatting.js'
import {
  isWindowsAbsolutePath,
  tryTranslateWindowsPathToWSL,
  resolveSessionCwd,
  usefulGlobals,
  getAutoReturnExpression,
  shouldAutoReturn,
  PAGE_GLOBAL_REMOVED_ERROR,
  missingPageError,
  resolveSandboxPage,
  wrapCode,
  MAX_LOGS_PER_PAGE,
  ALLOWED_MODULES,
  createSafeV8Module,
  rewriteDynamicImports,
} from './executor/sandbox.js'
import {
  countTrustedInput,
  inputComesThrough,
  readTrustedInput,
  pageShowsBusy,
  isSameContentSize,
  describeClickables,
  describeLoadMore,
  describeDraggables,
  watchSubmits,
  describeChildFrames,
  describeHiddenRegions,
  readInlineStyles,
  describeStyleChanges,
  type PageActionState,
  describeBarChanges,
  capturePageActionState,
  shortUrl,
  describeStateChange,
  describeScrollingLists,
  probeSnapshotPage,
  captureFrameActionSignature,
  installSnapshotMutationWatch,
  readSnapshotMutationWatch,
} from './executor/dom-probes.js'
import { createListHelpers } from './executor/list-helpers.js'
import {
  closeSharedHeadlessBrowser,
  connectToBrowser,
  releaseHeadlessContext,
} from './executor/browser-connection.js'
import { BaseExecutorManager } from './executor/manager.js'

export {
  CodeExecutionTimeoutError,
  ExecuteCancelledError,
  limitSnapshotOutput,
  condenseSnapshotLines,
  splitAlternatives,
  searchSnapshot,
  describeThrownObject,
  restoreCutMessage,
  isPlaywrightChannelOwner,
  shortenCallLog,
  formatValue,
  DEFAULT_ACTION_TIMEOUT_MS,
  ACTION_TIMEOUT_CAP_MS,
  actionTimeoutFor,
  NAVIGATION_TIMEOUT_CAP_MS,
  navigationTimeoutFor,
  describeActionCap,
  formatConsoleLogs,
  shortenUrlForOutput,
  MAX_EXECUTE_OUTPUT_LENGTH,
  boundExecuteOutput,
  isWindowsAbsolutePath,
  tryTranslateWindowsPathToWSL,
  resolveSessionCwd,
  getAutoReturnExpression,
  shouldAutoReturn,
  PAGE_GLOBAL_REMOVED_ERROR,
  missingPageError,
  resolveSandboxPage,
  wrapCode,
  isSameContentSize,
  describeClickables,
  describeLoadMore,
  describeDraggables,
  describeChildFrames,
  describeHiddenRegions,
  describeStateChange,
  describeScrollingLists,
}
export type {
  SnapshotFormat,
  ExecuteScreenshot,
  ExecuteResult,
  ExecutorLogger,
  CdpConfig,
  SessionMetadata,
  SessionInfo,
  ExecutorOptions,
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const require = createRequire(import.meta.url)

function isRegExp(value: any): value is RegExp {
  return (
    typeof value === 'object' && value !== null && typeof value.test === 'function' && typeof value.exec === 'function'
  )
}

/** How long a page error that may be a thrown plain object waits for Chrome's preview of that object. */
const THROWN_OBJECT_PREVIEW_WAIT_MS = 50
const CLICK_METHODS = new Set(['click', 'dblclick', 'tap'])

/** Actions that send the page trusted pointer or key events. */
// Not fill(): on a range, date or color field Playwright sets the value from a script, with no trusted event.
const INPUT_CHECK_METHODS = new Set(['click', 'dblclick', 'tap', 'press', 'pressSequentially', 'type', 'check', 'uncheck', 'setChecked'])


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


const MAX_PAGE_ERRORS_PER_CALL = 3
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

function createModuleNotAllowedError(specifier: string): Error {
  return Object.assign(
    new Error(
      `Module "${specifier}" is not allowed in the sandbox. ` +
        `Only safe Node.js built-ins are permitted: ${[...ALLOWED_MODULES].filter((m) => !m.startsWith('node:')).join(', ')}`,
    ),
    { name: 'ModuleNotAllowedError' },
  )
}

function collectPatternNames(node: any, names: string[]): void {
  if (!node || typeof node !== 'object') return
  switch (node.type) {
    case 'Identifier':
      names.push(node.name)
      return
    case 'ObjectPattern':
      for (const prop of node.properties ?? []) {
        collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, names)
      }
      return
    case 'ArrayPattern':
      for (const elem of node.elements ?? []) {
        collectPatternNames(elem, names)
      }
      return
    case 'AssignmentPattern':
      collectPatternNames(node.left, names)
      return
    case 'RestElement':
      collectPatternNames(node.argument, names)
      return
  }
}

function collectSandboxModuleEdits(
  node: unknown,
  edits: Array<{ start: number; end: number; text: string }>,
  visited: Set<object>,
  fileUrl: string,
): void {
  if (!node || typeof node !== 'object' || visited.has(node)) return
  visited.add(node)
  if (Array.isArray(node)) {
    for (const item of node) {
      collectSandboxModuleEdits(item, edits, visited, fileUrl)
    }
    return
  }
  const rec = node as Record<string, any>
  if (typeof rec.type !== 'string') return
  if (rec.type === 'ImportExpression' && typeof rec.start === 'number') {
    edits.push({ start: rec.start, end: rec.start + 6, text: '__pwImport' })
  } else if (rec.type === 'MetaProperty' && rec.meta?.name === 'import' && rec.property?.name === 'meta') {
    edits.push({ start: rec.start, end: rec.end, text: `({ url: ${JSON.stringify(fileUrl)} })` })
    return
  }
  for (const key of Object.keys(rec)) {
    const child = rec[key]
    if (
      Array.isArray(child) ||
      (child && typeof child === 'object' && typeof (child as { type?: unknown }).type === 'string')
    ) {
      collectSandboxModuleEdits(child, edits, visited, fileUrl)
    }
  }
}

function getExportIdentifierName(node: any): string {
  return node?.type === 'Literal' ? String(node.value) : String(node?.name ?? '')
}

/**
 * Transform a local JS/ESM file so it executes inside the VM sandbox rather than
 * Node's host ESM loader. Static `import` / `export` statements and dynamic
 * `import()` expressions are routed through `__pwImport` (which enforces
 * `ALLOWED_MODULES` and `ScopedFS`).
 */
function transformLocalModuleForSandbox(source: string, filePath: string): { code: string; isEsm: boolean } {
  const fileUrl = pathToFileURL(filePath).href
  let ast: acorn.Program
  let parsedAsModule = true
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  } catch {
    parsedAsModule = false
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true })
  }

  const edits: Array<{ start: number; end: number; text: string }> = []
  const visited = new Set<object>()
  let isEsm = false
  let importCounter = 0

  for (const stmt of ast.body as any[]) {
    if (!parsedAsModule) {
      collectSandboxModuleEdits(stmt, edits, visited, fileUrl)
      continue
    }
    if (stmt.type === 'ImportDeclaration') {
      isEsm = true
      const tmp = `__pwImp_${importCounter++}`
      const lines = [`const ${tmp} = await __pwImport(${JSON.stringify(String(stmt.source.value))});`]
      for (const spec of stmt.specifiers ?? []) {
        if (spec.type === 'ImportDefaultSpecifier') {
          lines.push(`const ${spec.local.name} = ('default' in ${tmp} ? ${tmp}.default : ${tmp});`)
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          lines.push(`const ${spec.local.name} = ${tmp};`)
        } else if (spec.type === 'ImportSpecifier') {
          const imported = getExportIdentifierName(spec.imported)
          lines.push(`const ${spec.local.name} = ${tmp}[${JSON.stringify(imported)}];`)
        }
      }
      edits.push({ start: stmt.start, end: stmt.end, text: lines.join(' ') })
      continue
    }
    if (stmt.type === 'ExportAllDeclaration') {
      isEsm = true
      const tmp = `__pwImp_${importCounter++}`
      const lines = [`const ${tmp} = await __pwImport(${JSON.stringify(String(stmt.source.value))});`]
      if (stmt.exported) {
        const exported = getExportIdentifierName(stmt.exported)
        lines.push(`__pwExports[${JSON.stringify(exported)}] = ${tmp};`)
      } else {
        lines.push(`for (const __pwK of Object.keys(${tmp})) { if (__pwK !== 'default') __pwExports[__pwK] = ${tmp}[__pwK]; }`)
      }
      edits.push({ start: stmt.start, end: stmt.end, text: lines.join(' ') })
      continue
    }
    if (stmt.type === 'ExportNamedDeclaration') {
      isEsm = true
      if (stmt.source) {
        const tmp = `__pwImp_${importCounter++}`
        const lines = [`const ${tmp} = await __pwImport(${JSON.stringify(String(stmt.source.value))});`]
        for (const spec of stmt.specifiers ?? []) {
          const local = getExportIdentifierName(spec.local)
          const exported = getExportIdentifierName(spec.exported)
          lines.push(`__pwExports[${JSON.stringify(exported)}] = ${tmp}[${JSON.stringify(local)}];`)
        }
        edits.push({ start: stmt.start, end: stmt.end, text: lines.join(' ') })
      } else if (stmt.declaration) {
        edits.push({ start: stmt.start, end: stmt.declaration.start, text: '' })
        const names: string[] = []
        if (stmt.declaration.type === 'VariableDeclaration') {
          for (const decl of stmt.declaration.declarations ?? []) {
            collectPatternNames(decl.id, names)
          }
        } else if (stmt.declaration.id?.name) {
          names.push(stmt.declaration.id.name)
        }
        if (names.length > 0) {
          const bindings = names
            .map((name) => `Object.defineProperty(__pwExports, ${JSON.stringify(name)}, { enumerable: true, configurable: true, get: () => ${name} });`)
            .join(' ')
          edits.push({ start: stmt.end, end: stmt.end, text: `; ${bindings}` })
        }
        collectSandboxModuleEdits(stmt.declaration, edits, visited, fileUrl)
      } else {
        const bindings = (stmt.specifiers ?? [])
          .map((spec: any) => {
            const local = getExportIdentifierName(spec.local)
            const exported = getExportIdentifierName(spec.exported)
            return `Object.defineProperty(__pwExports, ${JSON.stringify(exported)}, { enumerable: true, configurable: true, get: () => ${local} });`
          })
          .join(' ')
        edits.push({ start: stmt.start, end: stmt.end, text: bindings })
      }
      continue
    }
    if (stmt.type === 'ExportDefaultDeclaration') {
      isEsm = true
      const decl = stmt.declaration
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) {
        edits.push({ start: stmt.start, end: decl.start, text: '' })
        edits.push({ start: stmt.end, end: stmt.end, text: `; __pwExports.default = ${decl.id.name};` })
      } else {
        edits.push({ start: stmt.start, end: decl.start, text: '__pwExports.default = (' })
        edits.push({ start: decl.end, end: decl.end, text: ');' })
      }
      collectSandboxModuleEdits(decl, edits, visited, fileUrl)
      continue
    }
    collectSandboxModuleEdits(stmt, edits, visited, fileUrl)
  }

  if (edits.length === 0) {
    return { code: source, isEsm }
  }
  edits.sort((a, b) => b.start - a.start || b.end - a.end)
  let out = source
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return { code: out, isEsm }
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
  /** Mutation watch state from the last full snapshot, for zero-cost no-change diff fast-path. */
  private lastSnapshotWatch: WeakMap<
    Page,
    {
      version: number
      stateFingerprint: string
      requestedKey: string
      snapshotKey: string
      url: string
      documentGeneration: number
      frameNotes: string
      hasFramesOrClosedShadow: boolean
    }
  > = new WeakMap()
  /** When the main frame last requested a new document: an in-app address change requests none. */
  private lastDocumentAt: WeakMap<Page, number> = new WeakMap()
  /** When agent code last acted on or evaluated in a page, and last changed it. */
  private touchedAt: WeakMap<Page, number> = new WeakMap()
  private lastActionAt: WeakMap<Page, number> = new WeakMap()
  /** The state of each page before this execute's first action on it, to say what the actions changed. */
  private actionStates: Map<Page, PageActionState | undefined> | null = null
  /** Pre-action signatures of non-main frames (e.g. cross-origin OOPIFs) acted on in this execute. */
  private actionFrameSignatures: Map<Page, Map<Frame, string | undefined>> | null = null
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
    const isAction = ACTION_METHODS.has(method)
    const needsInputCheck = INPUT_CHECK_METHODS.has(method) && Boolean(this.inputChecks) && (!frame || frame === page.mainFrame())
    if (!isAction && !needsInputCheck) {
      return
    }
    if (isAction) {
      this.lastActionAt.set(page, Date.now())
    }
    const wantTrustedBase = needsInputCheck && this.inputChecks && !this.inputChecks.has(page)
    const wantActionState = isAction && this.actionStates && !this.actionStates.has(page)
    const childFrame =
      isAction &&
      frame &&
      frame !== page.mainFrame() &&
      typeof (frame as Frame).isDetached === 'function' &&
      this.actionFrameSignatures
        ? (frame as Frame)
        : undefined
    let frameMap = childFrame ? this.actionFrameSignatures!.get(page) : undefined
    if (childFrame && !frameMap) {
      frameMap = new Map()
      this.actionFrameSignatures!.set(page, frameMap)
    }
    const wantFrameSig = Boolean(childFrame && frameMap && !frameMap.has(childFrame))
    if (wantTrustedBase) this.inputChecks!.set(page, undefined)
    if (wantActionState) this.actionStates!.set(page, undefined)
    if (wantFrameSig) frameMap!.set(childFrame!, undefined)
    const [baseCount, beforeState, beforeFrameSig] = await Promise.all([
      wantTrustedBase ? (evaluateIsolated({ target: page, fn: countTrustedInput }).catch(() => -1) as Promise<number>) : Promise.resolve(-1),
      wantActionState ? capturePageActionState(page).catch(() => undefined) : Promise.resolve(undefined),
      wantFrameSig ? captureFrameActionSignature(childFrame!).catch(() => undefined) : Promise.resolve(undefined),
    ])
    if (wantTrustedBase && baseCount >= 0) this.inputChecks!.set(page, { base: baseCount, at: Date.now() })
    if (wantActionState) this.actionStates!.set(page, beforeState)
    if (wantFrameSig) frameMap!.set(childFrame!, beforeFrameSig)
    let markInputDone: (() => Promise<void>) | undefined
    if (needsInputCheck) {
      // Only a call that returned without error sent its input.
      const check = this.inputChecks?.get(page)
      if (check) markInputDone = async () => { check.done = true }
    }
    if (!isAction) {
      return markInputDone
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
    const signal = scriptSignal.getStore()
    if (signal?.aborted || this.disposing || page.isClosed()) {
      return undefined
    }
    const started = Date.now()
    let lastChange = started
    let last = ''
    let done = false
    const wakeController = new AbortController()
    const onSignalAbort = () => wakeController.abort()
    signal?.addEventListener('abort', onSignalAbort, { once: true })
    const sleepCancelable = (delayMs: number) =>
      new Promise<void>((resolve) => {
        if (done || wakeController.signal.aborted || signal?.aborted || this.disposing || page.isClosed()) {
          resolve()
          return
        }
        const onWake = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          wakeController.signal.removeEventListener('abort', onWake)
          resolve()
        }, delayMs)
        wakeController.signal.addEventListener('abort', onWake, { once: true })
      })
    const sampling = (async () => {
      try {
        while (!done && !signal?.aborted && !this.disposing && !page.isClosed() && Date.now() - started < ms) {
          const size = await evaluateIsolated({
            target: page,
            fn: () => {
              const doc = (globalThis as any).document
              return `${doc.getElementsByTagName('*').length}:${doc.body?.textContent?.length ?? 0}`
            },
          }).catch(() => last)
          if (done || signal?.aborted || this.disposing || page.isClosed()) {
            break
          }
          if (size !== last) {
            last = size
            lastChange = Date.now()
          }
          await sleepCancelable(250)
        }
      } finally {
        signal?.removeEventListener('abort', onSignalAbort)
      }
    })()
    return async () => {
      done = true
      wakeController.abort()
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

  private async runBoundedProbe<T>(
    signal: AbortSignal | undefined,
    fn: (probeSignal: AbortSignal) => Promise<T>,
    fallback: T,
    timeoutMs = 2000,
  ): Promise<T> {
    if (signal?.aborted) {
      return fallback
    }
    const probeSignal = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs)
    const chromium = await getChromium({ patchright: this.patchright })
    if (probeSignal.aborted) {
      return fallback
    }
    let onAbort: (() => void) | undefined
    const probePromise = chromium.runWithAbortSignal(probeSignal, () => fn(probeSignal))
    probePromise.catch(() => {})
    try {
      return await Promise.race([
        probePromise,
        new Promise<T>((resolve) => {
          if (probeSignal.aborted) {
            resolve(fallback)
            return
          }
          onAbort = () => resolve(fallback)
          probeSignal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    } catch {
      return fallback
    } finally {
      if (onAbort) {
        probeSignal.removeEventListener('abort', onAbort)
      }
    }
  }

  private sleepWithProbeSignal(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** One line per page that this execute acted on, with what changed: address, new status, dialogs, focus. */
  private async describeActionEffects(signal?: AbortSignal): Promise<string> {
    const states = this.actionStates ?? new Map<Page, PageActionState | undefined>()
    if ((states.size === 0 && !this.mousePages?.size) || signal?.aborted) {
      return ''
    }
    return this.runBoundedProbe(
      signal,
      async (probeSignal) => {
        const checkChildFramesChanged = async (page: Page): Promise<boolean> => {
          if (probeSignal.aborted) return false
          const frameMap = this.actionFrameSignatures?.get(page)
          if (!frameMap || frameMap.size === 0) return false
          const checks = await Promise.all(
            [...frameMap.entries()].map(async ([targetFrame, beforeSig]) => {
              if (probeSignal.aborted || !beforeSig || targetFrame.isDetached()) return false
              const afterSig = await captureFrameActionSignature(targetFrame).catch(() => undefined)
              return Boolean(afterSig && afterSig !== beforeSig)
            }),
          )
          return checks.some(Boolean)
        }
        // Run lost-input, held-mouse, undone-fill checks in parallel with per-page action state checks.
        const [lostInputLines, heldMouseLines, undoneFillLines, pageLines] = await Promise.all([
          this.describeLostInput(probeSignal),
          this.describeHeldMouse(probeSignal),
          this.describeUndoneFills(probeSignal),
          Promise.all(
            [...states.entries()].map(async ([page, before]): Promise<string | undefined> => {
              if (probeSignal.aborted || !before || page.isClosed()) {
                return undefined
              }
              // An action's effect, such as a status or a dialog, comes a moment after it returns.
              const lastActionAt = this.lastActionAt.get(page) ?? 0
              let since = Date.now() - lastActionAt
              if (since < ACTION_EFFECT_EARLY_MS) {
                await this.sleepWithProbeSignal(ACTION_EFFECT_EARLY_MS - since, probeSignal)
                if (probeSignal.aborted) return undefined
              }
              let [after, frameSignatureChanged] = await Promise.all([
                capturePageActionState(page).catch(() => undefined),
                checkChildFramesChanged(page),
              ])
              if (!after || probeSignal.aborted) {
                return undefined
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
              const confirmStatus =
                clickedAt !== undefined &&
                clickedAt >= lastActionAt &&
                (slowClick || before.hasLiveRegion || after.hasLiveRegion) &&
                (!parts.length || after.liveRegionBusy || (focusOnly && clickedAt - lastActionAt >= ACTION_EFFECT_WAIT_MS)) &&
                before.url === after.url &&
                before.dialogs.join('\n') === after.dialogs.join('\n')
              const remaining = ACTION_EFFECT_WAIT_MS - (confirmStatus ? Date.now() - clickedAt : since)
              // When the DOM signature (or targeted child frame) already changed on a non-click action
              // (fill, select, upload, check) and no live region or in-flight request is pending, the effect
              // has already landed; skip sleeping out the rest of the 400ms no-change window.
              // Clicks keep the full window unless a status/dialog/URL already appeared (parts.length > 0),
              // because a button can change its own caption immediately and insert a status message ~240ms later.
              const domAlreadyChanged =
                !this.completedClicks?.has(page) &&
                (Boolean(before.signature && before.signature !== after.signature) || frameSignatureChanged) &&
                getNetworkActivity(page).inFlight === 0
              if (remaining > 0 && (confirmStatus || (!parts.length && !domAlreadyChanged))) {
                await this.sleepWithProbeSignal(remaining, probeSignal)
                if (probeSignal.aborted) return undefined
                ;[after, frameSignatureChanged] = await Promise.all([
                  capturePageActionState(page).catch(() => undefined),
                  frameSignatureChanged ? Promise.resolve(true) : checkChildFramesChanged(page),
                ])
                if (!after || probeSignal.aborted) return undefined
                parts = describeStateChange(before, after)
              }
              if (after.liveRegionBusy && clickedAt !== undefined) parts.push('live region is still busy')
              parts.push(...(this.answeredDialogs?.get(page) ?? []).slice(0, 3))
              const bars = before.styles && after.styles ? describeBarChanges(before.styles, after.styles) : ''
              if (bars) parts.push(bars)
              // A submit or a button that did nothing at all: agents read on as if it had worked.
              if (
                !parts.length &&
                !frameSignatureChanged &&
                this.completedClicks?.has(page) &&
                before.signature &&
                before.signature === after.signature
              ) {
                parts.push('nothing on the page changed')
              }
              if (parts.length > 0) {
                return `[After your actions${states.size > 1 ? ` on ${shortUrl(after.url, after.url)}` : ''}: ${parts.join(' · ')}]`
              }
              return undefined
            }),
          ),
        ])
        if (probeSignal.aborted) return ''
        const lines: string[] = [...lostInputLines, ...heldMouseLines, ...undoneFillLines, ...pageLines.filter((line): line is string => Boolean(line))]
        return lines.length > 0 ? `${lines.join('\n')}\n` : ''
      },
      '',
    )
  }

  /** Invalid fields and error texts observed after waiting for navigation. */
  private async describeNavigationMessages(signal?: AbortSignal): Promise<string> {
    const pages = [...(this.actionStates?.keys() ?? [])].filter((page) => !page.isClosed()).slice(0, 3)
    if (pages.length === 0 || signal?.aborted) {
      return ''
    }
    return this.runBoundedProbe(
      signal,
      async (probeSignal) => {
        if (probeSignal.aborted) return ''
        const states = await Promise.all(pages.map((page) => capturePageActionState(page).catch(() => undefined)))
        if (probeSignal.aborted) return ''
        const shown = states.flatMap((state) => [...(state?.invalid ?? []).map((name) => `invalid field "${name}"`), ...(state?.errors ?? []).map((text) => `error "${text}"`)]).slice(0, 3)
        return shown.length ? ` The page shows ${shown.join(', ')}.` : ''
      },
      '',
    )
  }

  /** A drag done in this call that left Chrome in a drag: input stops reaching the page until the mouse is let go. */
  private async describeHeldMouse(signal?: AbortSignal): Promise<string[]> {
    const lines: string[] = []
    for (const page of this.mousePages ?? []) {
      if (signal?.aborted) break
      if (page.isClosed() || this.inputChecks?.get(page)?.reported) continue
      if (await inputComesThrough(page)) continue
      if (signal?.aborted) break
      await releaseMouse(page)
      if (signal?.aborted) break
      lines.push(
        (await inputComesThrough(page))
          ? '[WARNING: a drag in this call left the mouse held and the page stopped taking input; the mouse is released now. If the drop did not happen, the page may need its drag events from a script (dragstart, dragover, drop with a DataTransfer).]'
          : `[WARNING: after a drag in this call the page takes no input any more. Go on in a new tab: state.page = await context.newPage(); await state.page.goto(${JSON.stringify(page.url())}).]`,
      )
    }
    return lines
  }

  /** Fields this call filled that are empty again now: a widget (a date picker) took the value back on blur. */
  private async describeUndoneFills(signal?: AbortSignal): Promise<string[]> {
    const undone: string[] = []
    for (const { page, locator, text, url, at } of this.filledFields ?? []) {
      if (signal?.aborted) break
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
  private async describeLostInput(signal?: AbortSignal): Promise<string[]> {
    const lines: string[] = []
    for (const [page, check] of this.inputChecks ?? []) {
      if (signal?.aborted) break
      // A new document has a new counter; a page that loaded one took the input that loaded it.
      if (!check?.done || check.reported || page.isClosed() || (this.lastDocumentAt.get(page) ?? 0) > check.at) continue
      const lastActionAt = this.lastActionAt.get(page) ?? 0
      let since = Date.now() - lastActionAt
      if (since < ACTION_EFFECT_EARLY_MS) {
        if (signal) {
          await this.sleepWithProbeSignal(ACTION_EFFECT_EARLY_MS - since, signal)
        } else {
          await sleep(ACTION_EFFECT_EARLY_MS - since)
        }
        if (signal?.aborted) break
      }
      let count = (await evaluateIsolated({ target: page, fn: readTrustedInput }).catch(() => -1)) as number
      if (signal?.aborted) break
      since = Date.now() - lastActionAt
      if (count === check.base && since < ACTION_EFFECT_WAIT_MS) {
        if (signal) {
          await this.sleepWithProbeSignal(ACTION_EFFECT_WAIT_MS - since, signal)
        } else {
          await sleep(ACTION_EFFECT_WAIT_MS - since)
        }
        if (signal?.aborted) break
        count = (await evaluateIsolated({ target: page, fn: readTrustedInput }).catch(() => -1)) as number
      }
      if (signal?.aborted || count !== check.base) continue
      check.reported = true
      await releaseMouse(page)
      if (signal?.aborted) break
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
  private disposeController = new AbortController()
  private disposePromise: Promise<void> | null = null
  /** Persistent capture APIs so recording/streaming spans multiple execute() calls in one session. */
  private recordingApi: (ReturnType<typeof createRecordingApi> & { cancelAll?: () => Promise<void> }) | null = null
  private streamApiPromise: Promise<ReturnType<typeof createStreamApi> & { stopAll?: () => Promise<void> }> | null = null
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
      this.sessionCwd
        ? process.platform === 'win32'
          ? [this.sessionCwd, os.tmpdir()]
          : [this.sessionCwd, '/tmp', os.tmpdir()]
        : undefined,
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
        throw createModuleNotAllowedError(id)
      }
      if (id === 'fs' || id === 'node:fs') {
        return scopedFs
      }
      if (id === 'fs/promises' || id === 'node:fs/promises') {
        return scopedFs.promises
      }
      if (id === 'v8' || id === 'node:v8') {
        return createSafeV8Module()
      }
      return originalRequire(id)
    }) as NodeRequire

    const sandboxedResolve = ((id: string, options?: { paths?: string[] }) => {
      if (!ALLOWED_MODULES.has(id)) {
        throw createModuleNotAllowedError(id)
      }
      return originalRequire.resolve(id, options)
    }) as NodeRequire['resolve']
    sandboxedResolve.paths = (id: string) => {
      if (!ALLOWED_MODULES.has(id)) {
        throw createModuleNotAllowedError(id)
      }
      return originalRequire.resolve.paths(id)
    }

    sandboxedRequire.resolve = sandboxedResolve
    sandboxedRequire.cache = Object.create(null)
    sandboxedRequire.extensions = Object.create(null)
    sandboxedRequire.main = undefined

    return sandboxedRequire
  }

  private getCaptureLogger() {
    return {
      log: (...args: unknown[]) => {
        this.logger.log('[playwriter]', ...args)
      },
      error: (...args: unknown[]) => {
        this.logger.error('[playwriter]', ...args)
      },
    }
  }

  private validateStreamDestination(dest: string): void {
    if (typeof dest !== 'string' || !dest.trim()) {
      throw new Error('Invalid stream destination: must be a non-empty rtmp:// or rtmps:// URL')
    }
    if (dest.trim() !== dest || dest.startsWith('-') || /[\x00-\x1f\x7f]/.test(dest)) {
      throw new Error('Invalid stream destination: must not start with "-" or contain control characters')
    }
    let parsed: URL
    try {
      parsed = new URL(dest)
    } catch {
      throw new Error('Invalid stream destination: must be a valid rtmp:// or rtmps:// URL')
    }
    if ((parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') || !parsed.hostname) {
      throw new Error(`Invalid stream destination protocol "${parsed.protocol}": only rtmp:// and rtmps:// URLs are allowed`)
    }
  }

  private getRecordingApi() {
    if (!this.recordingApi) {
      const options = {
        ghostCursorController: this.ghostCursorController,
        logger: this.getCaptureLogger(),
        cwd: this.sessionCwd,
        validatePath: (resolvedPath: string) => {
          this.scopedFs.assertPathAllowed(resolvedPath)
        },
        onWarning: (message: string) => {
          this.enqueueWarning(message)
        },
        onStart: () => {
          this.recordingStartedAt = Date.now()
          this.executionTimestamps = []
        },
        onFinish: () => {
          this.recordingStartedAt = null
          this.executionTimestamps = []
        },
        getExecutionTimestamps: () => {
          return this.executionTimestamps
        },
      }
      this.recordingApi = createRecordingApi(options as Parameters<typeof createRecordingApi>[0]) as ReturnType<
        typeof createRecordingApi
      > & { cancelAll?: () => Promise<void> }
    }
    return this.recordingApi
  }

  private getStreamApi() {
    if (!this.streamApiPromise) {
      this.streamApiPromise = import('./screen-stream.js')
        .then(({ createStreamApi }) => {
          const options = {
            logger: this.getCaptureLogger(),
            validateDestination: (dest: string) => {
              this.validateStreamDestination(dest)
            },
          }
          return createStreamApi(options as Parameters<typeof createStreamApi>[0]) as ReturnType<
            typeof createStreamApi
          > & { stopAll?: () => Promise<void> }
        })
        .catch((error) => {
          this.streamApiPromise = null
          throw error
        })
    }
    return this.streamApiPromise
  }

  private async stopActiveCaptures(): Promise<void> {
    const recordingApi = this.recordingApi
    this.recordingApi = null
    if (recordingApi) {
      await recordingApi.cancelAll?.().catch((error) => {
        this.logger.error('Error cancelling active recordings:', error)
      })
    }
    const streamApiPromise = this.streamApiPromise
    this.streamApiPromise = null
    if (streamApiPromise) {
      await streamApiPromise
        .then((api) => api.stopAll?.())
        .catch((error) => {
          this.logger.error('Error stopping active streams:', error)
        })
    }
    this.recordingStartedAt = null
    this.executionTimestamps = []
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
        if (this.disposing && !allowDuringDispose) {
          throw new Error('Session is being deleted')
        }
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

  isHeadlessMode(): boolean {
    return !!this.cdpConfig.headless
  }

  private connectToBrowser({
    timeout,
    signal,
    onDisconnected,
    onExtensionVersion,
  }: {
    timeout?: number
    signal?: AbortSignal
    onDisconnected?: () => void
    onExtensionVersion?: (playwriterVersion: string | null) => void
  } = {}): Promise<{ browser: Browser; context: BrowserContext }> {
    return connectToBrowser({
      owner: this,
      cdpConfig: this.cdpConfig,
      patchright: this.patchright,
      logger: this.logger,
      setupPageListeners: (page) => this.setupPageListeners(page),
      onDisconnected: onDisconnected ?? (() => this.clearConnectionState()),
      onExtensionVersion: onExtensionVersion ?? ((playwriterVersion) => this.warnIfExtensionOutdated(playwriterVersion)),
      timeout,
      signal,
    })
  }

  async closeHeadlessContext(): Promise<void> {
    if (!this.isHeadlessMode()) {
      return
    }
    const context = this.context
    this.clearConnectionState()
    await releaseHeadlessContext({ owner: this, context, logger: this.logger })
  }

  static async closeSharedHeadlessBrowser(): Promise<void> {
    await closeSharedHeadlessBrowser()
  }

  private async ensureConnection({
    timeout,
    signal,
  }: {
    timeout?: number
    signal?: AbortSignal
  } = {}): Promise<{ browser: Browser; context: BrowserContext }> {
    // In headless mode, check that this session's browser is still alive.
    const browserAlive = this.isHeadlessMode() ? this.browser?.isConnected() : true
    if (this.isConnected && this.browser && this.context && browserAlive) {
      return { browser: this.browser, context: this.context }
    }

    if (signal?.aborted) {
      throw new ExecuteCancelledError()
    }

    let abandoned = false
    const attemptController = new AbortController()
    let onCallerAbort: (() => void) | undefined
    if (signal) {
      onCallerAbort = () => attemptController.abort(signal.reason)
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    const connectPromise = this.connectToBrowser({
      timeout,
      signal: attemptController.signal,
      onDisconnected: () => {
        if (!abandoned) {
          this.clearConnectionState()
        }
      },
      onExtensionVersion: (playwriterVersion) => {
        if (!abandoned) {
          this.warnIfExtensionOutdated(playwriterVersion)
        }
      },
    })
    // Prevent unhandledRejection if connectPromise rejects after losing the race.
    connectPromise.catch(() => {})

    let timer: ReturnType<typeof setTimeout> | undefined
    let onRaceAbort: (() => void) | undefined
    try {
      const { browser, context } = await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => {
          if (timeout !== undefined) {
            timer = setTimeout(() => {
              reject(new CodeExecutionTimeoutError(timeout))
            }, Math.max(1, timeout))
          }
          if (signal) {
            onRaceAbort = () => {
              reject(new ExecuteCancelledError())
            }
            if (signal.aborted) {
              onRaceAbort()
              return
            }
            signal.addEventListener('abort', onRaceAbort, { once: true })
          }
        }),
      ])

      this.browser = browser
      this.context = context
      this.isConnected = true

      return { browser, context }
    } catch (error) {
      abandoned = true
      attemptController.abort(error instanceof Error ? error : new Error(String(error)))
      void connectPromise.then(
        ({ browser, context }) => {
          if (this.isHeadlessMode()) {
            // If a newer execute already re-established a headless context on this owner,
            // only close the abandoned context so we do not remove the live owner.
            if (this.isConnected && this.context) {
              return context.close().catch(() => {})
            }
            return releaseHeadlessContext({ owner: this, context, logger: this.logger }).catch(() => {})
          }
          return browser.close().catch(() => {})
        },
        () => {},
      )
      throw error
    } finally {
      clearTimeout(timer)
      if (onCallerAbort) {
        signal?.removeEventListener('abort', onCallerAbort)
      }
      if (onRaceAbort) {
        signal?.removeEventListener('abort', onRaceAbort)
      }
    }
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
    await this.stopActiveCaptures()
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
    const effectiveSignal = signal
      ? AbortSignal.any([signal, this.disposeController.signal])
      : this.disposeController.signal
    const callIntervals = new Set<ReturnType<typeof setTimeout>>()
    let phase: 'queue' | 'connection' | undefined = 'queue'
    let scriptWatchdogError: CodeExecutionTimeoutError | undefined
    let synchronousVmError: unknown
    let scriptStarted = false
    const timing = diagnostics && { record: diagnostics.record, actionTimeouts: new WeakMap<object, BrowserAction>() }
    let scriptStartedAt = 0
    let remainingTimeout = Math.max(1, timeout)
    // Bot challenge checks use what is left of the execute timeout, so they never extend a successful call.
    const challengeDeadline = () => {
      return Math.min(scriptStartedAt + remainingTimeout, Date.now() + MAX_CHALLENGE_WAIT_MS)
    }

    try {
      // The caller left or the session was disposed while this execute waited for the session lock.
      if (effectiveSignal.aborted) {
        throw new ExecuteCancelledError()
      }
      phase = undefined
      onStart?.()
      phase = 'connection'
      const connectStartedAt = Date.now()
      const { context } = await this.ensureConnection({ timeout: Math.max(1, timeout), signal: effectiveSignal })
      phase = undefined
      if (effectiveSignal.aborted) {
        throw new ExecuteCancelledError()
      }
      remainingTimeout = Math.max(1, timeout - (Date.now() - connectStartedAt))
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
        const shouldCacheSnapshot = !frame
        const wantInlineStyles = shouldCacheSnapshot && !search && !locator
        const requestedDetail = mode ?? (interactiveOnly ? 'legacy-interactive' : 'legacy-full')
        const requestedKey = JSON.stringify([locator?.selector(), requestedDetail, maxDepth])
        const currentDocGen = this.pageDocumentGenerations.get(resolvedPage) || 0
        // Fast-path for unchanged diff snapshots: if the isolated-world MutationObserver recorded zero DOM/input
        // changes since before the last full snapshot of this page (and there are no iframes/closed shadow roots,
        // no busy indicators, and no in-flight network requests), skip full AX+DOM capture completely.
        if (showDiffSinceLastCall && shouldCacheSnapshot && !locator && !frame && !search) {
          const watchState = this.lastSnapshotWatch.get(resolvedPage)
          const pageSnapshots = this.lastSnapshots.get(resolvedPage)
          const cutAt = this.cutSnapshotKeys.get(resolvedPage)?.get(watchState?.snapshotKey ?? '')
          const asksForMore = cutAt !== undefined && (maxChars === undefined || maxChars > cutAt)
          if (
            watchState &&
            !watchState.hasFramesOrClosedShadow &&
            watchState.requestedKey === requestedKey &&
            watchState.url === resolvedPage.url() &&
            watchState.documentGeneration === currentDocGen &&
            !asksForMore &&
            pageSnapshots?.has(watchState.snapshotKey) &&
            resolvedPage.frames().length <= 1 &&
            getNetworkActivity(resolvedPage).inFlight === 0
          ) {
            const currentWatch = await readSnapshotMutationWatch(resolvedPage, wantInlineStyles).catch(() => undefined)
            if (
              currentWatch &&
              !currentWatch.busy &&
              !currentWatch.hasShadowRoot &&
              currentWatch.version === watchState.version &&
              currentWatch.stateFingerprint === watchState.stateFingerprint
            ) {
              const stylesBefore = this.snapshotStyles.get(resolvedPage)
              const stylesNow = currentWatch.inlineStyles
              if (stylesNow) this.snapshotStyles.set(resolvedPage, stylesNow)
              const restyled = stylesBefore && stylesNow ? describeStyleChanges(stylesBefore, stylesNow) : ''
              const savedFrameNotes = watchState.frameNotes
              const boundedUrl = maxChars !== undefined ? shortenUrlForOutput(resolvedPage.url()) : resolvedPage.url()
              const body = restyled
                ? `No changes in the accessibility tree since last snapshot, but inline styles changed (a bar, slider or animation drawn with CSS): ${restyled}. Read such state with evaluate.`
                : 'No changes since last snapshot. Use showDiffSinceLastCall: false to see full content.'
              const budget =
                maxChars === undefined ? undefined : Math.max(MIN_SNAPSHOT_MAX_CHARS, maxChars - (savedFrameNotes ? savedFrameNotes.length + 1 : 0))
              const bounded = budget === undefined ? body : limitSnapshotOutput({ snapshot: body, maxChars: budget, condense: false })
              return `URL: ${boundedUrl}\n${bounded}${savedFrameNotes ? `\n${savedFrameNotes}` : ''}`
            }
          }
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
        const wantMutationWatch = shouldCacheSnapshot && !locator && !frame && !search
        const watchVersionPromise = wantMutationWatch
          ? installSnapshotMutationWatch(resolvedPage).catch(() => undefined)
          : Promise.resolve(undefined)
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
            // Re-filter in memory for short pages instead of running a second CDP capture round-trip.
            autoCompactSmallPage:
              mode === 'interactive' && options.mode === undefined && !locator
                ? { maxControls: SMALL_PAGE_CONTROLS, maxTextLines: SMALL_PAGE_TEXT_LINES, minHiddenText: HIDDEN_TEXT_NOTE_MIN }
                : undefined,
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
        // Apply effectiveMode if getAriaSnapshot auto-compacted a short page in memory.
        if (captured.effectiveMode) {
          mode = captured.effectiveMode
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

        const [probed, watchInstall] = await Promise.all([pageProbePromise, watchVersionPromise])
        frameNotes = probed.frameNotes
        if (wantMutationWatch && watchInstall !== undefined) {
          const hasShadowRoot =
            Boolean(captured.hasClosedShadow || (captured as { hasShadowRoot?: boolean }).hasShadowRoot) ||
            watchInstall.hasShadowRoot
          this.lastSnapshotWatch.set(resolvedPage, {
            version: watchInstall.version,
            stateFingerprint: watchInstall.stateFingerprint,
            requestedKey,
            snapshotKey,
            url: resolvedPage.url(),
            documentGeneration: this.pageDocumentGenerations.get(resolvedPage) || 0,
            frameNotes,
            hasFramesOrClosedShadow: hasShadowRoot || resolvedPage.frames().length > 1,
          })
        } else if (shouldCacheSnapshot && !search) {
          this.lastSnapshotWatch.delete(resolvedPage)
        }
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

      const { scrollRegion, openEachRow, collectRows } = createListHelpers({
        elementForRef,
        onTouchPage: (page) => { this.touchedAt.set(page, Date.now()) },
        snapshotScopeWaitMs: SNAPSHOT_SCOPE_WAIT_MS,
      })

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
        const baseCwd = this.sessionCwd || process.cwd()
        const rawInput: unknown = options?.input
        let resolvedInput: string | Buffer
        if (Buffer.isBuffer(rawInput)) {
          resolvedInput = rawInput
        } else if (rawInput instanceof URL) {
          const filePath = fileURLToPath(rawInput)
          resolvedInput = this.scopedFs.assertPathAllowed(path.resolve(baseCwd, filePath))
        } else if (typeof rawInput === 'string') {
          resolvedInput = this.scopedFs.assertPathAllowed(path.resolve(baseCwd, rawInput))
        } else {
          throw new TypeError('resizeImageForAgent options.input must be a string, URL, or Buffer')
        }

        const rawOutput: unknown = options?.output
        let resolvedOutput: string | undefined
        if (rawOutput === undefined) {
          resolvedOutput = undefined
        } else if (rawOutput instanceof URL) {
          const filePath = fileURLToPath(rawOutput)
          resolvedOutput = this.scopedFs.assertPathAllowed(path.resolve(baseCwd, filePath))
        } else if (typeof rawOutput === 'string') {
          resolvedOutput = this.scopedFs.assertPathAllowed(path.resolve(baseCwd, rawOutput))
        } else {
          throw new TypeError('resizeImageForAgent options.output must be a string or URL')
        }

        const result = await resizeImageForAgent({
          ...options,
          input: resolvedInput,
          output: resolvedOutput,
        })
        resizedImageCollector.push({ data: result.buffer.toString('base64'), mimeType: result.mimeType })
        return result
      }

      const createDemoVideoFn: typeof createDemoVideo = async (options) => {
        const baseCwd = this.sessionCwd || process.cwd()
        const rawRecordingPath = options.recordingPath
        const resolvedRecordingPath = this.scopedFs.assertPathAllowed(
          path.resolve(baseCwd, String(rawRecordingPath)),
        )
        const rawOutputFileOption = options.outputFile
        const rawOutputFile =
          rawOutputFileOption ??
          (() => {
            const ext = path.extname(resolvedRecordingPath)
            const base = path.basename(resolvedRecordingPath, ext)
            const dir = path.dirname(resolvedRecordingPath)
            return path.join(dir, `${base}-demo${ext}`)
          })()
        const resolvedOutputFile = this.scopedFs.assertPathAllowed(path.resolve(baseCwd, String(rawOutputFile)))
        return createDemoVideo({
          ...options,
          recordingPath: resolvedRecordingPath,
          outputFile: resolvedOutputFile,
        })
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

      const sandboxedGetBuiltinModule = (id: string) => {
        if (!ALLOWED_MODULES.has(id)) {
          throw createModuleNotAllowedError(id)
        }
        if (id === 'fs' || id === 'node:fs') {
          return self.scopedFs
        }
        if (id === 'fs/promises' || id === 'node:fs/promises') {
          return self.scopedFs.promises
        }
        if (id === 'v8' || id === 'node:v8') {
          return createSafeV8Module()
        }
        return process.getBuiltinModule(id)
      }

      const sandboxEntryPath = path.join(this.sessionCwd || process.cwd(), SANDBOX_FILENAME)
      const sandboxModuleCache = new Map<string, unknown>()
      let vmContext!: vm.Context

      const loadLocalModuleInSandbox = async (filePath: string): Promise<unknown> => {
        const allowed = this.scopedFs.assertPathAllowed(filePath)
        const realPath = fs.realpathSync(allowed)
        this.scopedFs.assertPathAllowed(realPath)
        const cached = sandboxModuleCache.get(realPath)
        if (cached) {
          return cached
        }

        const source = fs.readFileSync(realPath, 'utf8')
        if (path.extname(realPath).toLowerCase() === '.json') {
          const ns = Object.freeze({ default: JSON.parse(source) })
          sandboxModuleCache.set(realPath, ns)
          return ns
        }

        const { code: transformed, isEsm } = transformLocalModuleForSandbox(source, realPath)
        const esmExports: Record<string, unknown> = Object.create(null)
        const cjsModule = { exports: {} as Record<string, unknown> }
        sandboxModuleCache.set(realPath, isEsm ? esmExports : cjsModule.exports)

        const localImport = (spec: unknown) => sandboxedDynamicImport(spec, undefined, realPath)
        const wrapper = `(async (__pwExports, module, exports, require, __filename, __dirname, __pwImport) => {\n${transformed}\n})`
        const modScript = new vm.Script(wrapper, { filename: realPath })
        const fn = modScript.runInContext(vmContext, { timeout: remainingTimeout, displayErrors: true }) as Function
        try {
          await fn(
            esmExports,
            cjsModule,
            cjsModule.exports,
            this.sandboxedRequire,
            realPath,
            path.dirname(realPath),
            localImport,
          )
        } catch (error) {
          sandboxModuleCache.delete(realPath)
          throw error
        }

        if (isEsm) {
          return esmExports
        }
        const exported = cjsModule.exports
        const result =
          exported && typeof exported === 'object'
            ? { ...exported, default: exported }
            : { default: exported }
        sandboxModuleCache.set(realPath, result)
        return result
      }

      const loadAllowedBuiltin = async (id: string, displaySpecifier = id): Promise<unknown> => {
        if (!ALLOWED_MODULES.has(id)) {
          throw createModuleNotAllowedError(displaySpecifier)
        }
        if (id === 'fs' || id === 'node:fs') {
          return { ...this.scopedFs, promises: this.scopedFs.promises, default: this.scopedFs }
        }
        if (id === 'fs/promises' || id === 'node:fs/promises') {
          return { ...this.scopedFs.promises, default: this.scopedFs.promises }
        }
        if (id === 'v8' || id === 'node:v8') {
          const safeV8 = createSafeV8Module()
          return { ...safeV8, default: safeV8 }
        }
        return import(id.startsWith('node:') ? id : `node:${id}`)
      }

      const sandboxedDynamicImport = async (
        rawSpecifier: unknown,
        _options?: unknown,
        fromPath = sandboxEntryPath,
      ): Promise<unknown> => {
        const specifier = String(rawSpecifier)

        if (/^(?:data|https?):/i.test(specifier)) {
          throw createModuleNotAllowedError(specifier)
        }

        if (specifier.startsWith('node:') || isBuiltin(specifier)) {
          return loadAllowedBuiltin(specifier)
        }

        if (specifier.startsWith('file:')) {
          const filePath = fileURLToPath(specifier)
          return loadLocalModuleInSandbox(filePath)
        }

        if (
          specifier.startsWith('./') ||
          specifier.startsWith('../') ||
          specifier === '.' ||
          specifier === '..'
        ) {
          const resolvedLocal = path.resolve(path.dirname(fromPath), specifier)
          return loadLocalModuleInSandbox(resolvedLocal)
        }

        if (path.isAbsolute(specifier) || isWindowsAbsolutePath(specifier)) {
          return loadLocalModuleInSandbox(specifier)
        }

        const resolved = createRequire(fromPath).resolve(specifier)
        if (resolved.startsWith('node:') || isBuiltin(resolved)) {
          return loadAllowedBuiltin(resolved, specifier)
        }
        this.scopedFs.assertPathAllowed(resolved)
        return loadLocalModuleInSandbox(resolved)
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


      const sleep = (ms: number) =>
        new Promise<void>((resolve, reject) => {
          if (abortController.signal.aborted) {
            reject(abortController.signal.reason ?? new ExecuteCancelledError())
            return
          }
          const onAbort = () => {
            clearTimeout(timer)
            this.sandboxTimers.delete(timer)
            reject(abortController.signal.reason ?? new ExecuteCancelledError())
          }
          const timer = setTimeout(() => {
            abortController.signal.removeEventListener('abort', onAbort)
            this.sandboxTimers.delete(timer)
            resolve()
          }, ms)
          this.sandboxTimers.add(timer)
          abortController.signal.addEventListener('abort', onAbort, { once: true })
        })

      const callTimerGlobals = {
        setTimeout: this.sandboxTimerGlobals.setTimeout,
        setInterval: (callback: Function, ms?: number, ...args: unknown[]) => {
          const timer = this.sandboxTimerGlobals.setInterval(callback, ms, ...args)
          callIntervals.add(timer)
          return timer
        },
        clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => {
          if (timer) {
            callIntervals.delete(timer)
          }
          this.sandboxTimerGlobals.clearTimeout(timer)
        },
        clearInterval: (timer: ReturnType<typeof setTimeout> | undefined) => {
          if (timer) {
            callIntervals.delete(timer)
          }
          this.sandboxTimerGlobals.clearInterval(timer)
        },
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
          start: async (opts: Parameters<ReturnType<typeof createRecordingApi>['start']>[0]) => {
            if (!opts) {
              return self.getRecordingApi().start(opts)
            }
            const rawOutputPath = opts.outputPath
            const resolvedOutput = rawOutputPath
              ? self.scopedFs.assertPathAllowed(path.resolve(self.sessionCwd || process.cwd(), String(rawOutputPath)))
              : rawOutputPath
            return self.getRecordingApi().start({ ...opts, outputPath: resolvedOutput })
          },
          stop: (opts?: CaptureTargetOptions) => self.getRecordingApi().stop(opts),
        },
        stream: {
          start: async (options: Omit<StartStreamOptions, 'logger'>) => {
            const rawRtmpUrls: unknown = options?.rtmpUrls
            if (rawRtmpUrls === undefined) {
              return (await self.getStreamApi()).start(
                options ? { ...options, rtmpUrls: undefined as unknown as string[] } : options,
              )
            }
            if (!Array.isArray(rawRtmpUrls)) {
              throw new TypeError('rtmpUrls must be a non-empty array of strings')
            }
            const len = rawRtmpUrls.length
            if (!Number.isInteger(len) || len <= 0) {
              throw new TypeError('rtmpUrls must be a non-empty array of strings')
            }
            const rtmpUrls: string[] = []
            for (let i = 0; i < len; i += 1) {
              const dest = String(rawRtmpUrls[i])
              self.validateStreamDestination(dest)
              rtmpUrls.push(dest)
            }
            return (await self.getStreamApi()).start({ ...options, rtmpUrls })
          },
          stop: async (options?: CaptureTargetOptions) => (await self.getStreamApi()).stop(options),
          status: async (options?: CaptureTargetOptions) => (await self.getStreamApi()).status(options),
        },
        createDemoVideo: createDemoVideoFn,
        resetPlaywright: async () => {
          const { context: newContext } = await self.resetInternal()
          vmContextObj.context = newContext
          vmContextObj.browser = self.browser
          vmContextObj.state = self.userState
          return { context: newContext }
        },
        require: this.sandboxedRequire,
        // Restricted alternative to native import() for allowlisted built-ins and scoped files.
        importModule: (specifier: string) => sandboxedDynamicImport(specifier),
        __pwImport: sandboxedDynamicImport,
        ...usefulGlobals,
        ...callTimerGlobals,
        // Expose a strict allowlist facade for process backed by a null-prototype target:
        // - Zero pass-through to host `process` for unknown properties (returns undefined)
        // - Safe read-only metadata/copies and bound diagnostic helpers only
        // - Explicit blocked stubs for dangerous/EventEmitter/internal methods in both get and getOwnPropertyDescriptor
        // - Rejects all mutations (set, defineProperty, deleteProperty, setPrototypeOf)
        process: (() => {
          const baseCwd = self.sessionCwd || process.cwd()
          const blocked = (name: string, detail?: string) => () => {
            throw new Error(detail ?? `process.${name}() is not allowed in the sandbox`)
          }
          const safeHrtime = Object.freeze(
            Object.assign(
              (time?: [number, number]) => process.hrtime(time),
              { bigint: () => process.hrtime.bigint() },
            ),
          )
          const safeMemoryUsage = Object.freeze(
            Object.assign(
              () => process.memoryUsage(),
              { rss: () => process.memoryUsage.rss() },
            ),
          )
          const facadeTarget: Record<PropertyKey, unknown> = Object.create(null)
          const entries: Record<string, unknown> = {
            // Safe read-only properties and bound methods
            env: Object.freeze({ ...process.env }),
            platform: process.platform,
            arch: process.arch,
            version: process.version,
            versions: Object.freeze({ ...process.versions }),
            argv: Object.freeze([...process.argv]),
            execArgv: Object.freeze([...process.execArgv]),
            pid: process.pid,
            ppid: process.ppid,
            title: process.title,
            release: Object.freeze({ ...process.release }),
            features: Object.freeze({ ...(process as unknown as { features?: Record<string, unknown> }).features }),
            cwd: () => baseCwd,
            hrtime: safeHrtime,
            uptime: () => process.uptime(),
            memoryUsage: safeMemoryUsage,
            cpuUsage: (prev?: NodeJS.CpuUsage) => process.cpuUsage(prev),
            nextTick: process.nextTick.bind(process),
            getBuiltinModule: sandboxedGetBuiltinModule,
            // Explicitly hidden sensitive properties
            report: undefined,
            mainModule: undefined,
            _events: undefined,
            // Explicitly blocked process/EventEmitter/internal methods
            exit: blocked('exit'),
            reallyExit: blocked('reallyExit'),
            abort: blocked('abort'),
            kill: blocked('kill'),
            _kill: blocked('_kill'),
            chdir: blocked(
              'chdir',
              'process.chdir() is not allowed in the sandbox, use a new session with a different cwd instead',
            ),
            binding: blocked('binding'),
            _linkedBinding: blocked('_linkedBinding'),
            dlopen: blocked('dlopen'),
            execve: blocked('execve'),
            loadEnvFile: blocked('loadEnvFile'),
            _fatalException: blocked('_fatalException'),
            setUncaughtExceptionCaptureCallback: blocked('setUncaughtExceptionCaptureCallback'),
            _debugProcess: blocked('_debugProcess'),
            _debugEnd: blocked('_debugEnd'),
            umask: blocked('umask'),
            setuid: blocked('setuid'),
            seteuid: blocked('seteuid'),
            setgid: blocked('setgid'),
            setegid: blocked('setegid'),
            setgroups: blocked('setgroups'),
            initgroups: blocked('initgroups'),
            emit: blocked('emit'),
            on: blocked('on'),
            once: blocked('once'),
            off: blocked('off'),
            addListener: blocked('addListener'),
            removeListener: blocked('removeListener'),
            removeAllListeners: blocked('removeAllListeners'),
            prependListener: blocked('prependListener'),
            prependOnceListener: blocked('prependOnceListener'),
            listeners: blocked('listeners'),
            rawListeners: blocked('rawListeners'),
            _getActiveHandles: blocked('_getActiveHandles'),
            _getActiveRequests: blocked('_getActiveRequests'),
            _tickCallback: blocked('_tickCallback'),
            _rawDebug: blocked('_rawDebug'),
            openStdin: blocked('openStdin'),
            ref: blocked('ref'),
            unref: blocked('unref'),
            setSourceMapsEnabled: blocked('setSourceMapsEnabled'),
          }
          for (const [key, value] of Object.entries(entries)) {
            Object.defineProperty(facadeTarget, key, {
              value,
              writable: false,
              enumerable: true,
              configurable: false,
            })
          }
          Object.freeze(facadeTarget)
          return new Proxy(facadeTarget, {
            get(target, prop) {
              if (Object.prototype.hasOwnProperty.call(target, prop)) {
                return target[prop]
              }
              return undefined
            },
            getOwnPropertyDescriptor(target, prop) {
              if (Object.prototype.hasOwnProperty.call(target, prop)) {
                return Object.getOwnPropertyDescriptor(target, prop)
              }
              return undefined
            },
            has(target, prop) {
              return Object.prototype.hasOwnProperty.call(target, prop)
            },
            ownKeys(target) {
              return Reflect.ownKeys(target)
            },
            set() {
              return false
            },
            defineProperty() {
              return false
            },
            deleteProperty() {
              return false
            },
            setPrototypeOf() {
              return false
            },
          })
        })(),
      }

      if (diagnostics) observeToolMethods(vmContextObj, toolHelpers)
      vmContext = vm.createContext(vmContextObj)
      // No default page: reading `page` throws so agents pick or create their own tab.
      // The getter lives on the global's prototype, inside the context: vm swallows errors thrown by
      // sandbox getters (host-side always, own properties of globalThis too since Node 26), and the
      // global would just read as "page is not defined".
      vm.runInContext(
        `Object.setPrototypeOf(globalThis, Object.create(Object.getPrototypeOf(globalThis), { page: { get() { throw new Error(${JSON.stringify(PAGE_GLOBAL_REMOVED_ERROR)}) } } }))`,
        vmContext,
      )
      const autoReturnExpr = getAutoReturnExpression(code)
      const rawWrappedCode = autoReturnExpr !== null
        ? `(async () => { return await (${autoReturnExpr}) })()`
        : `(async () => { ${code} })()`
      const wrappedCode = rewriteDynamicImports(rawWrappedCode, '__pwImport')
      const hasExplicitReturn = autoReturnExpr !== null || /\breturn\b/.test(code)
      // Dynamic import() is rewritten via AST to __pwImport; omit importModuleDynamically
      // so eval('import(...)') and new Function('return import(...)')() are blocked by V8.
      const script = new vm.Script(wrappedCode, {
        filename: sandboxEntryPath,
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
      this.actionFrameSignatures = new Map()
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
          if (effectiveSignal.aborted) {
            throw new ExecuteCancelledError()
          }
          // Runs in this executor's async context, so a forgotten await becomes a warning in this session.
          const runScript = () => runAsFaultOwner({
            owner: this,
            run: () => {
              scriptStarted = true
              try {
                return script.runInContext(vmContext, { timeout: remainingTimeout, displayErrors: true })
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
              }, remainingTimeout)
              onCallerAbort = () => {
                stop(new ExecuteCancelledError())
              }
              if (effectiveSignal.aborted) {
                onCallerAbort()
              } else {
                effectiveSignal.addEventListener('abort', onCallerAbort, { once: true })
              }
            }),
          ])
        } finally {
          clearTimeout(timer)
          if (onCallerAbort) {
            effectiveSignal.removeEventListener('abort', onCallerAbort)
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

      await this.reportBotChallenges({ pages: this.navigatedPages, deadline: challengeDeadline(), signal: effectiveSignal })
      this.reportHostChanges()
      const actionEffects = await this.describeActionEffects(effectiveSignal).catch(() => '')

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
        const outcome = effectiveSignal.aborted || error instanceof ExecuteCancelledError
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
          signal: effectiveSignal,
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
        ? await this.describeNavigationMessages(effectiveSignal).catch(() => '')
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
      for (const timer of callIntervals) {
        clearInterval(timer)
        this.sandboxTimers.delete(timer)
      }
      callIntervals.clear()
      this.navigatedPages = null
      this.navigationStartHosts = null
      this.actionStates = null
      this.actionFrameSignatures = null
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
    this.disposeController.abort(new ExecuteCancelledError())
    this.disposePromise = this.runExclusive({
      allowDuringDispose: true,
      operation: async () => {
        await this.stopActiveCaptures()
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
export class ExecutorManager extends BaseExecutorManager<PlaywrightExecutor> {
  constructor(options: { cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig); logger?: ExecutorLogger }) {
    super({
      ...options,
      createExecutor: (executorOptions) => new PlaywrightExecutor(executorOptions),
    })
  }
}
