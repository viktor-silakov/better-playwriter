import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  launch: vi.fn(),
}))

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

import { PlaywrightExecutor } from './executor.js'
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

describe('R3-S3-P0-1: stream.start rejects non-Array iterables and ignores custom .map', () => {
  let rootDir: string
  let sessionDir: string
  let executor: PlaywrightExecutor
  let streamStartSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    rootDir = createTempRoot('pw-r3-stream-')
    sessionDir = path.join(rootDir, 'session')
    fs.mkdirSync(sessionDir, { recursive: true })

    mockState.connectOverCDP.mockReset()
    mockState.connectOverCDP.mockResolvedValue(makeFakeBrowser())

    executor = new PlaywrightExecutor({
      cdpConfig: { directCdpUrl: 'ws://127.0.0.1:0/mock' },
      cwd: sessionDir,
      logger: { log: () => {}, error: () => {} },
    })

    streamStartSpy = vi.fn().mockResolvedValue({ ok: true })
    ;(executor as any).streamApiPromise = Promise.resolve({
      start: streamStartSpy,
      stop: vi.fn(),
      status: vi.fn(),
      stopAll: vi.fn().mockResolvedValue(undefined),
    })
    ;(executor as any).userState.page = { isClosed: () => false } as any
  })

  afterEach(async () => {
    await executor.dispose()
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('rejects Set, custom iterable objects, strings, null, and empty arrays with TypeError', async () => {
    const payloads = [
      `new Set(['/tmp/pwn.flv'])`,
      `{ length: 1, 0: '/tmp/pwn.flv', [Symbol.iterator]: function* () { yield '/tmp/pwn.flv'; } }`,
      `'/tmp/pwn.flv'`,
      `null`,
      `[]`,
    ]

    for (const expr of payloads) {
      const res = await executor.execute(
        `return await stream.start({ page: state.page, rtmpUrls: ${expr} })`,
        { timeout: 5000 },
      )
      expect(res.isError, `Expected TypeError for rtmpUrls=${expr}`).toBe(true)
      expect(res.text).toContain('rtmpUrls must be a non-empty array of strings')
    }

    expect(streamStartSpy).not.toHaveBeenCalled()
  })

  it('snapshots Array elements by index without calling custom .map()', async () => {
    // 1. Valid element + evil .map returning malicious destination / non-array iterable
    const evilMapValidElem = await executor.execute(
      `
      let mapCalled = false;
      const arr = ['rtmp://live.example.com/app/key'];
      arr.map = () => {
        mapCalled = true;
        return { length: 1, [Symbol.iterator]: function* () { yield '/tmp/pwn.flv'; } };
      };
      await stream.start({ page: state.page, rtmpUrls: arr });
      return mapCalled;
      `,
      { timeout: 5000 },
    )
    expect(evilMapValidElem.isError).toBe(false)
    expect(evilMapValidElem.text).toContain('[return value] false')
    expect(streamStartSpy).toHaveBeenCalledTimes(1)
    expect(streamStartSpy.mock.calls[0][0].rtmpUrls).toEqual(['rtmp://live.example.com/app/key'])

    // 2. Malicious element + evil .map returning a valid destination must still be rejected
    const evilMapBadElem = await executor.execute(
      `
      const arr = ['/tmp/pwn.flv'];
      arr.map = () => ['rtmp://live.example.com/app/key'];
      await stream.start({ page: state.page, rtmpUrls: arr });
      `,
      { timeout: 5000 },
    )
    expect(evilMapBadElem.isError).toBe(true)
    expect(evilMapBadElem.text).toContain('Invalid stream destination')
    expect(streamStartSpy).toHaveBeenCalledTimes(1)
  })
})

