import type { Page } from '@xmorse/playwright-core'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'

/**
 * Check if a path looks like a Windows absolute path (e.g. C:\work or D:/foo).
 * Works on any platform — uses a regex instead of path.isAbsolute() which is
 * platform-dependent.
 */
export function isWindowsAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(p)
}

/**
 * On POSIX, attempt to translate a Windows absolute path to its WSL mount equivalent.
 * E.g. C:\work\project → /mnt/c/work/project.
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

export const usefulGlobals = {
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

export function pageFromFrame(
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

export const MAX_LOGS_PER_PAGE = 5000

export const ALLOWED_MODULES = new Set([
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
