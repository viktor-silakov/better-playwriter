import fs from 'node:fs'
import util from 'node:util'
import stripAnsi from 'strip-ansi'
import { LOG_FILE_PATH, PRIVATE_FILE_MODE, preparePrivateLogFile, redactRemoteControlSecrets } from './utils.js'

export type Logger = {
  log(...args: unknown[]): Promise<void>
  error(...args: unknown[]): Promise<void>
  /** Flush buffered log lines to disk */
  flush(): Promise<void>
  /** Flush buffered log lines synchronously. Use in fatal and exit handlers. */
  flushSync(): void
  logFilePath: string
}

/** The log moves to `<path>.1` on start and when it grows past this size. */
const MAX_LOG_BYTES = 20 * 1024 * 1024

function rotateLogFileSync(filePath: string) {
  try {
    fs.renameSync(filePath, `${filePath}.1`)
    // Older versions wrote logs as 0644
    fs.chmodSync(`${filePath}.1`, PRIVATE_FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

async function rotateLogFileAsync(filePath: string): Promise<void> {
  try {
    await fs.promises.rename(filePath, `${filePath}.1`)
    await fs.promises.chmod(`${filePath}.1`, PRIVATE_FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

export function createFileLogger({ logFilePath }: { logFilePath?: string } = {}): Logger {
  const resolvedLogFilePath = logFilePath || LOG_FILE_PATH
  // Keep the previous run's log: the CLI restarts a crashed relay, and the crash line must survive.
  rotateLogFileSync(resolvedLogFilePath)
  preparePrivateLogFile(resolvedLogFilePath)
  let bytesWritten = 0

  let queue: Promise<void> = Promise.resolve()

  // Batch buffer: accumulate log lines and flush periodically to reduce disk I/O
  // under high CDP event throughput. See: https://github.com/remorses/playwriter/issues/96
  const FLUSH_INTERVAL_MS = 500
  let buffer: string[] = []
  let flushTimer: ReturnType<typeof setInterval> | undefined

  const stopTimerIfIdle = () => {
    if (buffer.length === 0 && flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
  }

  /** Take the buffered lines as one chunk and report whether rotation is needed before writing. */
  const takeChunk = (): { chunk: string; shouldRotate: boolean } | undefined => {
    if (buffer.length === 0) {
      return undefined
    }
    const chunk = buffer.join('\n') + '\n'
    buffer = []
    const chunkBytes = Buffer.byteLength(chunk)
    const shouldRotate = bytesWritten > 0 && bytesWritten + chunkBytes > MAX_LOG_BYTES
    bytesWritten = shouldRotate ? chunkBytes : bytesWritten + chunkBytes
    return { chunk, shouldRotate }
  }

  const flushBuffer = async (): Promise<void> => {
    const next = takeChunk()
    if (!next) {
      stopTimerIfIdle()
      return
    }
    try {
      if (next.shouldRotate) {
        await rotateLogFileAsync(resolvedLogFilePath)
      }
      await fs.promises.appendFile(resolvedLogFilePath, next.chunk, { mode: PRIVATE_FILE_MODE })
    } catch {
      // Never poison the logger queue on transient disk errors (e.g. ENOSPC).
    } finally {
      stopTimerIfIdle()
    }
  }

  const log = (...args: unknown[]): Promise<void> => {
    const message = args
      .map((arg) => {
        const value =
          typeof arg === 'string' ? arg : util.inspect(arg, { depth: null, colors: false, maxStringLength: 1000 })
        return redactRemoteControlSecrets(value)
      })
      .join(' ')
    buffer.push(`${new Date().toISOString()} ${stripAnsi(message)}`)
    if (!flushTimer) {
      flushTimer = setInterval(() => {
        queue = queue.then(flushBuffer, flushBuffer)
      }, FLUSH_INTERVAL_MS)
      flushTimer.unref()
    }
    return queue
  }

  const flush = async (): Promise<void> => {
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    queue = queue.then(flushBuffer, flushBuffer)
    await queue
  }

  const flushSync = (): void => {
    const next = takeChunk()
    if (next) {
      if (next.shouldRotate) {
        rotateLogFileSync(resolvedLogFilePath)
      }
      fs.appendFileSync(resolvedLogFilePath, next.chunk, { mode: PRIVATE_FILE_MODE })
    }
  }

  return {
    log,
    error: log,
    flush,
    flushSync,
    logFilePath: resolvedLogFilePath,
  }
}
