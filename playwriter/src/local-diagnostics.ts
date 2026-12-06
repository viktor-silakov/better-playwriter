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
export type DiagnosticRecorder = (
  op: Operation,
  outcome: DiagnosticOutcome,
  ms?: number,
  extension?: ExtensionLabel,
) => void
type Sample = ExtensionLabel & { at: number; op: Operation; outcome: DiagnosticOutcome; ms?: number; dropped?: number }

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

export const toolTiming = new AsyncLocalStorage<DiagnosticRecorder>()

/** Wrap only known promise-returning methods. Arguments and results stay with the original method. */
export function observeToolMethods(
  target: Record<string, any>,
  names: typeof browserActions | typeof toolHelpers = browserActions,
) {
  for (const name of names) {
    const original = target[name]
    if (typeof original !== 'function') continue
    target[name] = function (this: unknown, ...args: unknown[]) {
      const record = toolTiming.getStore()
      if (!record) return original.apply(this, args)
      const start = performance.now()
      const finish = (outcome: DiagnosticOutcome) => record(name, outcome, performance.now() - start)
      try {
        return original.apply(this, args).then(
          (result: unknown) => {
            finish('ok')
            return result
          },
          (error: unknown) => {
            finish(diagnosticFailure(error))
            throw error
          },
        )
      } catch (error) {
        finish(diagnosticFailure(error))
        throw error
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
  const record: DiagnosticRecorder = (op, outcome, ms, extension) => {
    if (!knownOperations.has(op) || !knownOutcomes.has(outcome)) return
    if (pending.length >= maxPending) {
      dropped++
      return
    }
    const sample: Sample = { at: Date.now(), op, outcome }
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
  for (const s of samples) {
    const key = [s.op, s.instance ?? '', s.version ?? ''].join('/')
    const group = groups.get(key)
    if (group) group.push(s)
    else groups.set(key, [s])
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
