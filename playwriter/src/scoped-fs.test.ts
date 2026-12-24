/**
 * Regression tests for session-scoped filesystem resolution and session cwd reporting.
 */

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  ExecutorManager,
  type SessionMetadata,
  isWindowsAbsolutePath,
  resolveSessionCwd,
} from './executor.js'
import { isLoopbackTargetHost } from './local-token.js'
import { createScopedFS } from './scoped-fs.js'
import { getCdpUrl, parseRelayHost } from './utils.js'

function createTempDir(prefix: string): string {
  const tempRoot = path.join(process.cwd(), 'tmp')
  fs.mkdirSync(tempRoot, { recursive: true })
  return fs.mkdtempSync(path.join(tempRoot, prefix))
}

describe('ScopedFS', () => {
  test('resolves relative paths from the session cwd instead of the relay cwd', () => {
    const sessionDir = createTempDir('scoped-fs-session-')
    const relayDir = createTempDir('scoped-fs-relay-')
    const originalCwd = process.cwd()

    try {
      process.chdir(relayDir)

      const scopedFs = createScopedFS([sessionDir], sessionDir)
      scopedFs.writeFileSync('note.txt', 'hello from session')

      expect(fs.readFileSync(path.join(sessionDir, 'note.txt'), 'utf-8')).toBe('hello from session')
      expect(fs.existsSync(path.join(relayDir, 'note.txt'))).toBe(false)
    } finally {
      process.chdir(originalCwd)
      fs.rmSync(sessionDir, { recursive: true, force: true })
      fs.rmSync(relayDir, { recursive: true, force: true })
    }
  })
})

describe('ScopedFS EPERM message', () => {
  test('includes allowed directories in the error message', () => {
    const sessionDir = createTempDir('scoped-fs-eperm-')
    try {
      const scopedFs = createScopedFS([sessionDir], sessionDir)
      expect(() => {
        scopedFs.readFileSync('/etc/passwd')
      }).toThrow(new RegExp(`allowed: .*${sessionDir.replace(/[/\\]/g, '.')}`))
    } finally {
      fs.rmSync(sessionDir, { recursive: true, force: true })
    }
  })
})

describe('isWindowsAbsolutePath', () => {
  test('detects Windows absolute paths', () => {
    expect(isWindowsAbsolutePath('C:\\Users\\me')).toBe(true)
    expect(isWindowsAbsolutePath('D:/foo/bar')).toBe(true)
    expect(isWindowsAbsolutePath('c:\\lower')).toBe(true)
    expect(isWindowsAbsolutePath('Z:/end')).toBe(true)
  })

  test('rejects non-Windows paths', () => {
    expect(isWindowsAbsolutePath('/home/user')).toBe(false)
    expect(isWindowsAbsolutePath('./relative')).toBe(false)
    expect(isWindowsAbsolutePath('file.txt')).toBe(false)
    expect(isWindowsAbsolutePath('')).toBe(false)
  })
})

describe('resolveSessionCwd', () => {
  test('returns null cwd and null warning for undefined input', () => {
    expect(resolveSessionCwd(undefined)).toEqual({ cwd: null, warning: null })
  })

  test('resolves POSIX absolute paths directly', () => {
    const result = resolveSessionCwd('/home/user/project')
    expect(result.cwd).toBe('/home/user/project')
    expect(result.warning).toBeNull()
  })

  test('returns warning for Windows paths on POSIX without WSL mount', () => {
    // On macOS/Linux without WSL, /mnt/x won't exist for most drive letters
    // Use an unlikely drive letter to ensure no false positive
    const result = resolveSessionCwd('X:\\Users\\me\\project')
    if (process.platform === 'win32') {
      // On Windows, Windows paths are native and should resolve normally
      expect(result.cwd).toBeTruthy()
      expect(result.warning).toBeNull()
    } else {
      // On POSIX without /mnt/x, should fall back to null with warning
      expect(result.cwd).toBeNull()
      expect(result.warning).toContain('Windows path')
      expect(result.warning).toContain('/mnt/x')
    }
  })

  test('returns warning for relative paths', () => {
    const result = resolveSessionCwd('relative/path')
    // On any platform, a bare relative path is suspicious for a session cwd
    // On POSIX it's not absolute, on Windows it's not absolute either
    if (path.isAbsolute('relative/path')) {
      // Shouldn't happen, but guard
      expect(result.cwd).toBeTruthy()
    } else {
      expect(result.cwd).toBeNull()
      expect(result.warning).toContain('not an absolute path')
    }
  })
})

