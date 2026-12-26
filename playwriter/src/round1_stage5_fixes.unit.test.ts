import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractZip,
  findInstalledChrome,
  installChrome,
  validateChromeVersion,
  validateDownloadUrl,
  validateZipEntryPaths,
} from './browser-install.js'
import { createFileLogger } from './create-logger.js'
import { preparePrivateLogFile } from './utils.js'

interface BuildExtensionBundleModule {
  buildExtensionChildEnv: (baseEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv
  resolvePnpmBuildCommand: (
    env?: NodeJS.ProcessEnv,
    platform?: NodeJS.Platform,
    execPath?: string,
  ) => { command: string; args: string[]; shell: boolean }
}

async function loadBuildExtensionBundleModule(): Promise<BuildExtensionBundleModule> {
  const moduleUrl = pathToFileURL(path.resolve(playwriterDir, 'scripts/build-extension-bundle.ts')).href
  return (await import(/* @vite-ignore */ moduleUrl)) as BuildExtensionBundleModule
}

const execFileAsync = promisify(execFile)
const currentDir = path.dirname(fileURLToPath(import.meta.url))
const playwriterDir = path.resolve(currentDir, '..')
const viteNodeBinary = path.join(
  playwriterDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'vite-node.cmd' : 'vite-node',
)

const tempDirs: string[] = []
const originalDataDir = process.env.BETTER_PLAYWRITER_DATA_DIR

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function getExpectedChromeRelativePath(): string {
  const platform = os.platform()
  const arch = os.arch()
  if (platform === 'darwin') {
    const key = arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
    return `chrome-${key}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`
  }
  if (platform === 'linux') {
    return 'chrome-linux64/chrome'
  }
  return 'chrome-win64/chrome.exe'
}

function getPlatformKeyForTest(): string {
  const platform = os.platform()
  const arch = os.arch()
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64'
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64'
  if (platform === 'linux' && arch === 'x64') return 'linux64'
  return 'win64'
}

function createZipFromDir(sourceDir: string, zipPath: string): void {
  const entries = fs.readdirSync(sourceDir)
  execFileSync('zip', ['-r', '-y', '-q', zipPath, ...entries], { cwd: sourceDir })
}

/** Build a minimal stored ZIP buffer with arbitrary raw entry names (allows crafting traversal entries). */
function buildRawZipBuffer(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    }
    return (c ^ 0xffffffff) >>> 0
  }

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.content)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(0, 8) // stored
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(entry.content.length, 18)
    localHeader.writeUInt32LE(entry.content.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, entry.content)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(entry.content.length, 20)
    centralHeader.writeUInt32LE(entry.content.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + entry.content.length
  }

  const centralDirSize = centralParts.reduce((acc, part) => acc + part.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, ...centralParts, eocd])
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (originalDataDir === undefined) {
    delete process.env.BETTER_PLAYWRITER_DATA_DIR
  } else {
    process.env.BETTER_PLAYWRITER_DATA_DIR = originalDataDir
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('S5-P0-1: browser-install validation & zip-slip protection', () => {
  it('validates Chrome version strings strictly', () => {
    expect(validateChromeVersion('135')).toBe('135')
    expect(validateChromeVersion('135.0.7049.95')).toBe('135.0.7049.95')

    for (const bad of [
      '',
      '../evil',
      '135.0/../../pwn',
      "135'; calc; #",
      '135.0.1.2.3',
      'v135.0.0.1',
      null,
      undefined,
    ]) {
      expect(() => validateChromeVersion(bad)).toThrow(/Invalid Chrome/)
    }
  })

  it('validates Chrome download URLs require https', () => {
    expect(validateDownloadUrl('https://storage.googleapis.com/chrome/chrome.zip')).toBe(
      'https://storage.googleapis.com/chrome/chrome.zip',
    )

    for (const bad of [
      '',
      'http://example.com/chrome.zip',
      'file:///tmp/chrome.zip',
      'javascript:alert(1)',
      'not-a-url',
      null,
    ]) {
      expect(() => validateDownloadUrl(bad)).toThrow()
    }
  })

  it('rejects escaping, rooted, drive-letter, and NUL zip entry paths', () => {
    const dest = makeTempDir('bp-zip-val-')
    expect(() =>
      validateZipEntryPaths(['chrome-mac/app', 'chrome-mac/Contents/Info.plist'], dest),
    ).not.toThrow()

    for (const badEntry of [
      '../escape.txt',
      'sub/../../escape.txt',
      '/etc/passwd',
      '\\Windows\\System32\\evil.dll',
      'C:\\evil.dll',
      'C:evil.dll',
      'sub/file\0.txt',
    ]) {
      expect(() => validateZipEntryPaths([badEntry], dest)).toThrow(/Unsafe zip entry path/)
    }
  })

  it.skipIf(process.platform === 'win32')('rejects zip-slip and escaping symlinks during Unix extraction', () => {
    const work = makeTempDir('bp-zip-extract-')
    const destTraversal = path.join(work, 'dest-traversal')
    const traversalZip = path.join(work, 'traversal.zip')
    fs.writeFileSync(
      traversalZip,
      buildRawZipBuffer([{ name: '../escaped.txt', content: Buffer.from('pwned') }]),
    )
    expect(() => extractZip(traversalZip, destTraversal)).toThrow(/Unsafe zip entry path/)
    expect(fs.existsSync(path.join(work, 'escaped.txt'))).toBe(false)

    // Escaping symlink
    const symlinkSrc = path.join(work, 'sym-src')
    fs.mkdirSync(symlinkSrc, { recursive: true })
    fs.symlinkSync('../../outside-target', path.join(symlinkSrc, 'evil-link'))
    const escapingSymlinkZip = path.join(work, 'escaping-symlink.zip')
    createZipFromDir(symlinkSrc, escapingSymlinkZip)
    expect(() => extractZip(escapingSymlinkZip, path.join(work, 'dest-symlink'))).toThrow(/Unsafe symlink/)

    // Valid internal relative symlink (like macOS .app bundle frameworks)
    const okSrc = path.join(work, 'ok-src')
    fs.mkdirSync(path.join(okSrc, 'bundle/Versions/1'), { recursive: true })
    fs.writeFileSync(path.join(okSrc, 'bundle/Versions/1/lib'), 'ok')
    fs.symlinkSync('1', path.join(okSrc, 'bundle/Versions/Current'))
    const okZip = path.join(work, 'ok-symlink.zip')
    createZipFromDir(okSrc, okZip)
    const okDest = path.join(work, 'dest-ok')
    expect(() => extractZip(okZip, okDest)).not.toThrow()
    expect(fs.readFileSync(path.join(okDest, 'bundle/Versions/Current/lib'), 'utf8')).toBe('ok')
  })
})

describe('S5-P1-1: atomic Chrome staging installation', () => {
  it.skipIf(process.platform === 'win32')('cleans up staging directory and does not poison browsersDir on failed extraction', async () => {
    const dataDir = makeTempDir('bp-install-fail-')
    process.env.BETTER_PLAYWRITER_DATA_DIR = dataDir
    const browsersDir = path.join(dataDir, 'browsers')

    // Serve a valid zip that does NOT contain the expected Chrome binary
    const zipBytes = buildRawZipBuffer([{ name: 'readme.txt', content: Buffer.from('no chrome here') }])
    const platformKey = getPlatformKeyForTest()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('last-known-good-versions')) {
          return new Response(
            JSON.stringify({
              channels: {
                Stable: {
                  version: '135.0.7049.95',
                  downloads: {
                    chrome: [{ platform: platformKey, url: 'https://example.test/chrome.zip' }],
                  },
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response(zipBytes, {
          status: 200,
          headers: { 'content-length': String(zipBytes.length) },
        })
      }),
    )

    await expect(installChrome()).rejects.toThrow(/binary could not be found/)
    expect(findInstalledChrome()).toBeNull()
    expect(fs.readdirSync(browsersDir)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('atomically installs Chrome via staging dir and leaves no staging leftovers', async () => {
    const dataDir = makeTempDir('bp-install-ok-')
    process.env.BETTER_PLAYWRITER_DATA_DIR = dataDir
    const browsersDir = path.join(dataDir, 'browsers')

    const zipBytes = buildRawZipBuffer([
      { name: getExpectedChromeRelativePath(), content: Buffer.from('#!/bin/sh\necho chrome\n') },
    ])
    const platformKey = getPlatformKeyForTest()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('last-known-good-versions')) {
          return new Response(
            JSON.stringify({
              channels: {
                Stable: {
                  version: '135.0.7049.95',
                  downloads: {
                    chrome: [{ platform: platformKey, url: 'https://example.test/chrome.zip' }],
                  },
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response(zipBytes, {
          status: 200,
          headers: { 'content-length': String(zipBytes.length) },
        })
      }),
    )

    const result = await installChrome()
    expect(result.version).toBe('135.0.7049.95')
    expect(fs.existsSync(result.binaryPath)).toBe(true)
    expect(findInstalledChrome()).toBe(result.binaryPath)
    // No .staging-* leftovers
    expect(fs.readdirSync(browsersDir)).toEqual(['chrome-135.0.7049.95'])
  })
})

describe('S5-P1-4: build-extension-bundle env sanitization & Windows pnpm invocation', () => {
  it('strips TESTING, PRODUCTION, PLAYWRITER_* and BETTER_PLAYWRITER_* and sets both dist/welcome vars', async () => {
    const { buildExtensionChildEnv } = await loadBuildExtensionBundleModule()
    const childEnv = buildExtensionChildEnv({
      PATH: '/usr/bin',
      TESTING: '1',
      PRODUCTION: 'true',
      PLAYWRITER_PORT: '19988',
      PLAYWRITER_EXTENSION_DIST: 'custom',
      BETTER_PLAYWRITER_PORT: '19988',
      BETTER_PLAYWRITER_STORE_ID: 'abcdef',
      BETTER_PLAYWRITER_EXTENSION_DIST: 'legacy',
      BETTER_PLAYWRITER_OPEN_WELCOME_PAGE: '1',
      UNRELATED_VAR: 'keep',
    })

    expect(childEnv.PATH).toBe('/usr/bin')
    expect(childEnv.UNRELATED_VAR).toBe('keep')
    expect(childEnv.TESTING).toBeUndefined()
    expect(childEnv.PRODUCTION).toBeUndefined()
    expect(childEnv.PLAYWRITER_PORT).toBeUndefined()
    expect(childEnv.BETTER_PLAYWRITER_PORT).toBeUndefined()
    expect(childEnv.BETTER_PLAYWRITER_STORE_ID).toBeUndefined()
    expect(childEnv.PLAYWRITER_EXTENSION_DIST).toBe('dist-packaged')
    expect(childEnv.BETTER_PLAYWRITER_EXTENSION_DIST).toBe('dist-packaged')
    expect(childEnv.PLAYWRITER_OPEN_WELCOME_PAGE).toBe('0')
    expect(childEnv.BETTER_PLAYWRITER_OPEN_WELCOME_PAGE).toBe('0')
  })

  it('prefers npm_execpath and falls back to shell on win32', async () => {
    const { resolvePnpmBuildCommand } = await loadBuildExtensionBundleModule()
    expect(
      resolvePnpmBuildCommand({ npm_execpath: '/path/to/pnpm.cjs' }, 'win32', '/node/node.exe'),
    ).toEqual({
      command: '/node/node.exe',
      args: ['/path/to/pnpm.cjs', 'build'],
      shell: false,
    })

    expect(resolvePnpmBuildCommand({}, 'win32', '/node/node.exe')).toEqual({
      command: 'pnpm',
      args: ['build'],
      shell: true,
    })

    expect(resolvePnpmBuildCommand({}, 'darwin', '/usr/bin/node')).toEqual({
      command: 'pnpm',
      args: ['build'],
      shell: false,
    })
  })
})

describe('S5-P1-5: createFileLogger Windows EPERM/EBUSY rotation, chmod & flushSync resilience', () => {
  it('skips rotation on EPERM/EBUSY without crashing and continues appending', async () => {
    const dir = makeTempDir('bp-logger-lock-')
    const logPath = path.join(dir, 'relay.log')
    fs.writeFileSync(logPath, 'existing crash line\n')

    const ebusyError = Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw ebusyError
    })

    const logger = createFileLogger({ logFilePath: logPath })
    void logger.log('new line after lock')
    await logger.flush()

    const content = fs.readFileSync(logPath, 'utf8')
    expect(content).toContain('existing crash line')
    expect(content).toContain('new line after lock')
  })

  it('ignores EPERM/ENOSYS/ENOTSUP in preparePrivateLogFile chmodSync', () => {
    const dir = makeTempDir('bp-logger-chmod-')
    const logPath = path.join(dir, 'relay.log')

    for (const code of ['EPERM', 'ENOSYS', 'ENOTSUP']) {
      vi.spyOn(fs, 'chmodSync').mockImplementation(() => {
        throw Object.assign(new Error(`chmod ${code}`), { code })
      })
      expect(() => preparePrivateLogFile(logPath)).not.toThrow()
      vi.restoreAllMocks()
    }
  })

  it('never throws from flushSync on disk/lock errors', () => {
    const dir = makeTempDir('bp-logger-flushsync-')
    const logPath = path.join(dir, 'relay.log')
    const logger = createFileLogger({ logFilePath: logPath })

    vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    })

    void logger.log('fatal crash log')
    expect(() => logger.flushSync()).not.toThrow()
  })
})

describe('S5-P1-6: CLI empty -e / -f exits 1 instead of falling through to startMcp', () => {
  it('exits with code 1 for empty -e "" and whitespace -e "   "', async () => {
    for (const arg of ['', '   ']) {
      try {
        await execFileAsync(viteNodeBinary, ['src/cli.ts', '-e', arg], {
          cwd: playwriterDir,
          timeout: 15000,
        })
        expect.unreachable('should have exited with code 1')
      } catch (error: any) {
        expect(error.code).toBe(1)
        expect(error.killed).toBe(false)
        expect(error.stderr).toContain('-e/--eval requires non-empty code')
      }
    }
  }, 30000)

  it('exits with code 1 for empty -f <file> and empty -f ""', async () => {
    const dir = makeTempDir('bp-cli-empty-file-')
    const emptyFile = path.join(dir, 'empty.js')
    fs.writeFileSync(emptyFile, '   \n\t ')

    try {
      await execFileAsync(viteNodeBinary, ['src/cli.ts', '-f', emptyFile], {
        cwd: playwriterDir,
        timeout: 15000,
      })
      expect.unreachable('should have exited with code 1')
    } catch (error: any) {
      expect(error.code).toBe(1)
      expect(error.killed).toBe(false)
      expect(error.stderr).toContain('File is empty')
    }

    try {
      await execFileAsync(viteNodeBinary, ['src/cli.ts', '-f', ''], {
        cwd: playwriterDir,
        timeout: 15000,
      })
      expect.unreachable('should have exited with code 1')
    } catch (error: any) {
      expect(error.code).toBe(1)
      expect(error.killed).toBe(false)
      expect(error.stderr).toContain('-f/--file requires a file path')
    }
  }, 30000)
})

describe('S5-P1-2 & S5-P1-3: serve graceful shutdown & --replace', () => {
  it.skipIf(process.platform === 'win32')('serve --replace gracefully stops an existing relay and binds cleanly', async () => {
    const port = 19973
    const dataDir = makeTempDir('bp-serve-replace-')
    const env = {
      ...process.env,
      BETTER_PLAYWRITER_PORT: String(port),
      BETTER_PLAYWRITER_DATA_DIR: dataDir,
      BETTER_PLAYWRITER_TOKEN: 'test-replace-token',
    }

    const waitForReady = (child: ReturnType<typeof spawn>) =>
      new Promise<void>((resolve, reject) => {
        let output = ''
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for serve: ${output}`)), 20000)
        child.stdout?.on('data', (chunk) => {
          output += chunk.toString()
          if (output.includes('Press Ctrl+C to stop.')) {
            clearTimeout(timer)
            resolve()
          }
        })
        child.stderr?.on('data', (chunk) => {
          output += chunk.toString()
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`serve exited early with code ${code}: ${output}`))
        })
      })

    const first = spawn(viteNodeBinary, ['src/cli.ts', 'serve', '--host', '127.0.0.1'], {
      cwd: playwriterDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let second: ReturnType<typeof spawn> | undefined

    try {
      await waitForReady(first)

      const firstExitPromise = new Promise<number | null>((resolve) => {
        first.once('exit', (code) => resolve(code))
      })

      second = spawn(viteNodeBinary, ['src/cli.ts', 'serve', '--host', '127.0.0.1', '--replace'], {
        cwd: playwriterDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      await waitForReady(second)
      const firstCode = await firstExitPromise
      expect(firstCode).toBe(0)

      // Verify SIGTERM triggers clean shutdown (exit code 0)
      const secondExitPromise = new Promise<number | null>((resolve) => {
        second!.once('exit', (code) => resolve(code))
      })
      second.kill('SIGTERM')
      const secondCode = await secondExitPromise
      expect(secondCode).toBe(0)
    } finally {
      if (first.exitCode === null) first.kill('SIGKILL')
      if (second && second.exitCode === null) second.kill('SIGKILL')
    }
  }, 45000)
})
