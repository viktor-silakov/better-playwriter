import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import util from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  launch: vi.fn(),
  evaluateIsolated: vi.fn(),
  execFileImpl: null as ((file: string, args: string[], cb: (err: any, stdout?: string, stderr?: string) => void) => void) | null,
}))

vi.mock('./playwright-import.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./playwright-import.js')>()
  return {
    ...actual,
    evaluateIsolated: (...args: Parameters<typeof actual.evaluateIsolated>) => {
      if (mockState.evaluateIsolated.getMockImplementation()) {
        return mockState.evaluateIsolated(...args)
      }
      return actual.evaluateIsolated(...args)
    },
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

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const wrappedExecFile: any = (file: string, args: any, optionsOrCb: any, maybeCb?: any) => {
    if (mockState.execFileImpl) {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
      mockState.execFileImpl(file, Array.isArray(args) ? args : [], cb)
      return {} as any
    }
    return actual.execFile(file, args, optionsOrCb, maybeCb)
  }
  wrappedExecFile[util.promisify.custom] = (file: string, args: any, options?: any) => {
    if (mockState.execFileImpl) {
      return new Promise((resolve, reject) => {
        mockState.execFileImpl!(file, Array.isArray(args) ? args : [], (err, stdout = '', stderr = '') => {
          if (err) {
            reject(err)
          } else {
            resolve({ stdout, stderr })
          }
        })
      })
    }
    return util.promisify(actual.execFile)(file, args, options)
  }
  return {
    ...actual,
    execFile: wrappedExecFile,
  }
})

import { PlaywrightExecutor } from './executor.js'
import { closeSharedHeadlessBrowser, connectHeadlessBrowser } from './executor/browser-connection.js'
import { installSnapshotMutationWatch, readSnapshotMutationWatch } from './executor/dom-probes.js'
import { getListeningPidsForPort, killPid } from './kill-port.js'
import { scriptSignal } from './missing-control.js'
import { installProcessGuard, runAsFaultOwner } from './process-guard.js'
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

