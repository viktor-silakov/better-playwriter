import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dataPath, readEnv } from './runtime-config.js'

// Fixed labels only. Never use a request path, tool argument, thrown message or browser identity as a label.
export const toolHelpers = [
  'snapshot',
  'accessibilitySnapshot',
  'inspect',
  'getCleanHTML',
  'getPageMarkdown',
  'scrollRegion',
  'openEachRow',
  'collectRows',
  'waitForPageLoad',
  'waitForSettled',
  'screenshotWithAccessibilityLabels',
] as const
const browserActions = [
  'goto',
  'click',
  'dblclick',
  'fill',
  'press',
  'selectOption',
  'check',
  'uncheck',
  'waitFor',
  'screenshot',
] as const
export type BrowserAction = (typeof browserActions)[number]
const knownBrowserActions = new Set<unknown>(browserActions)
const operations = [
  'relay.start',
  'relay.stop',
  'relay.fault',
  'mcp.log',
  'extension.open',
  'extension.ready',
  'extension.wait',
  'extension.close',
  'extension.command',
  'extension.log',
  'execute',
  'execute.queue',
  'execute.status',
  'session.new',
  'session.list',
  'session.get',
  'session.update',
  'session.delete',
  'session.prune',
  'session.reset',
  'session.suggest',
  'recorder.start',
  'recorder.stop',
  'recorder.status',
  'diagnostics.dropped',
  ...toolHelpers,
  ...browserActions,
] as const
const outcomes = [
  'ok',
  'failed',
  'timeout',
  'cancelled',
  'bad_request',
  'not_found',
  'conflict',
  'unavailable',
  'forbidden',
  'syntax_error',
  'type_error',
  'reference_error',
  'range_error',
  'unconfirmed',
  'replaced',
  'disconnected',
  'not_ready',
  'warning',
] as const
const knownOperations = new Set<string>(operations)
const knownOutcomes = new Set<string>(outcomes)
type Operation = (typeof operations)[number]
export type DiagnosticOutcome = (typeof outcomes)[number]
export type ExtensionLabel = { instance?: string; version?: string }
const requestedTimeoutBuckets = ['<10s', '10s', '>10s to <60s', '60s to <300s', '300s', '>300s'] as const
const timeoutStages = ['connection', 'action', 'script_watchdog', 'unknown'] as const
const knownTimeoutBuckets = new Set<unknown>(requestedTimeoutBuckets)
const knownTimeoutStages = new Set<unknown>(timeoutStages)
type RequestedTimeoutBucket = (typeof requestedTimeoutBuckets)[number]
export type ExecuteTerminalStage = (typeof timeoutStages)[number] | 'queue'
export type ExecuteDiagnosticFields = {
  requestedTimeoutBucket?: RequestedTimeoutBucket
  terminalStage?: ExecuteTerminalStage
  action?: BrowserAction
}
const extensionCommands = [
  'Browser.getWindowForTarget',
  'DOM.describeNode', 'DOM.getContentQuads', 'DOM.resolveNode', 'DOM.scrollIntoViewIfNeeded',
  'Emulation.setEmulatedMedia', 'Emulation.setFocusEmulationEnabled',
  'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent', 'Input.dispatchTouchEvent', 'Input.insertText',
  'Log.enable', 'Network.enable', 'Network.getAllCookies', 'Network.setCookies',
  'Page.addScriptToEvaluateOnNewDocument', 'Page.captureScreenshot', 'Page.createIsolatedWorld',
  'Page.enable', 'Page.getFrameTree', 'Page.handleJavaScriptDialog', 'Page.navigate',
  'Page.setDownloadBehavior', 'Page.setLifecycleEventsEnabled',
  'Page.startScreencast', 'Page.stopScreencast', 'Page.startScreenRecording', 'Page.stopScreenRecording',
  'Runtime.callFunctionOn', 'Runtime.disable', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.getIsolateId',
  'Runtime.runIfWaitingForDebugger',
  'Target.closeTarget', 'Target.createTarget', 'Target.detachFromTarget', 'Target.setAutoAttach',
  'closeTabsForKey', 'releaseTabsForKey', 'updateTabGroup',
] as const
const extensionProtocolCodes = [-32700, -32600, -32601, -32602, -32603, -32000, -32001] as const
const knownExtensionCommands = new Set<unknown>(extensionCommands)
const knownExtensionProtocolCodes = new Set<unknown>(extensionProtocolCodes)
type ExtensionCommand = (typeof extensionCommands)[number] | 'unknown'
type ExtensionCommandCode = (typeof extensionProtocolCodes)[number] | 'timeout' | 'unknown'
type DiagnosticFields = ExecuteDiagnosticFields & { command?: unknown; code?: unknown }

