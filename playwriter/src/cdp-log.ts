import { readEnv } from './runtime-config.js'
import fs from 'node:fs'
import { LOG_CDP_FILE_PATH, PRIVATE_FILE_MODE, preparePrivateLogFile, redactRemoteControlSecrets } from './utils.js'

export type CdpLogEntry = {
  timestamp: string
  direction: 'from-playwright' | 'to-playwright' | 'from-extension' | 'to-extension'
  clientId?: string
  source?: 'extension' | 'server'
  message: unknown
}

export type CdpLogger = {
  log(entry: CdpLogEntry): void
  /** Wait for all pending writes (and any in-flight rotation) to complete */
  flush(): Promise<void>
  logFilePath: string
}

const DEFAULT_MAX_STRING_LENGTH = Number(readEnv('CDP_LOG_MAX_STRING_LENGTH') || 2000)
const EXCLUDED_METHODS = new Set(['Page.screencastFrame'])
// Chatty web apps send thousands of these with long texts and stack traces. Keep the start of each text.
const CONSOLE_METHODS = new Set(['Log.entryAdded', 'Runtime.consoleAPICalled'])
const CONSOLE_MAX_STRING_LENGTH = 300
// An accessibility tree or a flattened document is a megabyte of nodes per snapshot, logged in both
// directions. Serializing it blocks the relay longer than Chrome takes to produce it.
const DEFAULT_MAX_ARRAY_LENGTH = Number(readEnv('CDP_LOG_MAX_ARRAY_LENGTH') || 200)
// Session secrets in headers and cookie results. Header names keep their case, so compare lowercased.
const REDACTED_KEYS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'cookies', 'headerstext'])
// Longer than any redacted secret plus its marker, so a secret cut by the length limit still matches.
const REDACT_MARGIN = 256

function truncateString(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }
  const truncatedCount = value.length - maxLength
  return `${value.slice(0, maxLength)}…[truncated ${truncatedCount} chars]`
}

function createTruncatingReplacer({ maxStringLength, dropStackTrace }: { maxStringLength: number; dropStackTrace?: boolean }) {
  const seen = new WeakSet<object>()
  return (key: string, value: unknown) => {
    if (Array.isArray(value) && value.length > DEFAULT_MAX_ARRAY_LENGTH) {
      return `[${value.length} items omitted from the log]`
    }
    if (dropStackTrace && key === 'stackTrace') {
      return undefined
    }
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      return '[redacted]'
    }
    if (typeof value === 'string') {
      if (value.length <= maxStringLength + REDACT_MARGIN) {
        return truncateString(redactRemoteControlSecrets(value), maxStringLength)
      }
      // Redaction regexes take over 100 ms on a multi-megabyte string (screenshots, response bodies) and
      // block the relay. Only the part that survives truncation is scanned. Dropping the margin again keeps
      // out text whose secret marker may lie past the scanned part.
      const redacted = redactRemoteControlSecrets(value.slice(0, maxStringLength + REDACT_MARGIN))
      const head = redacted.slice(0, Math.min(maxStringLength, Math.max(0, redacted.length - REDACT_MARGIN)))
      return `${head}…[truncated ${value.length - head.length} chars]`
    }
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) {
        return '[Circular]'
      }
      seen.add(value)
    }
    return value
  }
}

const DEFAULT_MAX_ENTRIES = 10_000

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value) || value < 2) {
    return fallback
  }
  return Math.floor(value)
}