describe('R3-S3-P0-2: vmContextObj.process strict allowlist facade', () => {
  let rootDir: string
  let sessionDir: string
  let executor: PlaywrightExecutor

  beforeEach(() => {
    rootDir = createTempRoot('pw-r3-process-')
    sessionDir = path.join(rootDir, 'session')
    fs.mkdirSync(sessionDir, { recursive: true })

    mockState.connectOverCDP.mockReset()
    mockState.connectOverCDP.mockResolvedValue(makeFakeBrowser())

    executor = new PlaywrightExecutor({
      cdpConfig: { directCdpUrl: 'ws://127.0.0.1:0/mock' },
      cwd: sessionDir,
      logger: { log: () => {}, error: () => {} },
    })
  })

  afterEach(async () => {
    delete (process as any).__r3HostSentinel
    await executor.dispose()
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('blocks EventEmitter and internal process methods via both direct access and getOwnPropertyDescriptor', async () => {
    const res = await executor.execute(
      `
      const blocked = [
        'emit',
        'on',
        'once',
        'off',
        'addListener',
        'removeListener',
        'removeAllListeners',
        'prependListener',
        'prependOnceListener',
        'listeners',
        'rawListeners',
        '_getActiveHandles',
        '_getActiveRequests',
        '_tickCallback',
        '_rawDebug',
        'openStdin',
        'ref',
        'unref',
        'setSourceMapsEnabled',
      ];
      const failures = [];
      for (const name of blocked) {
        let directOk = false;
        try {
          if (name === 'emit') process.emit('SIGTERM');
          else if (name === 'removeAllListeners') process.removeAllListeners('uncaughtException');
          else process[name]();
        } catch (e) {
          directOk = /not allowed in the sandbox/.test(String(e));
        }
        if (!directOk) failures.push(name + ':direct');

        const desc = Object.getOwnPropertyDescriptor(process, name);
        let descOk = false;
        if (desc && typeof desc.value === 'function') {
          try { desc.value(); } catch (e) { descOk = /not allowed in the sandbox/.test(String(e)); }
        }
        if (!descOk) failures.push(name + ':desc');
      }
      return { failures };
      `,
      { timeout: 5000 },
    )
    expect(res.isError).toBe(false)
    expect(res.text).toContain('failures: []')
  })

  it('blocks mutations to process and process.env, and never passes through unknown host properties', async () => {
    const prevExitCode = process.exitCode
    const prevEnvKey = process.env.__R3_SANDBOX_ENV_TEST
    ;(process as any).__r3HostSentinel = 'host-secret-value'

    try {
      const res = await executor.execute(
        `
        // Sloppy mode mutation attempts must fail silently without mutating host
        process.exitCode = 1;
        const deleteExitResult = delete process.exit;
        process.env.__R3_SANDBOX_ENV_TEST = 'mutated';

        // Strict mode mutation attempts must throw TypeError
        let strictSetThrew = false;
        try {
          (() => { 'use strict'; process.exitCode = 1; })();
        } catch (e) {
          strictSetThrew = e instanceof TypeError;
        }

        let strictDeleteThrew = false;
        try {
          (() => { 'use strict'; delete process.exit; })();
        } catch (e) {
          strictDeleteThrew = e instanceof TypeError;
        }

        let definePropThrew = false;
        try {
          Object.defineProperty(process, 'exit', { value: () => {} });
        } catch (e) {
          definePropThrew = e instanceof TypeError;
        }

        let setProtoThrew = false;
        try {
          Object.setPrototypeOf(process, {});
        } catch (e) {
          setProtoThrew = e instanceof TypeError;
        }

        let strictEnvThrew = false;
        try {
          (() => { 'use strict'; process.env.__R3_SANDBOX_ENV_TEST = 'mutated'; })();
        } catch (e) {
          strictEnvThrew = e instanceof TypeError;
        }

        // process.exit must still be blocked after delete attempt
        let exitStillBlocked = false;
        try { process.exit(0); } catch (e) { exitStillBlocked = /not allowed in the sandbox/.test(String(e)); }

        // Unknown host process properties must not leak via get, in, or getOwnPropertyDescriptor
        const sentinelDirect = process.__r3HostSentinel;
        const sentinelIn = '__r3HostSentinel' in process;
        const sentinelDesc = Object.getOwnPropertyDescriptor(process, '__r3HostSentinel');
        const exitCodeDirect = process.exitCode;
        const stdoutDirect = process.stdout;
        const stderrDirect = process.stderr;
        const stdinDirect = process.stdin;
        const eventsDirect = process._events;
        const configDirect = process.config;

        return {
          deleteExitResult,
          strictSetThrew,
          strictDeleteThrew,
          definePropThrew,
          setProtoThrew,
          strictEnvThrew,
          exitStillBlocked,
          sentinelHidden: sentinelDirect === undefined && sentinelIn === false && sentinelDesc === undefined,
          unlistedHidden:
            exitCodeDirect === undefined &&
            stdoutDirect === undefined &&
            stderrDirect === undefined &&
            stdinDirect === undefined &&
            eventsDirect === undefined &&
            configDirect === undefined,
        };
        `,
        { timeout: 5000 },
      )

      expect(res.isError).toBe(false)
      expect(res.text).toContain('deleteExitResult: false')
      expect(res.text).toContain('strictSetThrew: true')
      expect(res.text).toContain('strictDeleteThrew: true')
      expect(res.text).toContain('definePropThrew: true')
      expect(res.text).toContain('setProtoThrew: true')
      expect(res.text).toContain('strictEnvThrew: true')
      expect(res.text).toContain('exitStillBlocked: true')
      expect(res.text).toContain('sentinelHidden: true')
      expect(res.text).toContain('unlistedHidden: true')

      // Host process must remain completely untouched
      expect(process.exitCode).toBe(prevExitCode)
      expect(process.env.__R3_SANDBOX_ENV_TEST).toBe(prevEnvKey)
    } finally {
      process.exitCode = prevExitCode
      if (prevEnvKey === undefined) delete process.env.__R3_SANDBOX_ENV_TEST
      else process.env.__R3_SANDBOX_ENV_TEST = prevEnvKey
    }
  })

  it('preserves safe allowlisted process metadata and diagnostic methods', async () => {
    const res = await executor.execute(
      `
      const tickRan = await new Promise((resolve) => process.nextTick(() => resolve(true)));
      const pathMod = process.getBuiltinModule('node:path');
      return {
        cwdOk: process.cwd() === ${JSON.stringify(sessionDir)},
        platformOk: typeof process.platform === 'string',
        archOk: typeof process.arch === 'string',
        versionOk: typeof process.version === 'string' && process.version.startsWith('v'),
        versionsOk: typeof process.versions?.node === 'string',
        argvOk: Array.isArray(process.argv),
        execArgvOk: Array.isArray(process.execArgv),
        pidOk: typeof process.pid === 'number',
        ppidOk: typeof process.ppid === 'number',
        titleOk: typeof process.title === 'string',
        releaseOk: typeof process.release?.name === 'string',
        featuresOk: typeof process.features === 'object' && process.features !== null,
        hrtimeOk: Array.isArray(process.hrtime()) && typeof process.hrtime.bigint() === 'bigint',
        uptimeOk: typeof process.uptime() === 'number',
        memOk: typeof process.memoryUsage().rss === 'number' && typeof process.memoryUsage.rss() === 'number',
        cpuOk: typeof process.cpuUsage().user === 'number',
        tickRan,
        pathOk: typeof pathMod?.join === 'function',
      };
      `,
      { timeout: 5000 },
    )
    expect(res.isError).toBe(false)
    for (const key of [
      'cwdOk',
      'platformOk',
      'archOk',
      'versionOk',
      'versionsOk',
      'argvOk',
      'execArgvOk',
      'pidOk',
      'ppidOk',
      'titleOk',
      'releaseOk',
      'featuresOk',
      'hrtimeOk',
      'uptimeOk',
      'memOk',
      'cpuOk',
      'tickRan',
      'pathOk',
    ]) {
      expect(res.text).toContain(`${key}: true`)
    }
  })
})

describe('R3-S3-P1-1: ScopedFS createReadStream/createWriteStream rejects options.fd bypass', () => {
  let rootDir: string
  let allowedDir: string

  beforeEach(() => {
    rootDir = createTempRoot('pw-r3-stream-fd-')
    allowedDir = path.join(rootDir, 'allowed')
    fs.mkdirSync(allowedDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('rejects explicit fd, stateful fd getter, inherited prototype fd, and non-enumerable fd', () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const allowedFile = path.join(allowedDir, 'data.txt')
    fs.writeFileSync(allowedFile, 'hello')

    // 1. Direct { fd: 2 }
    expect(() => scoped.createReadStream(allowedFile, { fd: 2 })).toThrow(/EPERM/)
    expect(() => scoped.createWriteStream(allowedFile, { fd: 2 })).toThrow(/EPERM/)

    // 2. Stateful getter switching from undefined on 1st read to 2 on 2nd read
    const makeStatefulOpts = () => {
      let reads = 0
      return {
        get fd() {
          reads += 1
          return reads === 1 ? undefined : 2
        },
      }
    }
    expect(() => scoped.createReadStream(allowedFile, makeStatefulOpts())).toThrow(/EPERM/)
    expect(() => scoped.createWriteStream(allowedFile, makeStatefulOpts())).toThrow(/EPERM/)

    // 3. Inherited prototype fd
    const protoOpts = Object.create({ fd: 2 })
    expect(() => scoped.createReadStream(allowedFile, protoOpts)).toThrow(/EPERM/)
    expect(() => scoped.createWriteStream(allowedFile, protoOpts)).toThrow(/EPERM/)

    // 4. Non-enumerable fd
    const nonEnumOpts = {}
    Object.defineProperty(nonEnumOpts, 'fd', { value: 2, enumerable: false })
    expect(() => scoped.createReadStream(allowedFile, nonEnumOpts)).toThrow(/EPERM/)
    expect(() => scoped.createWriteStream(allowedFile, nonEnumOpts)).toThrow(/EPERM/)

    // 5. Proxy hiding 'fd' from `in` trap while exposing enumerable fd
    const trickyProxy = new Proxy(
      { fd: 2 },
      {
        has() {
          return false
        },
      },
    )
    expect(() => scoped.createReadStream(allowedFile, trickyProxy)).toThrow(/EPERM/)
    expect(() => scoped.createWriteStream(allowedFile, trickyProxy)).toThrow(/EPERM/)
  })

  it('allows normal createWriteStream and createReadStream operations inside allowedDir', async () => {
    const scoped = createScopedFS([allowedDir], allowedDir)
    const allowedFile = path.join(allowedDir, 'ok.txt')

    await new Promise<void>((resolve, reject) => {
      const ws = scoped.createWriteStream(allowedFile, { encoding: 'utf8' })
      ws.on('error', reject)
      ws.on('finish', resolve)
      ws.end('scoped-stream-ok')
    })

    const content = await new Promise<string>((resolve, reject) => {
      const chunks: string[] = []
      const rs = scoped.createReadStream(allowedFile, { encoding: 'utf8' })
      rs.on('error', reject)
      rs.on('data', (chunk) => chunks.push(String(chunk)))
      rs.on('end', () => resolve(chunks.join('')))
    })

    expect(content).toBe('scoped-stream-ok')
  })
})