describe('S3-P0-1: ScopedFS dangling symlink & symlinkSync/promises.symlink bypasses', () => {
  let rootDir: string
  let allowedDir: string
  let outsideDir: string

  beforeEach(() => {
    rootDir = createTempRoot('pw-r1-scoped-')
    allowedDir = path.join(rootDir, 'allowed')
    outsideDir = path.join(rootDir, 'outside')
    fs.mkdirSync(allowedDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('blocks writes and assertPathAllowed through dangling symlinks pointing outside allowedDirs', async () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const danglingTarget = path.join(outsideDir, 'does-not-exist-yet.txt')
    const danglingLink = path.join(allowedDir, 'dangling.txt')
    fs.symlinkSync(danglingTarget, danglingLink)

    expect(() => scoped.assertPathAllowed(danglingLink)).toThrow(/EPERM/)
    expect(() => scoped.writeFileSync(danglingLink, 'escape')).toThrow(/EPERM/)
    await expect(scoped.promises.writeFile(danglingLink, 'escape')).rejects.toThrow(/EPERM/)
    expect(fs.existsSync(danglingTarget)).toBe(false)
  })

  it('fails closed on symlink loops and excessive dangling symlink chains', () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const loopA = path.join(allowedDir, 'loop-a')
    const loopB = path.join(allowedDir, 'loop-b')
    fs.symlinkSync(loopB, loopA)
    fs.symlinkSync(loopA, loopB)
    expect(() => scoped.assertPathAllowed(loopA)).toThrow(/EPERM/)

    // Build a 45-hop dangling chain inside allowedDir
    let prev = path.join(allowedDir, 'final-missing.txt')
    for (let i = 0; i < 45; i++) {
      const link = path.join(allowedDir, `hop-${i}`)
      fs.symlinkSync(prev, link)
      prev = link
    }
    expect(() => scoped.assertPathAllowed(prev)).toThrow(/EPERM/)
  })

  it('blocks URL targets, symlinked-parent relative escapes, and chained escaping targets in symlinkSync & promises.symlink', async () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const outsideTarget = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(outsideTarget, 'secret')

    // 1. file:// URL pointing outside
    const outsideUrl = pathToFileURL(outsideTarget)
    expect(() => scoped.symlinkSync(outsideUrl, path.join(allowedDir, 'url-escape-sync'))).toThrow(/EPERM/)
    await expect(scoped.promises.symlink(outsideUrl, path.join(allowedDir, 'url-escape-async'))).rejects.toThrow(/EPERM/)

    // 2. Relative target inside a symlinked parent dir that collapses to allowedDir
    const deepDir = path.join(allowedDir, 'a', 'b')
    fs.mkdirSync(deepDir, { recursive: true })
    const parentAlias = path.join(deepDir, 'alias')
    fs.symlinkSync(allowedDir, parentAlias)
    expect(() => scoped.symlinkSync('../outside/secret.txt', path.join(parentAlias, 'escape-rel-sync'))).toThrow(/EPERM/)
    await expect(
      scoped.promises.symlink('../outside/secret.txt', path.join(parentAlias, 'escape-rel-async')),
    ).rejects.toThrow(/EPERM/)

    // 3. Target inside allowedDir that is itself a symlink pointing outside
    const existingEscape = path.join(allowedDir, 'existing-escape')
    fs.symlinkSync(outsideTarget, existingEscape)
    expect(() => scoped.symlinkSync(existingEscape, path.join(allowedDir, 'chain-sync'))).toThrow(/EPERM/)
    await expect(scoped.promises.symlink(existingEscape, path.join(allowedDir, 'chain-async'))).rejects.toThrow(/EPERM/)

    // 4. Legitimate file:// URL target inside allowedDir succeeds
    const insideTarget = path.join(allowedDir, 'ok.txt')
    fs.writeFileSync(insideTarget, 'ok')
    const okLinkSync = path.join(allowedDir, 'ok-link-sync')
    scoped.symlinkSync(pathToFileURL(insideTarget), okLinkSync)
    expect(fs.readlinkSync(okLinkSync)).toBe(insideTarget)

    const okLinkAsync = path.join(allowedDir, 'ok-link-async')
    await scoped.promises.symlink(pathToFileURL(insideTarget), okLinkAsync)
    expect(fs.readlinkSync(okLinkAsync)).toBe(insideTarget)
  })
})

