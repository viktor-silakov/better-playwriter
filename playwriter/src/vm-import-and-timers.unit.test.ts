import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlaywrightExecutor } from './executor.js'
import { createSafeV8Module, rewriteDynamicImports } from './executor/sandbox.js'
import { createScopedFS } from './scoped-fs.js'

const mockState = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
}))

vi.mock('./playwright-import.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./playwright-import.js')>()),
  getChromium: async () => ({
    connectOverCDP: mockState.connectOverCDP,
    runWithAbortSignal: (_signal: AbortSignal, run: () => unknown) => run(),
  }),
}))

function createTempRoot(prefix: string): string {
  const tempRoot = path.join(process.cwd(), 'tmp')
  fs.mkdirSync(tempRoot, { recursive: true })
  return fs.mkdtempSync(path.join(tempRoot, prefix))
}

function makeFakeBrowser() {
  const fakeContext = {
    on: () => {},
    pages: () => [],
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
  }
  return {
    on: () => {},
    contexts: () => [fakeContext],
    isConnected: () => true,
    close: async () => {},
  }
}

describe('ScopedFS.assertPathAllowed', () => {
  let rootDir: string
  let sessionDir: string
  let outsideDir: string

  beforeEach(() => {
    rootDir = createTempRoot('pw-scoped-assert-')
    sessionDir = path.join(rootDir, 'session')
    outsideDir = path.join(rootDir, 'outside')
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('resolves allowed relative paths and blocks outside paths and escaping symlinks', () => {
    const scopedFs = createScopedFS([sessionDir], sessionDir)
    expect(scopedFs.assertPathAllowed('./helper.mjs')).toBe(path.join(sessionDir, 'helper.mjs'))

    expect(() => scopedFs.assertPathAllowed('../outside/secret.mjs')).toThrow(/EPERM/)
    expect(() => scopedFs.assertPathAllowed('/etc/passwd')).toThrow(/EPERM/)

    const outsideFile = path.join(outsideDir, 'target.mjs')
    fs.writeFileSync(outsideFile, 'export const x = 1\n')
    const escapeLink = path.join(sessionDir, 'escape.mjs')
    fs.symlinkSync(outsideFile, escapeLink)
    expect(() => scopedFs.assertPathAllowed('./escape.mjs')).toThrow(/EPERM/)
  })
})

describe('sandbox helpers', () => {
  it('rewrites dynamic imports via AST while preserving lines and ignoring non-import expressions', () => {
    const source = [
      'const a = obj.import("ignored")',
      'const b = "import(\\"ignored\\")"',
      '// import("ignored")',
      'const c = await import(await import("./nested.mjs"))',
    ].join('\n')

    const rewritten = rewriteDynamicImports(source)
    expect(rewritten.split('\n')).toHaveLength(source.split('\n').length)
    expect(rewritten).toContain('const a = obj.import("ignored")')
    expect(rewritten).toContain('const b = "import(\\"ignored\\")"')
    expect(rewritten).toContain('// import("ignored")')
    expect(rewritten).toContain('const c = await __pwImport(await __pwImport("./nested.mjs"))')

    const broken = 'const x = ('
    expect(rewriteDynamicImports(broken)).toBe(broken)
  })

  it('createSafeV8Module exposes read-only diagnostics and omits mutating/file-writing APIs', () => {
    const safeV8 = createSafeV8Module() as Record<string, unknown>
    expect(Object.isFrozen(safeV8)).toBe(true)
    expect(typeof safeV8.queryObjects).toBe('function')
    expect(typeof safeV8.getHeapStatistics).toBe('function')
    expect(typeof safeV8.getHeapSpaceStatistics).toBe('function')
    expect(typeof safeV8.getHeapCodeStatistics).toBe('function')
    expect(typeof safeV8.cachedDataVersionTag).toBe('function')
    expect(typeof safeV8.serialize).toBe('function')
    expect(typeof safeV8.deserialize).toBe('function')

    expect(safeV8.writeHeapSnapshot).toBeUndefined()
    expect(safeV8.setFlagsFromString).toBeUndefined()
    expect(safeV8.takeCoverage).toBeUndefined()
    expect(safeV8.stopCoverage).toBeUndefined()
  })
})

describe('PlaywrightExecutor VM dynamic import sandboxing and timer cleanup', () => {
  let rootDir: string
  let sessionDir: string
  let outsideDir: string
  let executor: PlaywrightExecutor

  beforeEach(() => {
    rootDir = createTempRoot('pw-vm-unit-')
    sessionDir = path.join(rootDir, 'session')
    outsideDir = path.join(rootDir, 'outside')
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    mockState.connectOverCDP.mockReset()
    mockState.connectOverCDP.mockResolvedValue(makeFakeBrowser())

    executor = new PlaywrightExecutor({
      cdpConfig: { directCdpUrl: 'ws://127.0.0.1:0/mock' },
      cwd: sessionDir,
      logger: { log: () => {}, error: () => {} },
    })
  })

  afterEach(async () => {
    await executor.dispose()
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('blocks disallowed built-ins, data URLs, eval(import), and Function(import)', async () => {
    const blockedSnippets = [
      `await import('node:child_process')`,
      `await import('child_process')`,
      `await import('node:worker_threads')`,
      `await import('data:text/javascript,export default 1')`,
      `await eval('import("node:child_process")')`,
      `await (new Function('return import("node:child_process")'))()`,
    ]

    for (const code of blockedSnippets) {
      const result = await executor.execute(code, { timeout: 5000 })
      expect(result.isError, `Expected failure for: ${code}`).toBe(true)
    }
  })

  it('enforces ScopedFS on dynamic import of node:fs and node:fs/promises', async () => {
    const outsideFile = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(outsideFile, 'top-secret')

    const okResult = await executor.execute(
      `
      const fsMod = await import('node:fs');
      const fspMod = await import('node:fs/promises');
      fsMod.writeFileSync('./sync.txt', 'hello-sync');
      await fspMod.writeFile('./async.txt', 'hello-async');
      return [fsMod.readFileSync('./sync.txt', 'utf8'), await fspMod.readFile('./async.txt', 'utf8')];
      `,
      { timeout: 5000 },
    )
    expect(okResult.isError).toBe(false)
    expect(okResult.text).toContain('hello-sync')
    expect(okResult.text).toContain('hello-async')

    const blockedFs = await executor.execute(
      `const fsMod = await import('node:fs'); return fsMod.readFileSync(${JSON.stringify(outsideFile)}, 'utf8')`,
      { timeout: 5000 },
    )
    expect(blockedFs.isError).toBe(true)
    expect(blockedFs.text).toContain('EPERM')

    const blockedFsp = await executor.execute(
      `const fspMod = await import('node:fs/promises'); return await fspMod.readFile(${JSON.stringify(outsideFile)}, 'utf8')`,
      { timeout: 5000 },
    )
    expect(blockedFsp.isError).toBe(true)
    expect(blockedFsp.text).toContain('EPERM')

    const blockedEtc = await executor.execute(
      `const fspMod = await import('node:fs/promises'); return await fspMod.readFile('/etc/passwd', 'utf8')`,
      { timeout: 5000 },
    )
    expect(blockedEtc.isError).toBe(true)
    expect(blockedEtc.text).toContain('EPERM')
  })

  it('allows relative local helper imports inside cwd and blocks relative imports outside cwd', async () => {
    fs.writeFileSync(path.join(sessionDir, 'local-helper.mjs'), 'export const value = "local-ok"\n')
    fs.writeFileSync(path.join(outsideDir, 'outside-helper.mjs'), 'export const value = "outside-bad"\n')

    const localResult = await executor.execute(
      `const mod = await import('./local-helper.mjs'); return mod.value`,
      { timeout: 5000 },
    )
    expect(localResult.isError).toBe(false)
    expect(localResult.text).toContain('local-ok')

    const outsideResult = await executor.execute(
      `const mod = await import('../outside/outside-helper.mjs'); return mod.value`,
      { timeout: 5000 },
    )
    expect(outsideResult.isError).toBe(true)
    expect(outsideResult.text).toContain('EPERM')

    const outsideFileUrl = pathToFileURL(path.join(outsideDir, 'outside-helper.mjs')).href
    const outsideUrlResult = await executor.execute(
      `const mod = await import(${JSON.stringify(outsideFileUrl)}); return mod.value`,
      { timeout: 5000 },
    )
    expect(outsideUrlResult.isError).toBe(true)
    expect(outsideUrlResult.text).toContain('EPERM')
  })

  it('exposes safe node:v8 diagnostics and omits writeHeapSnapshot across import, require, and getBuiltinModule', async () => {
    const result = await executor.execute(
      `
      const v8Imported = await import('node:v8');
      const v8Required = require('node:v8');
      const v8Builtin = process.getBuiltinModule('node:v8');
      return {
        importHasQueryObjects: typeof v8Imported.queryObjects === 'function',
        importHasWriteHeapSnapshot: v8Imported.writeHeapSnapshot === undefined && v8Imported.default?.writeHeapSnapshot === undefined,
        requireHasWriteHeapSnapshot: v8Required.writeHeapSnapshot === undefined,
        builtinHasWriteHeapSnapshot: v8Builtin.writeHeapSnapshot === undefined,
      };
      `,
      { timeout: 5000 },
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain('importHasQueryObjects: true')
    expect(result.text).toContain('importHasWriteHeapSnapshot: true')
    expect(result.text).toContain('requireHasWriteHeapSnapshot: true')
    expect(result.text).toContain('builtinHasWriteHeapSnapshot: true')
  })

  it('stops setInterval when execute returns, aborts sleep on timeout without hanging setTimeout promises, and clears setTimeout on dispose', async () => {
    const intervalRes = await executor.execute(
      `
      state.intervalTicks = 0;
      setInterval(() => { state.intervalTicks += 1 }, 15);
      return 'armed';
      `,
      { timeout: 5000 },
    )
    expect(intervalRes.isError).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 100))
    const intervalCheck = await executor.execute(`return state.intervalTicks`, { timeout: 5000 })
    expect(intervalCheck.text).toContain('[return value] 0')

    const startedAt = Date.now()
    const timedOut = await executor.execute(
      `
      state.sleepUnwound = false;
      try {
        await sleep(10_000);
      } finally {
        state.sleepUnwound = signal.aborted;
      }
      return 'unreachable';
      `,
      { timeout: 50 },
    )
    const elapsedMs = Date.now() - startedAt
    expect(timedOut.isError).toBe(true)
    expect(elapsedMs).toBeLessThan(2000)

    const afterTimeout = await executor.execute(`return state.sleepUnwound`, { timeout: 5000 })
    expect(afterTimeout.text).toContain('[return value] true')

    let disposedTimerFired = false
    ;(executor as any).userState.onDisposeProbe = () => {
      disposedTimerFired = true
    }
    await executor.execute(`setTimeout(() => state.onDisposeProbe(), 120); return 'scheduled'`, { timeout: 5000 })
    await executor.dispose()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(disposedTimerFired).toBe(false)
  })

  it('keeps un-awaited setTimeout alive when execute succeeds', async () => {
    const okRes = await executor.execute(
      `
      setTimeout(() => { throw new Error('late-warning') }, 25);
      return 'done';
      `,
      { timeout: 5000 },
    )
    expect(okRes.isError).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 80))
    const nextRes = await executor.execute(`return 42`, { timeout: 5000 })
    expect(nextRes.text).toContain('[WARNING from an earlier call] setTimeout callback threw: Error: late-warning')
  })
})
