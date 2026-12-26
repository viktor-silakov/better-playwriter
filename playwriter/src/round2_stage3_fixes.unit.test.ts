import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  launch: vi.fn(),
  resizeImageForAgent: vi.fn(),
  requireResolveOverrides: null as Record<string, string> | null,
}))

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>()
  return {
    ...actual,
    createRequire: (filename: string | URL) => {
      const req = actual.createRequire(filename)
      if (!mockState.requireResolveOverrides) {
        return req
      }
      const overrides = mockState.requireResolveOverrides
      const wrappedResolve = ((id: string, options?: any) => {
        if (Object.prototype.hasOwnProperty.call(overrides, id)) {
          return overrides[id]
        }
        return req.resolve(id, options)
      }) as typeof req.resolve
      wrappedResolve.paths = req.resolve.paths.bind(req.resolve)
      return Object.assign((id: string) => req(id), req, { resolve: wrappedResolve })
    },
  }
})

vi.mock('./playwright-import.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./playwright-import.js')>()
  return {
    ...actual,
    getChromium: async () => ({
      connectOverCDP: mockState.connectOverCDP,
      launch: mockState.launch,
      runWithAbortSignal: (_signal: AbortSignal, run: () => unknown) => run(),
    }),
  }
})

vi.mock('./browser-config.js', () => ({
  resolveBrowserExecutablePath: () => '/mock/chrome',
}))

vi.mock('./aria-snapshot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aria-snapshot.js')>()
  return {
    ...actual,
    resizeImageForAgent: (...args: Parameters<typeof actual.resizeImageForAgent>) => {
      if (mockState.resizeImageForAgent.getMockImplementation()) {
        return mockState.resizeImageForAgent(...args)
      }
      return actual.resizeImageForAgent(...args)
    },
  }
})

import { PlaywrightExecutor } from './executor.js'
import {
  closeSharedHeadlessBrowser,
  connectHeadlessBrowser,
  releaseHeadlessContext,
} from './executor/browser-connection.js'
import { createScopedFS } from './scoped-fs.js'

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
    close: async () => {},
  }
  return {
    on: () => {},
    contexts: () => [fakeContext],
    isConnected: () => true,
    close: async () => {},
  }
}