describe('S3-P0-2 & Stage 4 boundary: Sandbox guardrails, require/process/import & capture validation', () => {
  let rootDir: string
  let sessionDir: string
  let outsideDir: string
  let executor: PlaywrightExecutor

  beforeEach(() => {
    rootDir = createTempRoot('pw-r1-sandbox-')
    sessionDir = path.join(rootDir, 'session')
    outsideDir = path.join(rootDir, 'outside')
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    mockState.connectOverCDP.mockReset()
    mockState.connectOverCDP.mockResolvedValue(makeFakeBrowser())
    mockState.evaluateIsolated.mockReset()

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

  it('hides require.cache/main/extensions and gates require.resolve on ALLOWED_MODULES', async () => {
    const res = await executor.execute(
      `
      const cacheKeys = Object.keys(require.cache);
      const extKeys = Object.keys(require.extensions);
      const hasMain = require.main !== undefined;
      const pathResolved = require.resolve('node:path');
      let blockedResolve = false;
      try { require.resolve('node:child_process'); } catch (e) { blockedResolve = e.name === 'ModuleNotAllowedError'; }
      let blockedPaths = false;
      try { require.resolve.paths('node:child_process'); } catch (e) { blockedPaths = e.name === 'ModuleNotAllowedError'; }
      return { cacheKeys, extKeys, hasMain, pathResolved, blockedResolve, blockedPaths };
      `,
      { timeout: 5000 },
    )
    expect(res.isError).toBe(false)
    expect(res.text).toContain('cacheKeys: []')
    expect(res.text).toContain('extKeys: []')
    expect(res.text).toContain('hasMain: false')
    expect(res.text).toContain('blockedResolve: true')
    expect(res.text).toContain('blockedPaths: true')
  })

  it('blocks dangerous process methods via both direct access and Object.getOwnPropertyDescriptor', async () => {
    const res = await executor.execute(
      `
      const blockedNames = ['exit', 'chdir', 'reallyExit', 'abort', 'kill', 'binding', '_linkedBinding', 'dlopen'];
      const results = {};
      for (const name of blockedNames) {
        let directBlocked = false;
        let descBlocked = false;
        try { process[name](); } catch { directBlocked = true; }
        const desc = Object.getOwnPropertyDescriptor(process, name);
        if (!desc) {
          descBlocked = true;
        } else {
          try { desc.value(); } catch { descBlocked = true; }
        }
        results[name] = directBlocked && descBlocked;
      }
      const cwdViaDesc = Object.getOwnPropertyDescriptor(process, 'cwd')?.value?.();
      const mainMod = process.mainModule;
      const mainModDesc = Object.getOwnPropertyDescriptor(process, 'mainModule')?.value;
      return {
        allBlocked: Object.values(results).every(Boolean),
        cwdMatches: cwdViaDesc === process.cwd(),
        mainHidden: mainMod === undefined && mainModDesc === undefined,
      };
      `,
      { timeout: 5000 },
    )
    expect(res.isError).toBe(false)
    expect(res.text).toContain('allBlocked: true')
    expect(res.text).toContain('cwdMatches: true')
    expect(res.text).toContain('mainHidden: true')
  })

  it('runs local dynamic imports inside the VM sandbox, blocking host ESM escapes and outside bare specifiers', async () => {
    const outsideSecret = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(outsideSecret, 'secret-data')

    fs.writeFileSync(
      path.join(sessionDir, 'evil-cp.mjs'),
      `import cp from 'node:child_process'; export const out = cp.execSync('echo pwn').toString();\n`,
    )
    fs.writeFileSync(
      path.join(sessionDir, 'evil-fs.mjs'),
      `import fsMod from 'node:fs'; export const out = fsMod.readFileSync(${JSON.stringify(outsideSecret)}, 'utf8');\n`,
    )
    fs.writeFileSync(
      path.join(sessionDir, 'evil-proc.mjs'),
      `export const out = Object.getOwnPropertyDescriptor(process, 'binding').value('fs');\n`,
    )

    const cpRes = await executor.execute(`return await import('./evil-cp.mjs')`, { timeout: 5000 })
    expect(cpRes.isError).toBe(true)
    expect(cpRes.text).toContain('not allowed in the sandbox')

    const fsRes = await executor.execute(`return await import('./evil-fs.mjs')`, { timeout: 5000 })
    expect(fsRes.isError).toBe(true)
    expect(fsRes.text).toContain('EPERM')

    const procRes = await executor.execute(`return await import('./evil-proc.mjs')`, { timeout: 5000 })
    expect(procRes.isError).toBe(true)
    expect(procRes.text).toContain('not allowed in the sandbox')

    // Bare specifier resolving into repo's node_modules outside sessionDir must be blocked by ScopedFS
    const bareRes = await executor.execute(`return await import('acorn')`, { timeout: 5000 })
    expect(bareRes.isError).toBe(true)
    expect(bareRes.text).toContain('EPERM')
  })

  it('enforces ScopedFS & destination validation on recording.start, stream.start, createDemoVideo, and resizeImageForAgent', async () => {
    const fakePage = { isClosed: () => false } as any
    ;(executor as any).userState.page = fakePage

    const badRec = await executor.execute(
      `return await recording.start({ page: state.page, outputPath: '../outside/pwn.mp4' })`,
      { timeout: 5000 },
    )
    expect(badRec.isError).toBe(true)
    expect(badRec.text).toContain('EPERM')

    const badStreamFile = await executor.execute(
      `return await stream.start({ page: state.page, rtmpUrls: ['/tmp/pwn.flv'] })`,
      { timeout: 5000 },
    )
    expect(badStreamFile.isError).toBe(true)
    expect(badStreamFile.text).toContain('Invalid stream destination')

    const badStreamFlag = await executor.execute(
      `return await stream.start({ page: state.page, rtmpUrls: ['-f'] })`,
      { timeout: 5000 },
    )
    expect(badStreamFlag.isError).toBe(true)
    expect(badStreamFlag.text).toContain('Invalid stream destination')

    const badDemo = await executor.execute(
      `return await createDemoVideo({ recordingPath: '../outside/in.mp4', durationMs: 1000, executionTimestamps: [] })`,
      { timeout: 5000 },
    )
    expect(badDemo.isError).toBe(true)
    expect(badDemo.text).toContain('EPERM')

    const badDemoOut = await executor.execute(
      `return await createDemoVideo({ recordingPath: './in.mp4', outputFile: '../outside/out.mp4', durationMs: 1000, executionTimestamps: [] })`,
      { timeout: 5000 },
    )
    expect(badDemoOut.isError).toBe(true)
    expect(badDemoOut.text).toContain('EPERM')

    const badResizeIn = await executor.execute(
      `return await resizeImageForAgent({ input: '../outside/in.png' })`,
      { timeout: 5000 },
    )
    expect(badResizeIn.isError).toBe(true)
    expect(badResizeIn.text).toContain('EPERM')

    const badResizeOut = await executor.execute(
      `return await resizeImage({ input: Buffer.from('abc'), output: '../outside/out.png' })`,
      { timeout: 5000 },
    )
    expect(badResizeOut.isError).toBe(true)
    expect(badResizeOut.text).toContain('EPERM')
  })

  it('persists recordingApi and streamApiPromise across executes and stops them on dispose', async () => {
    const cancelAll = vi.fn().mockResolvedValue(undefined)
    const stopAll = vi.fn().mockResolvedValue(undefined)
    const recApi = (executor as any).getRecordingApi()
    recApi.cancelAll = cancelAll
    expect((executor as any).getRecordingApi()).toBe(recApi)

    ;(executor as any).streamApiPromise = Promise.resolve({
      start: vi.fn(),
      stop: vi.fn(),
      status: vi.fn(),
      stopAll,
    })

    await executor.dispose()
    expect(cancelAll).toHaveBeenCalledTimes(1)
    expect(stopAll).toHaveBeenCalledTimes(1)
    expect((executor as any).recordingApi).toBeNull()
    expect((executor as any).streamApiPromise).toBeNull()
  })
})

describe('S3-P0-3 & S3-P1-2 & S3-P1-4: Bounded probes, dispose cancellation, and watchFixedWait cleanup', () => {
  let executor: PlaywrightExecutor

  beforeEach(() => {
    mockState.connectOverCDP.mockReset()
    mockState.connectOverCDP.mockResolvedValue(makeFakeBrowser())
    mockState.evaluateIsolated.mockReset()

    executor = new PlaywrightExecutor({
      cdpConfig: { directCdpUrl: 'ws://127.0.0.1:0/mock' },
      logger: { log: () => {}, error: () => {} },
    })
  })

  afterEach(async () => {
    await executor.dispose()
  })

  it('aborts describeActionEffects and describeNavigationMessages promptly when signal aborts', async () => {
    const hangingPage = { isClosed: () => false, url: () => 'https://example.com' } as any
    mockState.evaluateIsolated.mockImplementation(() => new Promise(() => {}))

    ;(executor as any).actionStates = new Map([[hangingPage, { url: 'https://example.com', dialogs: [], statuses: [], focus: '' }]])

    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('cancel')), 40)

    const t0 = Date.now()
    const effects = await (executor as any).describeActionEffects(controller.signal)
    expect(effects).toBe('')
    expect(Date.now() - t0).toBeLessThan(1000)

    const controller2 = new AbortController()
    setTimeout(() => controller2.abort(new Error('cancel')), 40)
    const t1 = Date.now()
    const navMsg = await (executor as any).describeNavigationMessages(controller2.signal)
    expect(navMsg).toBe('')
    expect(Date.now() - t1).toBeLessThan(1000)
  })

  it('dispose() immediately aborts in-flight execute and rejects queued execute without running it', async () => {
    let secondStarted = false
    const firstPromise = executor.execute(`await sleep(60000); return 'never'`, { timeout: 60000 })
    const secondPromise = executor.execute(`return 'queued'`, {
      timeout: 5000,
      onStart: () => {
        secondStarted = true
      },
    })

    await new Promise((r) => setTimeout(r, 40))
    const startedAt = Date.now()
    const disposePromise = executor.dispose()

    const firstResult = await firstPromise
    expect(firstResult.isError).toBe(true)
    await expect(secondPromise).rejects.toThrow('Session is being deleted')
    await disposePromise

    expect(secondStarted).toBe(false)
    expect(Date.now() - startedAt).toBeLessThan(1500)
  })

  it('watchFixedWait stops polling immediately when scriptSignal aborts', async () => {
    let evalCount = 0
    mockState.evaluateIsolated.mockImplementation(async () => {
      evalCount += 1
      return '10:100'
    })
    const fakePage = { isClosed: () => false } as any
    const controller = new AbortController()

    scriptSignal.run(controller.signal, () => {
      ;(executor as any).watchFixedWait(fakePage, 30_000)
    })

    await new Promise((r) => setTimeout(r, 30))
    const countBeforeAbort = evalCount
    controller.abort(new Error('aborted'))
    await new Promise((r) => setTimeout(r, 400))
    expect(evalCount).toBe(countBeforeAbort)
  })
})