export type DiagnosticRecorder = (
  op: Operation,
  outcome: DiagnosticOutcome,
  ms?: number,
  extension?: ExtensionLabel,
  fields?: DiagnosticFields,
) => void
type Sample = ExtensionLabel & ExecuteDiagnosticFields & {
  at: number; op: Operation; outcome: DiagnosticOutcome; ms?: number; dropped?: number
  command?: ExtensionCommand; code?: ExtensionCommandCode
}

function isExtensionCommandFailure(op: Operation, outcome: DiagnosticOutcome) {
  return op === 'extension.command' && (outcome === 'failed' || outcome === 'timeout' || outcome === 'disconnected')
}

export function extensionCommandDiagnosticFields(command: unknown, code: unknown): {
  command: ExtensionCommand
  code: ExtensionCommandCode
} {
  return {
    command: knownExtensionCommands.has(command) ? command as ExtensionCommand : 'unknown',
    code: code === 'timeout' || knownExtensionProtocolCodes.has(code) ? code as ExtensionCommandCode : 'unknown',
  }
}

function sanitizeExtensionCommandFields(op: Operation, outcome: DiagnosticOutcome, fields?: DiagnosticFields) {
  if (!isExtensionCommandFailure(op, outcome) || (fields?.command === undefined && fields?.code === undefined)) return
  return extensionCommandDiagnosticFields(fields?.command, outcome === 'timeout' ? 'timeout' : fields?.code)
}

export function extensionResponseErrorCode(error: unknown): ExtensionCommandCode {
  if (typeof error === 'string') {
    // Older extensions send error.message. Recognize the extension's fixed timeout format and
    // debugger errors encoded as JSON. Ordinary strings carry no trustworthy code.
    if (/^CDP command timed out after \d+ms: [A-Za-z.]+ \(tab may be frozen\/hibernated\)$/.test(error)) return 'timeout'
    if (!error.startsWith('{')) return 'unknown'
    try { error = JSON.parse(error) } catch { return 'unknown' }
  }
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  return knownExtensionProtocolCodes.has(code) ? code as ExtensionCommandCode : 'unknown'
}

export function bucketRequestedTimeout(ms: unknown): RequestedTimeoutBucket | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return
  if (ms < 10_000) return '<10s'
  if (ms === 10_000) return '10s'
  if (ms < 60_000) return '>10s to <60s'
  if (ms < 300_000) return '60s to <300s'
  if (ms === 300_000) return '300s'
  return '>300s'
}

function sanitizeExecuteFields(op: Operation, outcome: DiagnosticOutcome, fields?: ExecuteDiagnosticFields) {
  if (op !== 'execute' || !fields) return
  const { requestedTimeoutBucket, terminalStage, action } = fields
  const timeout = outcome === 'timeout'
  const cancelledInQueue = outcome === 'cancelled' && terminalStage === 'queue'
  if (!timeout && !cancelledInQueue) return
  return {
    requestedTimeoutBucket: knownTimeoutBuckets.has(requestedTimeoutBucket) ? requestedTimeoutBucket : undefined,
    terminalStage: cancelledInQueue || (timeout && knownTimeoutStages.has(terminalStage)) ? terminalStage : undefined,
    ...(timeout && terminalStage === 'action' && knownBrowserActions.has(action) ? { action } : {}),
  }
}

export function diagnosticHttpOutcome(status: number): DiagnosticOutcome {
  switch (status) {
    case 401:
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 408:
    case 504:
      return 'timeout'
    case 409:
      return 'conflict'
    case 503:
      return 'unavailable'
    default:
      return status < 400 ? 'ok' : status < 500 ? 'bad_request' : 'failed'
  }
}

export function diagnosticFailure(error: unknown): DiagnosticOutcome {
  // A sandbox error can have a throwing name getter. Only persist categories we recognize.
  try {
    switch ((error as Error | undefined)?.name) {
      case 'TimeoutError':
      case 'CodeExecutionTimeoutError':
        return 'timeout'
      case 'AbortError':
      case 'ExecuteCancelledError':
        return 'cancelled'
      case 'SyntaxError':
        return 'syntax_error'
      case 'TypeError':
        return 'type_error'
      case 'ReferenceError':
        return 'reference_error'
      case 'RangeError':
        return 'range_error'
    }
  } catch {
    /* Fall back to the generic category. */
  }
  return 'failed'
}