describe('R2-S3-P0-1: ScopedFS component-by-component symlink resolution & rename symlink validation', () => {
  let rootDir: string
  let allowedDir: string
  let outsideDir: string

  beforeEach(() => {
    rootDir = createTempRoot('pw-r2-scoped-')
    allowedDir = path.join(rootDir, 'allowed')
    outsideDir = path.join(rootDir, 'outside')
    fs.mkdirSync(allowedDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('blocks symlink targets containing symlink/../.. (out/../pwned.txt) without lexical collapsing', async () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const subDir = path.join(allowedDir, 'sub')
    fs.mkdirSync(subDir, { recursive: true })

    // Create an allowed symlink inside allowedDir/sub pointing to ".." (which is allowedDir)
    scoped.symlinkSync('..', path.join(subDir, 'out'))

    // Lexically, path.resolve(subDir, 'out/../pwned.txt') === path.join(subDir, 'pwned.txt') (inside allowedDir).
    // Real POSIX resolution walks subDir/out -> allowedDir -> .. -> rootDir -> rootDir/pwned.txt (OUTSIDE allowedDir!).
    expect(() => scoped.symlinkSync('out/../pwned.txt', path.join(subDir, 'escape-sync'))).toThrow(/EPERM/)
    await expect(
      scoped.promises.symlink('out/../pwned.txt', path.join(subDir, 'escape-async')),
    ).rejects.toThrow(/EPERM/)

    // Direct access through uncollapsed out/../pwned.txt must also fail closed
    const uncollapsedDirect = `${subDir}${path.sep}out${path.sep}..${path.sep}pwned.txt`
    expect(() => scoped.assertPathAllowed(uncollapsedDirect)).toThrow(/EPERM/)
    expect(() => scoped.writeFileSync(uncollapsedDirect, 'pwn')).toThrow(/EPERM/)

    // Pre-existing symlink on disk whose target uses out/../pwned.txt must be blocked on access
    const preExisting = path.join(subDir, 'pre-escape')
    fs.symlinkSync('out/../pwned.txt', preExisting)
    expect(() => scoped.assertPathAllowed(preExisting)).toThrow(/EPERM/)
    expect(() => scoped.writeFileSync(preExisting, 'pwn')).toThrow(/EPERM/)
    expect(fs.existsSync(path.join(rootDir, 'pwned.txt'))).toBe(false)
  })

  it('blocks renameSync, rename, and promises.rename when moving a relative symlink escapes allowedDirs', async () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const nestedDir = path.join(allowedDir, 'a', 'b')
    fs.mkdirSync(nestedDir, { recursive: true })
    fs.writeFileSync(path.join(allowedDir, 'a', 'ok.txt'), 'safe')
    fs.writeFileSync(path.join(rootDir, 'ok.txt'), 'outside-secret')

    // Legitimate relative symlink inside allowedDir/a/b -> ../ok.txt (allowedDir/a/ok.txt)
    const relLink = path.join(nestedDir, 'rel-link')
    scoped.symlinkSync('../ok.txt', relLink)

    // Moving it up to allowedDir/moved-link would make ../ok.txt resolve to rootDir/ok.txt (OUTSIDE!)
    const escapedDest = path.join(allowedDir, 'moved-link')
    expect(() => scoped.renameSync(relLink, escapedDest)).toThrow(/EPERM/)
    expect(() => scoped.rename(relLink, escapedDest, () => {})).toThrow(/EPERM/)
    await expect(scoped.promises.rename(relLink, escapedDest)).rejects.toThrow(/EPERM/)
    expect(fs.existsSync(escapedDest)).toBe(false)

    // Same for dangling relative symlink
    const danglingLink = path.join(nestedDir, 'dangling-rel')
    scoped.symlinkSync('../pwned.txt', danglingLink)
    expect(() => scoped.renameSync(danglingLink, path.join(allowedDir, 'moved-dangling'))).toThrow(/EPERM/)

    // Legitimate rename within the same depth (stays inside allowedDir) succeeds
    const safeDest = path.join(nestedDir, 'still-safe-link')
    scoped.renameSync(relLink, safeDest)
    expect(scoped.readFileSync(safeDest, 'utf8')).toBe('safe')
  })

  it('blocks renaming a directory containing a relative symlink (or chained symlinks) that would escape allowedDirs', async () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const srcDir = path.join(allowedDir, 'a', 'b', 'dir')
    fs.mkdirSync(srcDir, { recursive: true })
    fs.writeFileSync(path.join(allowedDir, 'a', 'ok.txt'), 'safe')

    // Relative symlink inside srcDir: ../../ok.txt -> allowedDir/a/ok.txt (allowed before rename)
    scoped.symlinkSync('../../ok.txt', path.join(srcDir, 'rel'))

    // Renaming srcDir to allowedDir/moved-dir would make ../../ok.txt resolve to parent(rootDir)/ok.txt
    const movedDir = path.join(allowedDir, 'moved-dir')
    expect(() => scoped.renameSync(srcDir, movedDir)).toThrow(/EPERM/)
    await expect(scoped.promises.rename(srcDir, movedDir)).rejects.toThrow(/EPERM/)
    expect(fs.existsSync(movedDir)).toBe(false)

    // Chained symlinks inside renamed dir: up -> .. and sneaky -> up/../pwned.txt
    // Before rename at allowedDir/a/b/chain: up -> allowedDir/a/b, sneaky -> allowedDir/a/pwned.txt (allowed!)
    // After rename to allowedDir/moved-chain: up -> allowedDir, sneaky -> rootDir/pwned.txt (OUTSIDE!)
    const chainDir = path.join(allowedDir, 'a', 'b', 'chain')
    fs.mkdirSync(chainDir, { recursive: true })
    scoped.symlinkSync('..', path.join(chainDir, 'up'))
    scoped.symlinkSync('up/../pwned.txt', path.join(chainDir, 'sneaky'))
    expect(() => scoped.renameSync(chainDir, path.join(allowedDir, 'moved-chain'))).toThrow(/EPERM/)

    // Directory rename whose internal relative symlinks remain inside allowedDir succeeds
    const safeDir = path.join(allowedDir, 'a', 'b', 'safe-dir')
    fs.mkdirSync(safeDir, { recursive: true })
    scoped.symlinkSync('../ok.txt', path.join(safeDir, 'rel-in-a'))
    const safeDest = path.join(allowedDir, 'a', 'moved-safe-dir')
    scoped.renameSync(safeDir, safeDest)
    expect(fs.existsSync(path.join(safeDest, 'rel-in-a'))).toBe(true)
  })
})

