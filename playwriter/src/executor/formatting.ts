import util from 'node:util'
import type { Protocol } from '../cdp-types.js'
import { MAX_EXECUTE_OUTPUT_LENGTH, boundExecuteOutput } from '../execute-output.js'

export { MAX_EXECUTE_OUTPUT_LENGTH, boundExecuteOutput }

/** A path segment that is an id, not a word: long, or made of letters, digits and code characters. */
export const ID_LIKE_SEGMENT = /^(?=.*\d)[\w%=+.~-]{16,}$|^[\w%=+.~-]{32,}$/

// Console argument as text, like DevTools shows it: primitives by value, objects by description.
export function describeRemoteObject(arg: Protocol.Runtime.RemoteObject): string {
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

export const UNCAUGHT_PREFIX = /^Uncaught (?:\(in promise\) )?/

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

export function isPromise(value: any): value is Promise<unknown> {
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

export const INSPECT_OPTIONS: util.InspectOptions = {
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

/**
 * Below the default execute timeout, so a missing element fails with its own locator error and call log
 * instead of the generic execute timeout. Slow waits pass an explicit timeout.
 */
export const DEFAULT_ACTION_TIMEOUT_MS = 5000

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

/** Format captured console calls, folding identical consecutive lines into `(xN)`. */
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