export function createCdpLogger({
  logFilePath,
  maxStringLength,
  maxEntries,
}: { logFilePath?: string; maxStringLength?: number; maxEntries?: number } = {}): CdpLogger {
  const resolvedLogFilePath = logFilePath || LOG_CDP_FILE_PATH
  // Preserve the previous run's CDP log across relay restarts.
  try {
    fs.renameSync(resolvedLogFilePath, `${resolvedLogFilePath}.1`)
    fs.chmodSync(`${resolvedLogFilePath}.1`, PRIVATE_FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
  preparePrivateLogFile(resolvedLogFilePath)

  let queue: Promise<void> = Promise.resolve()
  let lineCount = 0
  const maxLength = maxStringLength ?? DEFAULT_MAX_STRING_LENGTH
  const envMaxEntries = Number(readEnv('CDP_LOG_MAX_ENTRIES'))
  const resolvedMaxEntries = resolvePositiveInt(maxEntries, resolvePositiveInt(envMaxEntries, DEFAULT_MAX_ENTRIES))
  // Keep half the entries after rotation so we don't rotate on every write
  const keepAfterRotation = Math.floor(resolvedMaxEntries / 2)

  // Batch buffer: accumulate lines and flush periodically to reduce disk I/O.
  // Without batching, high-frequency CDP events cause thousands of appendFile
  // calls per second. See: https://github.com/remorses/playwriter/issues/96
  const FLUSH_INTERVAL_MS = 500
  let buffer: string[] = []
  let flushTimer: ReturnType<typeof setInterval> | undefined

  // Atomic rotation: write to temp file then rename to avoid corruption on crash
  const replaceWithTail = async (lines: string[]): Promise<void> => {
    const kept = lines.slice(-keepAfterRotation)
    const tmpPath = `${resolvedLogFilePath}.tmp`
    await fs.promises.writeFile(tmpPath, kept.join('\n') + '\n', { mode: PRIVATE_FILE_MODE })
    await fs.promises.rename(tmpPath, resolvedLogFilePath)
    lineCount = kept.length
  }

  const rotate = async (): Promise<void> => {
    try {
      const content = await fs.promises.readFile(resolvedLogFilePath, 'utf-8')
      await replaceWithTail(content.split('\n').filter(Boolean))
    } catch {
      // If rotation fails (disk error, permissions), keep logging without rotation.
      // lineCount stays high so rotation will be retried on next write.
    }
  }

  const flushBuffer = async (): Promise<void> => {
    if (buffer.length === 0) {
      return
    }
    const lines = buffer
    buffer = []
    // If the entire retained tail is in this batch, replace the file in one write.
    if (lineCount + lines.length > resolvedMaxEntries && lines.length >= keepAfterRotation) {
      try {
        await replaceWithTail(lines)
        return
      } catch {
        // Preserve the incoming entries when rotation fails but appending still works.
      }
    }
    // Best effort: a deleted log folder or a full disk must not reject the queue, or logging stops for good
    const written = await fs.promises.appendFile(resolvedLogFilePath, lines.join('\n') + '\n', { mode: PRIVATE_FILE_MODE }).then(
      () => true,
      () => false,
    )
    if (!written) {
      return
    }
    lineCount += lines.length
    if (lineCount > resolvedMaxEntries) {
      await rotate()
    }
  }

  const log = (entry: CdpLogEntry): void => {
    const method =
      entry.message && typeof entry.message === 'object' ? Reflect.get(entry.message, 'method') : undefined
    if (typeof method === 'string' && EXCLUDED_METHODS.has(method)) {
      return
    }
    const consoleEvent = typeof method === 'string' && CONSOLE_METHODS.has(method)
    const replacer = createTruncatingReplacer({
      maxStringLength: consoleEvent ? Math.min(maxLength, CONSOLE_MAX_STRING_LENGTH) : maxLength,
      dropStackTrace: consoleEvent,
    })
    const line = JSON.stringify(entry, replacer)
    buffer.push(line)
    if (!flushTimer) {
      flushTimer = setInterval(() => {
        queue = queue.then(flushBuffer)
      }, FLUSH_INTERVAL_MS)
      flushTimer.unref()
    }
  }

  const flush = async (): Promise<void> => {
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    queue = queue.then(flushBuffer)
    await queue
  }

  return {
    log,
    flush,
    logFilePath: resolvedLogFilePath,
  }
}