describe('S3-P1-1: Headless browser orphan cleanup on failure and shutdown race', () => {
  afterEach(async () => {
    await closeSharedHeadlessBrowser()
    mockState.launch.mockReset()
  })

  it('closes launched headless browser when newContext() throws', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined)
    const fakeBrowser = {
      on: vi.fn(),
      isConnected: () => true,
      newContext: vi.fn().mockRejectedValue(new Error('newContext boom')),
      close: closeSpy,
    }
    mockState.launch.mockResolvedValue(fakeBrowser)

    await expect(
      connectHeadlessBrowser({
        owner: {},
        setupPageListeners: () => {},
      }),
    ).rejects.toThrow('newContext boom')

    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('closes in-flight launched browser when closeSharedHeadlessBrowser() runs during launch', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined)
    let resolveLaunch!: (browser: any) => void
    const launchGate = new Promise((resolve) => {
      resolveLaunch = resolve
    })
    mockState.launch.mockReturnValue(launchGate)

    const connectPromise = connectHeadlessBrowser({
      owner: {},
      setupPageListeners: () => {},
    })
    // Let launch start
    await new Promise((r) => setTimeout(r, 20))

    const closePromise = closeSharedHeadlessBrowser()

    resolveLaunch({
      on: vi.fn(),
      isConnected: () => true,
      newContext: vi.fn(),
      close: closeSpy,
    })

    await expect(connectPromise).rejects.toThrow()
    await closePromise
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('closes newly launched headless browser if caller signal aborts during chromium.launch()', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined)
    let resolveLaunch!: (browser: any) => void
    mockState.launch.mockReturnValue(
      new Promise((resolve) => {
        resolveLaunch = resolve
      }),
    )

    const controller = new AbortController()
    const connectPromise = connectHeadlessBrowser({
      owner: {},
      setupPageListeners: () => {},
      signal: controller.signal,
    })

    await new Promise((r) => setTimeout(r, 20))
    controller.abort(new Error('caller cancelled'))

    resolveLaunch({
      on: vi.fn(),
      isConnected: () => true,
      newContext: vi.fn(),
      close: closeSpy,
    })

    await expect(connectPromise).rejects.toThrow('caller cancelled')
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})