describe('R2-S3-P0-2, P0-3, P0-4, P1-2: Sandbox dynamic import, resizeImageForAgent, process Proxy, capture TOCTOU', () => {
  let rootDir: string
  let sessionDir: string
  let outsideDir: string
  let executor: PlaywrightExecutor

  beforeEach(() => {
    rootDir = createTempRoot('pw-r2-sandbox-')
    sessionDir = path.join(rootDir, 'session')
    outsideDir = path.join(rootDir, 'outside')
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    mockState.connectOverCDP.mockReset()
    mockState.connectOverCDP.mockResolvedValue(makeFakeBrowser())
    mockState.resizeImageForAgent.mockReset()
    mockState.requireResolveOverrides = null

    executor = new PlaywrightExecutor({
      cdpConfig: { directCdpUrl: 'ws://127.0.0.1:0/mock' },
      cwd: sessionDir,
      logger: { log: () => {}, error: () => {} },
    })
  })

  afterEach(async () => {
    mockState.requireResolveOverrides = null
    await executor.dispose()
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('R2-S3-P0-2: package.json #imports resolving to node:fs, fs, node:fs/promises, node:v8 return sandboxed wrappers', async () => {
    const outsideSecret = path.join(outsideDir, 'secret.txt')
    const insideFile = path.join(sessionDir, 'inside.txt')
    fs.writeFileSync(outsideSecret, 'top-secret')
    fs.writeFileSync(insideFile, 'hello-inside')
    fs.writeFileSync(
      path.join(sessionDir, 'package.json'),
      JSON.stringify({
        name: 'sandbox-test',
        imports: {
          '#rawfs': 'fs',
          '#rawfsp': 'fs/promises',
          '#rawv8': 'v8',
          '#rawcp': 'child_process',
        },
      }),
    )
    // Simulate Node's package.json #imports resolution returning builtin specifiers
    // across both node:-prefixed and bare builtin forms.
    mockState.requireResolveOverrides = {
      '#rawfs': 'node:fs',
      '#rawfs-bare': 'fs',
      '#rawfsp': 'node:fs/promises',
      '#rawfsp-bare': 'fs/promises',
      '#rawv8': 'node:v8',
      '#rawv8-bare': 'v8',
      '#rawcp': 'node:child_process',
    }

    const res = await executor.execute(
      `
      const fsMod = await import('#rawfs');
      const fsBareMod = await import('#rawfs-bare');
      const fspMod = await import('#rawfsp');
      const fspBareMod = await import('#rawfsp-bare');
      const v8Mod = await import('#rawv8');
      const v8BareMod = await import('#rawv8-bare');

      let fsBlocked = false;
      try { fsMod.readFileSync(${JSON.stringify(outsideSecret)}, 'utf8'); } catch (e) { fsBlocked = /EPERM/.test(String(e)); }

      let fsBareBlocked = false;
      try { fsBareMod.readFileSync(${JSON.stringify(outsideSecret)}, 'utf8'); } catch (e) { fsBareBlocked = /EPERM/.test(String(e)); }

      let fspBlocked = false;
      try { await fspMod.readFile(${JSON.stringify(outsideSecret)}, 'utf8'); } catch (e) { fspBlocked = /EPERM/.test(String(e)); }

      let fspBareBlocked = false;
      try { await fspBareMod.readFile(${JSON.stringify(outsideSecret)}, 'utf8'); } catch (e) { fspBareBlocked = /EPERM/.test(String(e)); }

      let cpBlocked = false;
      try { await import('#rawcp'); } catch (e) { cpBlocked = e.name === 'ModuleNotAllowedError'; }

      const insideContent = fsMod.readFileSync(${JSON.stringify(insideFile)}, 'utf8');
      const insideAsync = await fspMod.readFile(${JSON.stringify(insideFile)}, 'utf8');
      const v8HasWriteHeap =
        'writeHeapSnapshot' in v8Mod ||
        'setFlagsFromString' in v8Mod ||
        'writeHeapSnapshot' in v8BareMod ||
        'setFlagsFromString' in v8BareMod;
      const v8HasStats = typeof v8Mod.getHeapStatistics === 'function' && typeof v8BareMod.getHeapStatistics === 'function';

      return { fsBlocked, fsBareBlocked, fspBlocked, fspBareBlocked, cpBlocked, insideContent, insideAsync, v8HasWriteHeap, v8HasStats };
      `,
      { timeout: 5000 },
    )

    expect(res.isError).toBe(false)
    expect(res.text).toContain('fsBlocked: true')
    expect(res.text).toContain('fsBareBlocked: true')
    expect(res.text).toContain('fspBlocked: true')
    expect(res.text).toContain('fspBareBlocked: true')
    expect(res.text).toContain('cpBlocked: true')
    expect(res.text).toContain("insideContent: 'hello-inside'")
    expect(res.text).toContain("insideAsync: 'hello-inside'")
    expect(res.text).toContain('v8HasWriteHeap: false')
    expect(res.text).toContain('v8HasStats: true')
  })

  it('R2-S3-P0-3: resizeImageForAgent validates URL/Buffer/PathLike inputs & outputs and prevents getter TOCTOU', async () => {
    const outsideImg = path.join(outsideDir, 'outside.png')
    const insideImg = path.join(sessionDir, 'inside.png')
    fs.writeFileSync(outsideImg, Buffer.from([1, 2, 3]))
    fs.writeFileSync(insideImg, Buffer.from([1, 2, 3]))

    const capturedCalls: any[] = []
    mockState.resizeImageForAgent.mockImplementation(async (opts: any) => {
      capturedCalls.push({ input: opts.input, output: opts.output })
      return { buffer: Buffer.from('ok'), mimeType: 'image/png', path: opts.output }
    })

    // 1. file:// URL pointing outside for input -> EPERM
    const urlInputRes = await executor.execute(
      `return await resizeImageForAgent({ input: new URL(${JSON.stringify(pathToFileURL(outsideImg).href)}) })`,
      { timeout: 5000 },
    )
    expect(urlInputRes.isError).toBe(true)
    expect(urlInputRes.text).toContain('EPERM')

    // 2. file:// URL pointing outside for output -> EPERM
    const urlOutputRes = await executor.execute(
      `return await resizeImageForAgent({ input: Buffer.from('abc'), output: new URL(${JSON.stringify(pathToFileURL(outsideImg).href)}) })`,
      { timeout: 5000 },
    )
    expect(urlOutputRes.isError).toBe(true)
    expect(urlOutputRes.text).toContain('EPERM')

    // 3. Buffer for output -> TypeError
    const bufOutputRes = await executor.execute(
      `return await resizeImageForAgent({ input: Buffer.from('abc'), output: Buffer.from(${JSON.stringify(outsideImg)}) })`,
      { timeout: 5000 },
    )
    expect(bufOutputRes.isError).toBe(true)
    expect(bufOutputRes.text).toContain('TypeError')

    // 4. Arbitrary PathLike object for input / output -> TypeError
    const objInputRes = await executor.execute(
      `return await resizeImageForAgent({ input: { toString() { return ${JSON.stringify(outsideImg)}; } } })`,
      { timeout: 5000 },
    )
    expect(objInputRes.isError).toBe(true)
    expect(objInputRes.text).toContain('TypeError')

    const objOutputRes = await executor.execute(
      `return await resizeImageForAgent({ input: Buffer.from('abc'), output: { toString() { return ${JSON.stringify(outsideImg)}; } } })`,
      { timeout: 5000 },
    )
    expect(objOutputRes.isError).toBe(true)
    expect(objOutputRes.text).toContain('TypeError')

    expect(capturedCalls).toHaveLength(0)

    // 5. Stateful getter TOCTOU on input and output -> only snapshotted validated values are forwarded
    const toctouRes = await executor.execute(
      `
      let inputReads = 0;
      let outputReads = 0;
      const opts = {
        get input() {
          inputReads += 1;
          return inputReads === 1 ? './inside.png' : ${JSON.stringify(outsideImg)};
        },
        get output() {
          outputReads += 1;
          return outputReads === 1 ? undefined : ${JSON.stringify(outsideImg)};
        },
      };
      await resizeImageForAgent(opts);
      return { inputReads, outputReads };
      `,
      { timeout: 5000 },
    )
    expect(toctouRes.isError).toBe(false)
    expect(capturedCalls).toHaveLength(1)
    expect(capturedCalls[0]).toEqual({
      input: path.resolve(sessionDir, 'inside.png'),
      output: undefined,
    })

    // 6. Valid file:// URL inside sessionDir succeeds and forwards string path
    const validUrlRes = await executor.execute(
      `
      await resizeImageForAgent({
        input: new URL(${JSON.stringify(pathToFileURL(insideImg).href)}),
        output: new URL(${JSON.stringify(pathToFileURL(path.join(sessionDir, 'out.png')).href)}),
      });
      return 'ok';
      `,
      { timeout: 5000 },
    )
    expect(validUrlRes.isError).toBe(false)
    expect(capturedCalls).toHaveLength(2)
    expect(capturedCalls[1]).toEqual({
      input: path.resolve(sessionDir, 'inside.png'),
      output: path.resolve(sessionDir, 'out.png'),
    })
  })

  it('R2-S3-P0-4: blocks Node 22 dangerous process capabilities and hides process.report via get and getOwnPropertyDescriptor', async () => {
    const res = await executor.execute(
      `
      const blockedNames = [
        'execve',
        '_kill',
        'loadEnvFile',
        '_fatalException',
        'setUncaughtExceptionCaptureCallback',
        '_debugProcess',
        '_debugEnd',
        'umask',
        'setuid',
        'seteuid',
        'setgid',
        'setegid',
        'setgroups',
        'initgroups',
      ];
      const failures = [];
      for (const name of blockedNames) {
        let directBlocked = false;
        try { process[name](); } catch (e) { directBlocked = /not allowed in the sandbox/.test(String(e)); }
        if (!directBlocked) failures.push(name + ':direct');

        const desc = Object.getOwnPropertyDescriptor(process, name);
        if (desc) {
          let descBlocked = false;
          try { desc.value(); } catch (e) { descBlocked = /not allowed in the sandbox/.test(String(e)); }
          if (!descBlocked) failures.push(name + ':desc');
        }
      }
      const reportDirect = process.report;
      const reportDesc = Object.getOwnPropertyDescriptor(process, 'report');
      const reportViaDesc = reportDesc ? (reportDesc.get ? reportDesc.get() : reportDesc.value) : undefined;
      return {
        failures,
        reportHidden: reportDirect === undefined && reportViaDesc === undefined,
      };
      `,
      { timeout: 5000 },
    )

    expect(res.isError).toBe(false)
    expect(res.text).toContain('failures: []')
    expect(res.text).toContain('reportHidden: true')
  })

  it('R2-S3-P1-2: snapshots stream.start rtmpUrls and recording.start outputPath to defeat stateful getter TOCTOU', async () => {
    const streamStartSpy = vi.fn().mockResolvedValue({ ok: true })
    ;(executor as any).streamApiPromise = Promise.resolve({
      start: streamStartSpy,
      stop: vi.fn(),
      status: vi.fn(),
      stopAll: vi.fn().mockResolvedValue(undefined),
    })

    const fakePage = { isClosed: () => false } as any
    ;(executor as any).userState.page = fakePage

    // 1. Stateful getter switching from valid rtmp:// to /tmp/pwn.flv on 2nd access
    const rtmpToctouRes = await executor.execute(
      `
      let reads = 0;
      const opts = {
        page: state.page,
        get rtmpUrls() {
          reads += 1;
          return reads === 1 ? ['rtmp://live.example.com/app/key'] : ['/tmp/pwn.flv'];
        },
      };
      await stream.start(opts);
      return reads;
      `,
      { timeout: 5000 },
    )
    expect(rtmpToctouRes.isError).toBe(false)
    expect(streamStartSpy).toHaveBeenCalledTimes(1)
    expect(streamStartSpy.mock.calls[0][0].rtmpUrls).toEqual(['rtmp://live.example.com/app/key'])

    // 2. Stateful getter returning undefined on 1st read and ['/tmp/pwn.flv'] on 2nd read
    const undefToctouRes = await executor.execute(
      `
      let reads = 0;
      const opts = {
        page: state.page,
        get rtmpUrls() {
          reads += 1;
          return reads === 1 ? undefined : ['/tmp/pwn.flv'];
        },
      };
      await stream.start(opts);
      return reads;
      `,
      { timeout: 5000 },
    )
    expect(undefToctouRes.isError).toBe(false)
    expect(streamStartSpy).toHaveBeenCalledTimes(2)
    expect(streamStartSpy.mock.calls[1][0].rtmpUrls).toBeUndefined()

    // 3. Stateful element getter inside rtmpUrls array
    const elemToctouRes = await executor.execute(
      `
      const arr = [];
      let elemReads = 0;
      Object.defineProperty(arr, 0, {
        enumerable: true,
        get() {
          elemReads += 1;
          return elemReads === 1 ? 'rtmps://live.example.com/app/key' : '/tmp/pwn.flv';
        },
      });
      await stream.start({ page: state.page, rtmpUrls: arr });
      return elemReads;
      `,
      { timeout: 5000 },
    )
    expect(elemToctouRes.isError).toBe(false)
    expect(streamStartSpy).toHaveBeenCalledTimes(3)
    expect(streamStartSpy.mock.calls[2][0].rtmpUrls).toEqual(['rtmps://live.example.com/app/key'])

    // 4. Stateful getter on recording.start opts.outputPath
    const recStartSpy = vi.fn().mockResolvedValue({ ok: true })
    const recApi = (executor as any).getRecordingApi()
    recApi.start = recStartSpy
    recApi.cancelAll = vi.fn().mockResolvedValue(undefined)

    const recToctouRes = await executor.execute(
      `
      let reads = 0;
      const opts = {
        page: state.page,
        get outputPath() {
          reads += 1;
          return reads === 1 ? './safe.mp4' : '../outside/pwn.mp4';
        },
      };
      await recording.start(opts);
      return reads;
      `,
      { timeout: 5000 },
    )
    expect(recToctouRes.isError).toBe(false)
    expect(recStartSpy).toHaveBeenCalledTimes(1)
    expect(recStartSpy.mock.calls[0][0].outputPath).toBe(path.resolve(sessionDir, 'safe.mp4'))
  })
})

describe('R2-S3-P1-1: releaseHeadlessContext does not kill shared headless browser while another session is mid-connect', () => {
  afterEach(async () => {
    await closeSharedHeadlessBrowser()
    mockState.launch.mockReset()
  })

  it('keeps shared headless browser alive when session A releases while session B is awaiting newContext()', async () => {
    const closeBrowserSpy = vi.fn().mockResolvedValue(undefined)
    let newContextCall = 0
    let resolveSecondContext!: (ctx: any) => void

    const makeContext = () => ({
      on: vi.fn(),
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    })

    const fakeBrowser = {
      on: vi.fn(),
      isConnected: () => true,
      close: closeBrowserSpy,
      newContext: vi.fn(() => {
        newContextCall += 1
        if (newContextCall === 1) {
          return Promise.resolve(makeContext())
        }
        return new Promise((resolve) => {
          resolveSecondContext = resolve
        })
      }),
    }
    mockState.launch.mockResolvedValue(fakeBrowser)

    const ownerA = { name: 'A' }
    const ownerB = { name: 'B' }
    const logger = { log: () => {}, error: () => {} }

    // Session A connects
    const connA = await connectHeadlessBrowser({ owner: ownerA, setupPageListeners: () => {} })

    // Session B starts connecting and pauses inside browser.newContext()
    const connBPromise = connectHeadlessBrowser({ owner: ownerB, setupPageListeners: () => {} })
    await new Promise((r) => setTimeout(r, 15))

    // Session A releases while Session B is still mid-connect
    await releaseHeadlessContext({ owner: ownerA, context: connA.context, logger })

    // Shared browser MUST NOT be closed while Session B is connecting
    expect(closeBrowserSpy).not.toHaveBeenCalled()

    // Session B completes connect
    resolveSecondContext(makeContext())
    const connB = await connBPromise
    expect(connB.browser).toBe(fakeBrowser)
    expect(closeBrowserSpy).not.toHaveBeenCalled()

    // Now when Session B releases (no owners and no pending connects), shared browser closes
    await releaseHeadlessContext({ owner: ownerB, context: connB.context, logger })
    expect(closeBrowserSpy).toHaveBeenCalledTimes(1)
  })

  it('still closes shared headless browser if the concurrent connecting session fails after session A released', async () => {
    const closeBrowserSpy = vi.fn().mockResolvedValue(undefined)
    let newContextCall = 0
    let rejectSecondContext!: (err: Error) => void

    const makeContext = () => ({
      on: vi.fn(),
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    })

    const fakeBrowser = {
      on: vi.fn(),
      isConnected: () => true,
      close: closeBrowserSpy,
      newContext: vi.fn(() => {
        newContextCall += 1
        if (newContextCall === 1) {
          return Promise.resolve(makeContext())
        }
        return new Promise((_, reject) => {
          rejectSecondContext = reject
        })
      }),
    }
    mockState.launch.mockResolvedValue(fakeBrowser)

    const ownerA = { name: 'A' }
    const ownerB = { name: 'B' }
    const logger = { log: () => {}, error: () => {} }

    const connA = await connectHeadlessBrowser({ owner: ownerA, setupPageListeners: () => {} })
    const connBPromise = connectHeadlessBrowser({ owner: ownerB, setupPageListeners: () => {} })
    await new Promise((r) => setTimeout(r, 15))

    await releaseHeadlessContext({ owner: ownerA, context: connA.context, logger })
    expect(closeBrowserSpy).not.toHaveBeenCalled()

    rejectSecondContext(new Error('newContext failed'))
    await expect(connBPromise).rejects.toThrow('newContext failed')
    expect(closeBrowserSpy).toHaveBeenCalledTimes(1)
  })
})