describe('ExecutorManager.listSessions', () => {
  test('includes the resolved cwd for each session', () => {
    const sessionDir = createTempDir('executor-session-')
    const sessionMetadata: SessionMetadata = {
      extensionId: 'profile:test',
      browser: 'Chrome',
      profile: { email: 'test@example.com', id: 'profile-1' },
    }

    try {
      const manager = new ExecutorManager({
        cdpConfig: { port: 19988 },
        logger: {
          log: () => {},
          error: () => {},
        },
      })

      manager.getExecutor({
        sessionId: '7',
        cwd: sessionDir,
        sessionMetadata,
      })

      expect(manager.listSessions()).toEqual([
        {
          id: '7',
          idleMs: expect.any(Number),
          stateKeys: [],
          extensionId: 'profile:test',
          browser: 'Chrome',
          profile: { email: 'test@example.com', id: 'profile-1' },
          cwd: sessionDir,
          tabGroup: null,
          tabGroupColor: null,
          patchright: false,
        },
      ])
    } finally {
      fs.rmSync(sessionDir, { recursive: true, force: true })
    }
  })

  test('blocks symlink escapes outside allowed directories for reads and new writes', () => {
    const allowedDir = createTempDir('scoped-fs-allowed-')
    const outsideDir = createTempDir('scoped-fs-outside-')
    try {
      const secretFile = path.join(outsideDir, 'secret.txt')
      fs.writeFileSync(secretFile, 'secret')

      const fileLink = path.join(allowedDir, 'leak.txt')
      fs.symlinkSync(secretFile, fileLink)

      const dirLink = path.join(allowedDir, 'escape-dir')
      fs.symlinkSync(outsideDir, dirLink)

      const scoped = createScopedFS([allowedDir], allowedDir)
      expect(() => scoped.readFileSync(fileLink, 'utf8')).toThrow(/EPERM/)
      expect(() => scoped.writeFileSync(path.join(dirLink, 'new.txt'), 'nope')).toThrow(/EPERM/)
    } finally {
      fs.rmSync(allowedDir, { recursive: true, force: true })
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})

describe('ScopedFS caseInsensitive mode', () => {
  test('allows mixed-case subpaths while blocking sibling prefix-collision and outside paths', () => {
    const parentDir = createTempDir('scoped-fs-ci-')
    const projDir = path.join(parentDir, 'Proj')
    const siblingEvilDir = path.join(parentDir, 'proj-evil')
    fs.mkdirSync(projDir, { recursive: true })
    fs.mkdirSync(siblingEvilDir, { recursive: true })

    try {
      const scoped = createScopedFS([projDir], projDir, { caseInsensitive: true })

      const mixedCaseAllowed = path.join(parentDir, 'pRoJ', 'SubDir', 'file.txt')
      expect(scoped.assertPathAllowed(mixedCaseAllowed)).toBe(path.resolve(mixedCaseAllowed))

      const mixedCaseExactDir = path.join(parentDir, 'PROJ')
      expect(scoped.assertPathAllowed(mixedCaseExactDir)).toBe(path.resolve(mixedCaseExactDir))

      const siblingFile = path.join(siblingEvilDir, 'secret.txt')
      expect(() => scoped.assertPathAllowed(siblingFile)).toThrow(/EPERM/)

      const outsideFile = path.join(parentDir, 'outside.txt')
      expect(() => scoped.assertPathAllowed(outsideFile)).toThrow(/EPERM/)
    } finally {
      fs.rmSync(parentDir, { recursive: true, force: true })
    }
  })
})

describe('parseRelayHost, getCdpUrl, and isLoopbackTargetHost', () => {
  test('brackets bare IPv6 literals and preserves explicit host:port', () => {
    const bareLoopback = parseRelayHost('::1', 19989)
    expect(bareLoopback).toEqual({
      httpBaseUrl: 'http://[::1]:19989',
      wsBaseUrl: 'ws://[::1]:19989',
    })
    expect(new URL(bareLoopback.httpBaseUrl).hostname).toBe('[::1]')
    expect(new URL(bareLoopback.httpBaseUrl).port).toBe('19989')

    const bracketedNoPort = parseRelayHost('[::1]', 19989)
    expect(bracketedNoPort).toEqual({
      httpBaseUrl: 'http://[::1]:19989',
      wsBaseUrl: 'ws://[::1]:19989',
    })
    expect(new URL(bracketedNoPort.httpBaseUrl).port).toBe('19989')

    const bracketedWithPort = parseRelayHost('[::1]:19999', 19989)
    expect(bracketedWithPort).toEqual({
      httpBaseUrl: 'http://[::1]:19999',
      wsBaseUrl: 'ws://[::1]:19999',
    })
    expect(new URL(bracketedWithPort.httpBaseUrl).hostname).toBe('[::1]')
    expect(new URL(bracketedWithPort.httpBaseUrl).port).toBe('19999')

    const ipv6Global = parseRelayHost('2001:db8::1', 19989)
    expect(ipv6Global).toEqual({
      httpBaseUrl: 'http://[2001:db8::1]:19989',
      wsBaseUrl: 'ws://[2001:db8::1]:19989',
    })
    expect(new URL(ipv6Global.httpBaseUrl).hostname).toBe('[2001:db8::1]')

    const ipv4NoPort = parseRelayHost('127.0.0.1', 19989)
    expect(ipv4NoPort).toEqual({
      httpBaseUrl: 'http://127.0.0.1:19989',
      wsBaseUrl: 'ws://127.0.0.1:19989',
    })
    expect(new URL(ipv4NoPort.httpBaseUrl).hostname).toBe('127.0.0.1')
    expect(new URL(ipv4NoPort.httpBaseUrl).port).toBe('19989')

    const ipv4WithPort = parseRelayHost('127.0.0.1:19999', 19989)
    expect(ipv4WithPort).toEqual({
      httpBaseUrl: 'http://127.0.0.1:19999',
      wsBaseUrl: 'ws://127.0.0.1:19999',
    })
    expect(new URL(ipv4WithPort.httpBaseUrl).port).toBe('19999')

    const httpsHost = parseRelayHost('https://example.com', 19989)
    expect(httpsHost).toEqual({
      httpBaseUrl: 'https://example.com',
      wsBaseUrl: 'wss://example.com',
    })
    expect(new URL(httpsHost.httpBaseUrl).origin).toBe('https://example.com')

    const cdpUrl = new URL(getCdpUrl({ host: '::1', port: 19989 }))
    expect(cdpUrl.protocol).toBe('ws:')
    expect(cdpUrl.hostname).toBe('[::1]')
    expect(cdpUrl.port).toBe('19989')
  })

  test('isLoopbackTargetHost handles IPv6 and host:port targets', () => {
    expect(isLoopbackTargetHost('::1', 19989, {})).toBe(true)
    expect(isLoopbackTargetHost('[::1]', 19989, {})).toBe(true)
    expect(isLoopbackTargetHost('[::1]:19989', 19989, {})).toBe(true)
    expect(isLoopbackTargetHost('127.0.0.1:19989', 19989, {})).toBe(true)
    expect(isLoopbackTargetHost('127.0.0.1:29999', 19989, {})).toBe(false)
    expect(isLoopbackTargetHost('[::1]:29999', 19989, {})).toBe(false)
  })
})