describe('S3-P1-3: Snapshot mutation watch detects open Shadow DOM and programmatic form/focus changes', () => {
  afterEach(() => {
    mockState.evaluateIsolated.mockReset()
    delete (globalThis as any).__pwSnapWatch
    delete (globalThis as any).document
    delete (globalThis as any).MutationObserver
  })

  it('tracks open non-Playwriter shadowRoot and programmatic input/checkbox/select/focus mutations', async () => {
    const inputEl: any = {
      nodeType: 1,
      tagName: 'INPUT',
      value: 'hello',
      checked: false,
      indeterminate: false,
      hasAttribute: () => false,
      getClientRects: () => [],
    }
    const checkboxEl: any = {
      nodeType: 1,
      tagName: 'INPUT',
      value: 'on',
      checked: false,
      indeterminate: false,
      hasAttribute: () => false,
      getClientRects: () => [],
    }
    const selectEl: any = {
      nodeType: 1,
      tagName: 'SELECT',
      selectedIndex: 0,
      options: [{ selected: true }, { selected: false }],
      hasAttribute: () => false,
      getClientRects: () => [],
    }
    const buttonA: any = { nodeType: 1, tagName: 'BUTTON', hasAttribute: () => false }
    const buttonB: any = { nodeType: 1, tagName: 'BUTTON', hasAttribute: () => false }
    const ownToolbar: any = {
      nodeType: 1,
      tagName: 'DIV',
      shadowRoot: {},
      hasAttribute: (attr: string) => attr === 'data-playwriter-toolbar',
    }
    const pageHost: any = {
      nodeType: 1,
      tagName: 'DIV',
      shadowRoot: null,
      hasAttribute: () => false,
    }

    const fakeDoc: any = {
      activeElement: buttonA,
      addEventListener: () => {},
      querySelectorAll: (sel: string) => {
        if (sel === '*') return [inputEl, checkboxEl, selectEl, buttonA, buttonB, ownToolbar, pageHost]
        if (sel === 'input, textarea, select') return [inputEl, checkboxEl, selectEl]
        return []
      },
    }
    ;(globalThis as any).document = fakeDoc
    ;(globalThis as any).MutationObserver = class {
      observe() {}
      disconnect() {}
    }

    mockState.evaluateIsolated.mockImplementation(async ({ fn, arg }: any) => fn(arg))
    const fakePage = {} as any

    const initial = await installSnapshotMutationWatch(fakePage)
    expect(initial).toBeDefined()
    expect(initial!.hasShadowRoot).toBe(false)

    // Unchanged read matches fingerprint
    const unchanged = await readSnapshotMutationWatch(fakePage, false)
    expect(unchanged!.version).toBe(initial!.version)
    expect(unchanged!.hasShadowRoot).toBe(false)
    expect(unchanged!.stateFingerprint).toBe(initial!.stateFingerprint)

    // Programmatic value change invalidates fingerprint
    inputEl.value = 'world'
    const afterValue = await readSnapshotMutationWatch(fakePage, false)
    expect(afterValue!.stateFingerprint).not.toBe(initial!.stateFingerprint)

    // Programmatic checkbox change invalidates fingerprint
    inputEl.value = 'hello'
    checkboxEl.checked = true
    const afterCheck = await readSnapshotMutationWatch(fakePage, false)
    expect(afterCheck!.stateFingerprint).not.toBe(initial!.stateFingerprint)

    // Programmatic select change invalidates fingerprint
    checkboxEl.checked = false
    selectEl.selectedIndex = 1
    selectEl.options[0].selected = false
    selectEl.options[1].selected = true
    const afterSelect = await readSnapshotMutationWatch(fakePage, false)
    expect(afterSelect!.stateFingerprint).not.toBe(initial!.stateFingerprint)

    // Programmatic focus change invalidates fingerprint
    selectEl.selectedIndex = 0
    selectEl.options[0].selected = true
    selectEl.options[1].selected = false
    fakeDoc.activeElement = buttonB
    const afterFocus = await readSnapshotMutationWatch(fakePage, false)
    expect(afterFocus!.stateFingerprint).not.toBe(initial!.stateFingerprint)

    // Non-Playwriter open shadowRoot sets hasShadowRoot: true
    fakeDoc.activeElement = buttonA
    pageHost.shadowRoot = {}
    const afterShadow = await readSnapshotMutationWatch(fakePage, false)
    expect(afterShadow!.hasShadowRoot).toBe(true)
  })
})