export const toolTiming = new AsyncLocalStorage<{ record: DiagnosticRecorder; actionTimeouts: WeakMap<object, BrowserAction> }>()

/** Wrap only known promise-returning methods. Arguments and results stay with the original method. */
export function observeToolMethods(
  target: Record<string, any>,
  names: typeof browserActions | typeof toolHelpers = browserActions,
) {
  const isBrowserAction = names === browserActions
  for (const name of names) {
    const original = target[name]
    if (typeof original !== 'function') continue
    target[name] = function (this: unknown, ...args: unknown[]) {
      const timing = toolTiming.getStore()
      if (!timing) return original.apply(this, args)
      const start = performance.now()
      const finish = (outcome: DiagnosticOutcome) => timing.record(name, outcome, performance.now() - start)
      const failed = (error: unknown) => {
        const outcome = diagnosticFailure(error)
        if (isBrowserAction && outcome === 'timeout' && typeof error === 'object' && error !== null) {
          // Keep the first (innermost) observed action if wrappers propagate the same error.
          if (!timing.actionTimeouts.has(error)) timing.actionTimeouts.set(error, name as BrowserAction)
        }
        finish(outcome)
        throw error
      }
      try {
        return original.apply(this, args).then(
          (result: unknown) => {
            finish('ok')
            return result
          },
          failed,
        )
      } catch (error) {
        return failed(error)
      }
    }
  }
}

const maxBytes = 2 * 1024 * 1024
const maxPending = 512
export const diagnosticPath = (port: number) => dataPath('diagnostics', `relay-${port}.jsonl`)
const isVersion = (v: unknown): v is string => typeof v === 'string' && /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(v)
const isInstance = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{12}$/.test(v)
const isDuration = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

// Collection stays in memory on the request path. A bounded batch is written once per second.
// Each listening relay owns its port's journal. Preserve both generations across process restarts.
export function createLocalDiagnostics(port: number) {
  const file = diagnosticPath(port)
  let pending: Sample[] = []
  let dropped = 0
  let timer: NodeJS.Timeout | undefined
  let writing: Promise<void> | undefined
  const takeBatch = () => {
    const batch = pending
    pending = []
    if (dropped) batch.push({ at: Date.now(), op: 'diagnostics.dropped', outcome: 'warning', dropped })
    dropped = 0
    return batch
  }
  const encode = (batch: Sample[]) => batch.map((s) => JSON.stringify(s)).join('\n') + '\n'
  const write = async (batch: Sample[]) => {
    try {
      const chunk = encode(batch)
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const size = await fs.promises.stat(file).then(
        (stat) => stat.size,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return 0
        },
      )
      if (size + Buffer.byteLength(chunk) > maxBytes) await fs.promises.rename(file, file + '.1')
      await fs.promises.appendFile(file, chunk, { mode: 0o600 })
    } catch {
      for (const s of batch) dropped += s.dropped ?? 1
    }
  }
  function writeBatch(): Promise<void> | undefined {
    if (!writing && pending.length) {
      writing = write(takeBatch()).finally(() => {
        writing = undefined
      })
    }
    return writing
  }
  const flush = async () => {
    clearTimeout(timer)
    timer = undefined
    while (writing || pending.length) await writeBatch()
  }
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined
      void writeBatch()?.then(() => {
        if (pending.length) schedule()
      })
    }, 1000).unref()
  }
  // Fatal exits cannot await I/O. Preserve still-buffered samples on a best-effort basis.
  const flushSync = () => {
    if (!pending.length && !dropped) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      fs.appendFileSync(file, encode(takeBatch()), { mode: 0o600 })
    } catch {
      /* The normal error report still runs if the journal is unavailable. */
    }
  }
  const record: DiagnosticRecorder = (op, outcome, ms, extension, fields) => {
    if (!knownOperations.has(op) || !knownOutcomes.has(outcome)) return
    if (pending.length >= maxPending) {
      dropped++
      return
    }
    const sample: Sample = {
      at: Date.now(), op, outcome,
      ...sanitizeExecuteFields(op, outcome, fields),
      ...sanitizeExtensionCommandFields(op, outcome, fields),
    }
    if (isDuration(ms)) sample.ms = Math.round(ms * 10) / 10
    if (isVersion(extension?.version)) sample.version = extension.version
    if (isInstance(extension?.instance)) sample.instance = extension.instance
    pending.push(sample)
    schedule()
  }
  return { record, flush, flushSync }
}