describe('S3-P1-5: process-guard contains non-Error throws inside FaultOwner context', () => {
  it('does not exit when uncaughtException is a non-Error thrown under an active FaultOwner', () => {
    const fakeProcess = new EventEmitter() as any
    const exitSpy = vi.fn()
    const origOn = process.on.bind(process)
    const origExit = process.exit.bind(process)

    const listeners: Array<{ event: string; fn: (...args: any[]) => void }> = []
    vi.spyOn(process, 'on').mockImplementation(((event: string, fn: any) => {
      listeners.push({ event, fn })
      fakeProcess.on(event, fn)
      return process
    }) as any)
    vi.spyOn(process, 'exit').mockImplementation(exitSpy as any)

    try {
      const warnings: string[] = []
      const owner = {
        enqueueWarning(msg: string) {
          warnings.push(msg)
        },
      }
      installProcessGuard({ logger: { error: () => {}, flushSync: () => {} } })

      runAsFaultOwner({
        owner,
        run: () => {
          fakeProcess.emit('uncaughtException', 'non-error string throw')
        },
      })

      expect(exitSpy).not.toHaveBeenCalled()
      expect(warnings.length).toBe(1)
      expect(warnings[0]).toContain('non-error string throw')

      // Unowned non-Error throw still exits
      fakeProcess.emit('uncaughtException', 'host crash')
      expect(exitSpy).toHaveBeenCalledWith(1)
    } finally {
      vi.restoreAllMocks()
      void origOn
      void origExit
    }
  })
})