function parseSample(line: string): Sample | undefined {
  try {
    const s = JSON.parse(line)
    if (
      !s ||
      !Number.isSafeInteger(s.at) ||
      s.at < 0 ||
      s.at > 8.64e15 ||
      !knownOperations.has(s.op) ||
      !knownOutcomes.has(s.outcome)
    )
      return
    return {
      at: s.at,
      op: s.op,
      outcome: s.outcome,
      ms: isDuration(s.ms) ? s.ms : undefined,
      instance: isInstance(s.instance) ? s.instance : undefined,
      version: isVersion(s.version) ? s.version : undefined,
      dropped: Number.isSafeInteger(s.dropped) && s.dropped > 0 ? s.dropped : undefined,
      ...sanitizeExecuteFields(s.op, s.outcome, s),
      ...sanitizeExtensionCommandFields(s.op, s.outcome, s),
    }
  } catch {
    return
  }
}

export function readLocalDiagnostics(port: number, hours: number) {
  if (!Number.isFinite(hours) || hours <= 0) throw Error('Expected a positive number of hours')
  const file = diagnosticPath(port)
  const since = Date.now() - hours * 3_600_000
  const samples: Sample[] = []
  let invalidLines = 0
  for (const name of [file + '.1', file]) {
    let content: string
    try {
      content = fs.readFileSync(name, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw e
    }
    for (const line of content.split('\n')) {
      if (!line) continue
      const sample = parseSample(line)
      if (!sample) invalidLines++
      else if (sample.at >= since) samples.push(sample)
    }
  }
  const groups = new Map<string, Sample[]>()
  const executeTimeouts = new Map<string, {
    terminalStage: ExecuteTerminalStage
    requestedTimeoutBucket?: RequestedTimeoutBucket
    action?: BrowserAction
    count: number
  }>()
  const extensionCommandErrors = new Map<string, {
    command: ExtensionCommand
    code: ExtensionCommandCode
    outcome: DiagnosticOutcome
    count: number
  }>()
  for (const s of samples) {
    const key = [s.op, s.instance ?? '', s.version ?? ''].join('/')
    const group = groups.get(key)
    if (group) group.push(s)
    else groups.set(key, [s])
    if (isExtensionCommandFailure(s.op, s.outcome)) {
      const { command = 'unknown', code = s.outcome === 'timeout' ? 'timeout' : 'unknown', outcome } = s
      const errorKey = [command, code, outcome].join('/')
      const entry = extensionCommandErrors.get(errorKey)
      if (entry) entry.count++
      else extensionCommandErrors.set(errorKey, { command, code, outcome, count: 1 })
    }
    if (s.op === 'execute' && s.outcome === 'timeout') {
      const { requestedTimeoutBucket, terminalStage = 'unknown', action } = s
      const timeoutKey = [terminalStage, requestedTimeoutBucket, action].join('/')
      const entry = executeTimeouts.get(timeoutKey)
      if (entry) entry.count++
      else executeTimeouts.set(timeoutKey, { terminalStage, requestedTimeoutBucket, ...(action ? { action } : {}), count: 1 })
    }
  }
  const rows = [...groups.values()]
    .map((group) => {
      const { op, instance, version } = group[0]
      const times = group.flatMap((s) => (s.ms === undefined ? [] : [s.ms])).sort((a, b) => a - b)
      const counts: Partial<Record<DiagnosticOutcome, number>> = {}
      for (const s of group) counts[s.outcome] = (counts[s.outcome] ?? 0) + 1
      const quantile = (q: number) => times[Math.ceil(times.length * q) - 1] ?? null
      return {
        op,
        instance,
        version,
        count: group.length,
        outcomes: counts,
        timed: times.length,
        p50Ms: quantile(0.5),
        p95Ms: quantile(0.95),
        maxMs: quantile(1),
      }
    })
    .sort((a, b) => a.op.localeCompare(b.op) || (a.instance ?? '').localeCompare(b.instance ?? ''))
  const recentProblems = samples
    .filter((s) => !['ok', 'unconfirmed', 'replaced'].includes(s.outcome))
    .slice(-20)
    .reverse()
  return {
    port,
    hours,
    events: samples.length,
    dropped: samples.reduce((n, s) => n + (s.dropped ?? 0), 0),
    invalidLines,
    rows,
    executeTimeouts: [...executeTimeouts.values()],
    extensionCommandErrors: [...extensionCommandErrors.values()],
    recentProblems,
  }
}

/** Used only by relay processes. The exit hook also runs after a fatal process-guard fault. */
export function daemonDiagnostics(port: number) {
  if (readEnv('LOCAL_DIAGNOSTICS') === '0') return undefined
  const journal = createLocalDiagnostics(port)
  process.once('exit', journal.flushSync)
  return journal
}