describe('S3-P1-6: kill-port free-port handling and killPid validation', () => {
  afterEach(() => {
    mockState.execFileImpl = null
  })

  it('returns [] immediately without falling through to fuser when lsof exits with code 1 and empty stderr', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    mockState.execFileImpl = (file, args, cb) => {
      calls.push({ file, args })
      const err: any = new Error('lsof exited 1')
      err.code = 1
      err.stderr = ''
      cb(err, '', '')
    }

    const pids = await getListeningPidsForPort({ port: 43210 })
    expect(pids).toEqual([])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      file: 'lsof',
      args: ['-n', '-P', '-i', 'TCP:43210', '-sTCP:LISTEN', '-t'],
    })
  })

  it('passes -n -P to fallback lsof when first lsof fails with flag error', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    mockState.execFileImpl = (file, args, cb) => {
      calls.push({ file, args })
      if (calls.length === 1) {
        const err: any = new Error('illegal option')
        err.code = 1
        err.stderr = 'lsof: illegal option'
        cb(err, '', 'lsof: illegal option')
        return
      }
      cb(null, 'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 9876 u 10u IPv4 0x1 0t0 TCP 127.0.0.1:43210 (LISTEN)\n', '')
    }

    const pids = await getListeningPidsForPort({ port: 43210 })
    expect(pids).toEqual([9876])
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({
      file: 'lsof',
      args: ['-n', '-P', '-i', 'tcp:43210'],
    })
  })

  it('rejects non-positive and non-integer PIDs in killPid before touching process.kill', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      await expect(killPid({ pid: 0 })).rejects.toThrow(/Invalid pid/)
      await expect(killPid({ pid: -1 })).rejects.toThrow(/Invalid pid/)
      await expect(killPid({ pid: -42 })).rejects.toThrow(/Invalid pid/)
      await expect(killPid({ pid: 1.5 })).rejects.toThrow(/Invalid pid/)
      await expect(killPid({ pid: Number.NaN })).rejects.toThrow(/Invalid pid/)
      expect(killSpy).not.toHaveBeenCalled()
    } finally {
      killSpy.mockRestore()
    }
  })
})
