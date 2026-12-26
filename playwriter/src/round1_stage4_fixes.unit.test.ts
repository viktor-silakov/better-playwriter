import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserContext, Locator, Page } from '@xmorse/playwright-core'
import type { Protocol } from 'devtools-protocol'
import type { ICDPSession } from './cdp-session.js'
import { concatenateVideos, createDemoVideo, speedUpSections } from './ffmpeg.js'
import { createRecordingApi, ScreenRecording } from './screen-recording.js'
import { createStreamApi, ScreenStream } from './screen-stream.js'
import { assertSafeStreamDestination, buildStreamFfmpegArgs } from './rtmp-capture.js'
import { ActionRecorder } from './action-recorder.js'
import { Editor } from './editor.js'
import { Debugger } from './debugger.js'
import { installMissingControlStop, installPageActionNotice, scriptActions } from './missing-control.js'
import { filterFullSnapshotTree, filterInteractiveSnapshotTree, getAriaSnapshot, type SnapshotNode } from './aria-snapshot.js'
import { formatHtmlForPrompt } from './htmlrewrite.js'
import { waitForPageLoad } from './wait-for-page-load.js'
import type { GhostCursorController } from './ghost-cursor-controller.js'

const noopLogger = { log: () => {}, error: () => {} }

function createMockCdpSession(handler?: (method: string, params?: any) => Promise<any> | any) {
  const listeners = new Map<string, Set<(params: any) => void>>()
  const sent: Array<{ method: string; params?: any }> = []
  const emit = (event: string, params?: any) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(params)
    }
  }
  const cdp = {
    on(event: string, listener: (params: any) => void) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return cdp
    },
    off(event: string, listener: (params: any) => void) {
      listeners.get(event)?.delete(listener)
      return cdp
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0
    },
    async send(method: string, params?: any) {
      sent.push({ method, params })
      if (handler) {
        return await handler(method, params)
      }
      return {}
    },
  }
  return { cdp: cdp as unknown as ICDPSession & { listenerCount: (e: string) => number }, emit, sent, listeners }
}

function createFakePage(overrides: Record<string, any> = {}): Page {
  const emitter = new EventEmitter()
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true })
  const context = Object.assign(new EventEmitter(), {
    browser: () => browser,
    pages: () => [page],
    newCDPSession: async () => {
      throw new Error('no cdp')
    },
  })
  const mainFrame = {
    frameId: () => 'frame-1',
    page: () => page,
    evaluate: async () => {},
  }
  const page: any = Object.assign(emitter, {
    isClosed: () => false,
    url: () => 'https://example.test/',
    viewportSize: () => ({ width: 1280, height: 720 }),
    setViewportSize: async () => {},
    context: () => context,
    mainFrame: () => mainFrame,
    evaluate: async () => {},
    ...overrides,
  })
  return page as Page
}

// ============================================================================
// S4-P0-1: ffmpeg validation, concat path injection, stream destination checks
// ============================================================================

describe('S4-P0-1: numeric, path, and destination validation', () => {
  it('rejects non-finite and injected filtergraph values in speedUpSections', async () => {
    await expect(
      speedUpSections({
        inputFile: 'in.mp4',
        sections: [{ start: Number.NaN, end: 5, speed: 2 }],
        outputDimensions: { width: 1280, height: 720 },
        frameRate: 30,
      }),
    ).rejects.toThrow(/finite number/i)

    await expect(
      speedUpSections({
        inputFile: 'in.mp4',
        sections: [{ start: 0, end: 5, speed: '2,scale=1:1' as unknown as number }],
        outputDimensions: { width: 1280, height: 720 },
        frameRate: 30,
      }),
    ).rejects.toThrow(/finite number/i)

    await expect(
      speedUpSections({
        inputFile: 'in.mp4',
        sections: [{ start: 0, end: 5, speed: 2 }],
        outputDimensions: { width: Number.POSITIVE_INFINITY, height: 720 },
        frameRate: 30,
      }),
    ).rejects.toThrow(/finite number/i)

    await expect(
      speedUpSections({
        inputFile: 'in.mp4',
        sections: [{ start: 0, end: 5, speed: 2 }],
        outputDimensions: { width: 1280, height: 720 },
        frameRate: -5,
      }),
    ).rejects.toThrow(/must be > 0/i)
  })

  it('rejects non-finite and injected values in concatenateVideos and createDemoVideo', async () => {
    await expect(
      concatenateVideos({
        inputFiles: [{ path: 'a.mp4', start: '0:end=1,null' as unknown as number }],
        outputFile: 'out.mp4',
        outputDimensions: { width: 1280, height: 720 },
        frameRate: 30,
      }),
    ).rejects.toThrow(/finite number/i)

    await expect(
      concatenateVideos({
        inputFiles: [{ path: 'a.mp4' }],
        outputFile: 'out.mp4',
        outputDimensions: { width: 1280, height: Number.NaN },
        frameRate: 30,
      }),
    ).rejects.toThrow(/finite number/i)

    await expect(
      createDemoVideo({
        recordingPath: 'in.mp4',
        durationMs: 1000,
        executionTimestamps: [{ start: 0, end: 1 }],
        speed: Number.NaN,
      }),
    ).rejects.toThrow(/finite number/i)
  })

  it('rejects control chars in outputPath and invokes validatePath in createRecordingApi', async () => {
    const page = createFakePage()
    const ghostCursorController = { attachToPage: vi.fn() } as unknown as GhostCursorController

    await expect(
      ScreenRecording.start({ page, outputPath: '/tmp/ok\nfile /etc/passwd.mp4', codec: 'av1', clock: 'manual' }),
    ).rejects.toThrow(/control characters/i)

    const validatePath = vi.fn((resolvedPath: string) => {
      if (resolvedPath.includes('blocked')) {
        throw new Error('path blocked by policy')
      }
    })
    const api = createRecordingApi({
      ghostCursorController,
      logger: noopLogger,
      cwd: '/tmp',
      validatePath,
      onStart: () => {},
      onFinish: () => {},
      onWarning: () => {},
      getExecutionTimestamps: () => [],
    })

    await expect(api.start({ page, outputPath: 'bad\r\nname.mp4', codec: 'av1', clock: 'manual' })).rejects.toThrow(/control characters/i)
    await expect(api.start({ page, outputPath: 'blocked.mp4', codec: 'av1', clock: 'manual' })).rejects.toThrow(/path blocked by policy/)
    expect(validatePath).toHaveBeenCalledWith(path.resolve('/tmp', 'blocked.mp4'))
  })

  it('rejects empty, control-char, or leading-dash stream destinations and invokes validateDestination', async () => {
    expect(() => assertSafeStreamDestination('')).toThrow(/non-empty/i)
    expect(() => assertSafeStreamDestination('   ')).toThrow(/non-empty/i)
    expect(() => assertSafeStreamDestination('rtmp://host/app\nkey')).toThrow(/control characters/i)
    expect(() => assertSafeStreamDestination('-f')).toThrow(/cannot start with "-"/i)
    expect(() =>
      buildStreamFfmpegArgs({
        rtmpUrls: ['-protocol_whitelist'],
        width: 1280,
        height: 720,
        fps: 30,
        videoBitrateKbps: 3000,
        audioBitrateKbps: 128,
        audio: false,
        preset: 'veryfast',
        codec: 'libx264',
        keyframeSeconds: 2,
      }),
    ).toThrow(/cannot start with "-"/i)

    const page = createFakePage()
    const validateDestination = vi.fn((dest: string) => {
      if (!dest.startsWith('rtmp://')) {
        throw new Error(`disallowed destination: ${dest}`)
      }
    })
    const streamApi = createStreamApi({ logger: noopLogger, validateDestination })
    await expect(streamApi.start({ page, rtmpUrls: ['rtmp://ok.test/live', 'file:///etc/passwd'] })).rejects.toThrow(
      /disallowed destination: file:\/\/\/etc\/passwd/,
    )
    expect(validateDestination).toHaveBeenCalledTimes(2)
  })
})

// ============================================================================
// S4-P0-2: createRecordingApi.cancelAll and createStreamApi.stopAll
// ============================================================================

describe('S4-P0-2: cancelAll and stopAll lifecycle cleanup', () => {
  it('createRecordingApi.cancelAll cancels every active manual recording cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-cancel-'))
    try {
      const page1 = createFakePage()
      const page2 = createFakePage()
      const ghostCursorController = { attachToPage: vi.fn() } as unknown as GhostCursorController
      const warnings: string[] = []
      const api = createRecordingApi({
        ghostCursorController,
        logger: noopLogger,
        cwd: tmpDir,
        onStart: () => {},
        onFinish: () => {},
        onWarning: (msg) => warnings.push(msg),
        getExecutionTimestamps: () => [],
      })

      const h1 = await api.start({ page: page1, outputPath: 'one.mp4', codec: 'av1', clock: 'manual' })
      const h2 = await api.start({ page: page2, outputPath: 'two.mp4', codec: 'av1', clock: 'manual' })
      expect(h1.isRecording).toBe(true)
      expect(h2.isRecording).toBe(true)

      await api.cancelAll()

      expect(h1.isRecording).toBe(false)
      expect(h2.isRecording).toBe(false)
      expect(warnings).toEqual([])
      await expect(api.stop()).rejects.toThrow(/No active recording/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('createStreamApi.stopAll stops every active stream and clears active map', async () => {
    const page1 = createFakePage()
    const page2 = createFakePage()
    const stops: string[] = []
    const makeFakeStream = (label: string) => {
      let resolveDone!: (res: { duration: number; error?: Error }) => void
      const done = new Promise<{ duration: number; error?: Error }>((r) => {
        resolveDone = r
      })
      return {
        destinations: [`rtmp://${label}/…`],
        capture: { startedAt: Date.now(), stats: { videoFrames: 0, capturedFrames: 0, audioChunks: 0 }, done, error: null },
        stop: vi.fn(async () => {
          stops.push(label)
          resolveDone({ duration: 100 })
          return { duration: 100, frames: 3 }
        }),
        status: () => ({ streaming: true, destinations: [`rtmp://${label}/…`] }),
      } as unknown as ScreenStream
    }

    const startSpy = vi
      .spyOn(ScreenStream, 'start')
      .mockResolvedValueOnce(makeFakeStream('s1'))
      .mockResolvedValueOnce(makeFakeStream('s2'))
    try {
      const api = createStreamApi({ logger: noopLogger })
      await api.start({ page: page1, rtmpUrls: ['rtmp://s1/live/key'] })
      await api.start({ page: page2, rtmpUrls: ['rtmp://s2/live/key'] })

      await api.stopAll()

      expect(stops).toEqual(['s1', 's2'])
      expect(await api.status()).toEqual({ streaming: false, error: undefined })
    } finally {
      startSpy.mockRestore()
    }
  })
})

// ============================================================================
// S4-P1-1: NativeSegment.start avoids sink creation on CDP failure & cleans up
// ============================================================================

describe('S4-P1-1: ScreenRecording cleans up on CDP failure without leaking partial files', () => {
  it('does not create partial file when getCDPSessionForPage fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-cdp-fail-'))
    try {
      const page = createFakePage()
      await expect(
        ScreenRecording.start({
          page,
          outputPath: path.join(tmpDir, 'out.mp4'),
          codec: 'av1',
          clock: 'real',
        }),
      ).rejects.toThrow()
      expect(fs.readdirSync(tmpDir)).toEqual([])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

// ============================================================================
// S4-P1-2: audio-tap-client teardown cleans up AudioContext & listeners
// ============================================================================

describe('S4-P1-2: audio-tap-client teardown closes AudioContext and removes all listeners', () => {
  it('closes AudioContext and removes document, element, and stream listeners on stop', async () => {
    const saved = {
      window: (globalThis as any).window,
      document: (globalThis as any).document,
      AudioNode: (globalThis as any).AudioNode,
      AudioDestinationNode: (globalThis as any).AudioDestinationNode,
      HTMLMediaElement: (globalThis as any).HTMLMediaElement,
      MediaStream: (globalThis as any).MediaStream,
    }
    const ctxClosed = vi.fn(async () => {})
    const winListeners = new Map<string, Set<unknown>>()
    const docListeners = new Map<string, Set<unknown>>()
    const elListeners = new Map<string, Set<unknown>>()
    const streamListeners = new Map<string, Set<unknown>>()

    const makeTarget = (map: Map<string, Set<unknown>>) => ({
      addEventListener(type: string, fn: unknown) {
        let s = map.get(type)
        if (!s) {
          s = new Set()
          map.set(type, s)
        }
        s.add(fn)
      },
      removeEventListener(type: string, fn: unknown) {
        map.get(type)?.delete(fn)
      },
    })

    class FakeAudioNode {
      connect(dest: any) {
        return dest
      }
      disconnect() {}
    }
    class FakeAudioDestinationNode extends FakeAudioNode {}
    class FakeMediaStream {
      tracks: any[]
      constructor(tracks: any[] = []) {
        this.tracks = tracks
      }
      getAudioTracks() {
        return this.tracks
      }
      getTrackById(id: string) {
        return this.tracks.find((t) => t.id === id) ?? null
      }
      addEventListener(type: string, fn: unknown) {
        makeTarget(streamListeners).addEventListener(type, fn)
      }
      removeEventListener(type: string, fn: unknown) {
        makeTarget(streamListeners).removeEventListener(type, fn)
      }
    }
    const fakeStream = new FakeMediaStream([{ id: 't1' }])
    class FakeHTMLMediaElement {
      muted = false
      volume = 1
      play() {
        return Promise.resolve()
      }
      captureStream() {
        return fakeStream
      }
      addEventListener(type: string, fn: unknown) {
        makeTarget(elListeners).addEventListener(type, fn)
      }
      removeEventListener(type: string, fn: unknown) {
        makeTarget(elListeners).removeEventListener(type, fn)
      }
    }
    const fakeMediaEl = new FakeHTMLMediaElement()
    class FakeAudioContext {
      state = 'running'
      destination = new FakeAudioDestinationNode()
      createGain() {
        return Object.assign(new FakeAudioNode(), { gain: { value: 1 } })
      }
      createScriptProcessor() {
        return Object.assign(new FakeAudioNode(), { onaudioprocess: null })
      }
      createMediaStreamSource() {
        return new FakeAudioNode()
      }
      resume = async () => {}
      close = ctxClosed
    }

    const fakeWindow: any = {
      ...makeTarget(winListeners),
      AudioContext: FakeAudioContext,
    }
    fakeWindow.top = fakeWindow
    const fakeDocument: any = {
      ...makeTarget(docListeners),
      readyState: 'loading',
      querySelectorAll: () => [fakeMediaEl],
    }

    ;(globalThis as any).window = fakeWindow
    ;(globalThis as any).document = fakeDocument
    ;(globalThis as any).AudioNode = FakeAudioNode
    ;(globalThis as any).AudioDestinationNode = FakeAudioDestinationNode
    ;(globalThis as any).HTMLMediaElement = FakeHTMLMediaElement
    ;(globalThis as any).MediaStream = FakeMediaStream

    try {
      const audioTapModule = './audio-tap-client.js'
      await import(/* @vite-ignore */ audioTapModule)
      const startTap = (globalThis as any).__playwriterAudioTap as (name: string) => void
      const stopTap = (globalThis as any).__playwriterAudioTapStop as (name: string) => void
      const origConnect = FakeAudioNode.prototype.connect
      const origPlay = FakeHTMLMediaElement.prototype.play

      startTap('__testBinding')
      expect(docListeners.get('DOMContentLoaded')?.size).toBe(1)
      expect(docListeners.get('play')?.size).toBe(1)

      // Trigger tapping of the media element via patched play()
      await fakeMediaEl.play()
      expect(elListeners.get('volumechange')?.size).toBe(1)
      expect(streamListeners.get('addtrack')?.size).toBe(1)
      expect(streamListeners.get('removetrack')?.size).toBe(1)

      stopTap('__testBinding')

      expect(ctxClosed).toHaveBeenCalledTimes(1)
      expect(docListeners.get('DOMContentLoaded')?.size).toBe(0)
      expect(docListeners.get('play')?.size).toBe(0)
      expect(winListeners.get('pointerdown')?.size).toBe(0)
      expect(winListeners.get('keydown')?.size).toBe(0)
      expect(elListeners.get('volumechange')?.size).toBe(0)
      expect(streamListeners.get('addtrack')?.size).toBe(0)
      expect(streamListeners.get('removetrack')?.size).toBe(0)
      expect(FakeAudioNode.prototype.connect).toBe(origConnect)
      expect(FakeHTMLMediaElement.prototype.play).toBe(origPlay)
    } finally {
      delete (globalThis as any).__playwriterAudioTapState
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete (globalThis as any)[k]
        else (globalThis as any)[k] = v
      }
    }
  })
})

// ============================================================================
// S4-P1-3: ActionRecorder cleans up listeners on start errors & screencast race
// ============================================================================

describe('S4-P1-3: ActionRecorder start failure cleanup', () => {
  it('runs failStart() when holdAfterEnable throws after enableRecorder()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-failstart-'))
    const prev = process.env.PLAYWRITER_RECORDINGS_DIR
    process.env.PLAYWRITER_RECORDINGS_DIR = dir
    try {
      const stopRecording = vi.fn(async () => {})
      const context = Object.assign(new EventEmitter(), {
        pages: () => [],
        _startRecording: async () => {},
        _stopRecording: stopRecording,
      }) as unknown as BrowserContext

      const recorder = new ActionRecorder({
        context,
        sessionId: '1',
        recordingId: '99',
        logger: noopLogger,
        holdAfterEnable: async () => {
          throw new Error('boom after enable')
        },
      })

      await expect(recorder.start()).rejects.toThrow('boom after enable')
      expect(stopRecording).toHaveBeenCalledTimes(1)
      expect((context as unknown as EventEmitter).listenerCount('close')).toBe(0)
      expect((context as unknown as EventEmitter).listenerCount('requestfinished')).toBe(0)
    } finally {
      if (prev === undefined) delete process.env.PLAYWRITER_RECORDINGS_DIR
      else process.env.PLAYWRITER_RECORDINGS_DIR = prev
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ============================================================================
// S4-P1-4: Editor & Debugger enable timers, caps, navigation pruning & dispose
// ============================================================================

describe('S4-P1-4: Editor and Debugger timer safety and dispose()', () => {
  it('Editor.enable starts quiet timer after enable resolves and enforces 500ms hard cap', async () => {
    // 1. Slow Debugger.enable (>120ms) followed by late scriptParsed
    const { cdp: slowCdp, emit: slowEmit } = createMockCdpSession(async (method) => {
      if (method === 'Debugger.enable') {
        await new Promise((r) => setTimeout(r, 130))
        setTimeout(() => {
          slowEmit('Debugger.scriptParsed', { url: 'https://example.test/late.js', scriptId: 's1' })
        }, 20)
      }
      return {}
    })
    const slowEditor = new Editor({ cdp: slowCdp })
    await slowEditor.enable()
    expect(await slowEditor.list()).toContain('https://example.test/late.js')
    slowEditor.dispose()

    // 2. Continuous scriptParsed spam is bounded by the 500ms hard cap
    let timer: ReturnType<typeof setInterval> | undefined
    const { cdp: spamCdp, emit: spamEmit } = createMockCdpSession(async (method) => {
      if (method === 'CSS.enable') {
        let i = 0
        timer = setInterval(() => {
          spamEmit('Debugger.scriptParsed', { url: `https://example.test/s${++i}.js`, scriptId: String(i) })
        }, 30)
      }
      return {}
    })
    const spamEditor = new Editor({ cdp: spamCdp })
    const start = Date.now()
    try {
      await spamEditor.enable()
      const elapsed = Date.now() - start
      expect(elapsed).toBeGreaterThanOrEqual(450)
      expect(elapsed).toBeLessThan(1200)
    } finally {
      if (timer) clearInterval(timer)
      spamEditor.dispose()
    }
  })

  it('Editor.dispose detaches CDP listeners and clears sourceCache on navigation', async () => {
    let readCount = 0
    const { cdp, emit } = createMockCdpSession(async (method) => {
      if (method === 'Debugger.enable') {
        emit('Debugger.scriptParsed', { url: 'https://example.test/a.js', scriptId: '1' })
      }
      if (method === 'Debugger.getScriptSource') {
        readCount += 1
        return { scriptSource: `const version = ${readCount};` }
      }
      return {}
    })
    const editor = new Editor({ cdp })
    await editor.enable()
    expect((await editor.read({ url: 'https://example.test/a.js' })).content).toContain('version = 1')
    // Cached read does not refetch
    expect((await editor.read({ url: 'https://example.test/a.js' })).content).toContain('version = 1')
    expect(readCount).toBe(1)

    // Top-frame navigation clears sourceCache
    emit('Page.frameNavigated', { frame: { id: 'f1' } })
    expect((await editor.read({ url: 'https://example.test/a.js' })).content).toContain('version = 2')
    expect(readCount).toBe(2)

    editor.dispose()
    expect(cdp.listenerCount('Debugger.scriptParsed')).toBe(0)
    expect(cdp.listenerCount('CSS.styleSheetAdded')).toBe(0)
    expect(cdp.listenerCount('Page.frameNavigated')).toBe(0)
    expect(cdp.listenerCount('Runtime.executionContextsCleared')).toBe(0)
  })

  it('Editor caps sourceCache size and evicts oldest entries', async () => {
    const fetchedIds: string[] = []
    const { cdp, emit } = createMockCdpSession(async (method, params) => {
      if (method === 'Debugger.enable') {
        for (let i = 0; i < 205; i++) {
          emit('Debugger.scriptParsed', { url: `https://example.test/f${i}.js`, scriptId: `s${i}` })
        }
      }
      if (method === 'Debugger.getScriptSource') {
        fetchedIds.push(params.scriptId)
        return { scriptSource: `// ${params.scriptId}` }
      }
      return {}
    })
    const editor = new Editor({ cdp })
    await editor.enable()
    for (let i = 0; i < 205; i++) {
      await editor.read({ url: `https://example.test/f${i}.js` })
    }
    expect(fetchedIds).toHaveLength(205)
    // Reading the newest entry hits cache
    await editor.read({ url: 'https://example.test/f204.js' })
    expect(fetchedIds).toHaveLength(205)
    // Reading the oldest entry (evicted beyond 200 cap) refetches
    await editor.read({ url: 'https://example.test/f0.js' })
    expect(fetchedIds).toHaveLength(206)
    editor.dispose()
  })

  it('Debugger.dispose detaches listeners and cancels pending enable wait', async () => {
    const { cdp } = createMockCdpSession(async () => ({}))
    const dbg = new Debugger({ cdp })
    expect(cdp.listenerCount('Debugger.paused')).toBe(1)
    expect(cdp.listenerCount('Debugger.resumed')).toBe(1)
    expect(cdp.listenerCount('Debugger.scriptParsed')).toBe(1)

    const enablePromise = dbg.enable()
    await new Promise((r) => setTimeout(r, 15))
    const start = Date.now()
    dbg.dispose()
    await enablePromise
    expect(Date.now() - start).toBeLessThan(200)
    expect(cdp.listenerCount('Debugger.paused')).toBe(0)
    expect(cdp.listenerCount('Debugger.resumed')).toBe(0)
    expect(cdp.listenerCount('Debugger.scriptParsed')).toBe(0)
  })
})

// ============================================================================
// S4-P1-5: missing-control unpatched diagnostic evaluate & waitForTimeout finally
// ============================================================================

describe('S4-P1-5: missing-control diagnostic evaluate & PAGE_NOTICED_METHODS finally', () => {
  it('uses unpatched evaluate with 500ms timeout and skips pre-type read when count() === 0', async () => {
    const rawEvalCalls: Array<{ arg: unknown; options: unknown }> = []
    const patchedEvalTriggered = vi.fn()
    let matchCount = 0

    class FakeLocator {
      _page: any
      constructor(page: any) {
        this._page = page
      }
      page() {
        return this._page
      }
      first() {
        return this
      }
      async count() {
        return matchCount
      }
      async evaluate(fn: any, arg?: unknown, options?: unknown) {
        rawEvalCalls.push({ arg, options })
        return fn({ value: 'abc' })
      }
      async type(_text: string) {}
      async fill(_text: string) {}
      async innerText() {
        return 'hello'
      }
      async textContent() {
        return 'hello'
      }
      toString() {
        return "locator('#input')"
      }
    }

    const page = createFakePage({ keyboard: {} })
    const locator = new FakeLocator(page) as unknown as Locator
    installMissingControlStop(locator, (_signal, cb) => cb())

    // Wrap the patched evaluate to assert diagnostics never re-enter it
    const proto = Object.getPrototypeOf(locator)
    const installedEvaluate = proto.evaluate
    proto.evaluate = function (this: Locator, ...args: any[]) {
      patchedEvalTriggered()
      return installedEvaluate.apply(this, args)
    }

    // When count() === 0, type() skips pre-type read() completely
    matchCount = 0
    await locator.type('hello')
    expect(rawEvalCalls).toHaveLength(0)
    expect(patchedEvalTriggered).not.toHaveBeenCalled()

    // When count() === 1, fill() diagnostic uses unpatched evaluate with { timeout: 500 }
    matchCount = 1
    await locator.fill('world')
    expect(rawEvalCalls).toHaveLength(1)
    expect(rawEvalCalls[0]?.options).toEqual({ timeout: 500 })
    expect(patchedEvalTriggered).not.toHaveBeenCalled()
  })

  it('runs waitForTimeout after() hook in finally even on rejection, but not click after() on rejection', async () => {
    class FakePageClass {
      async waitForTimeout() {
        throw new Error('aborted wait')
      }
      async click() {
        throw new Error('click failed')
      }
    }
    const page = new FakePageClass() as unknown as Page
    installPageActionNotice(page)

    const waitAfter = vi.fn(async () => {})
    const clickAfter = vi.fn(async () => {})

    await scriptActions.run(async (_p, method) => {
      if (method === 'waitForTimeout') return waitAfter
      if (method === 'click') return clickAfter
    }, async () => {
      await expect(page.waitForTimeout(5000)).rejects.toThrow('aborted wait')
      await expect(page.click('#missing')).rejects.toThrow('click failed')
    })

    expect(waitAfter).toHaveBeenCalledTimes(1)
    expect(clickAfter).not.toHaveBeenCalled()
  })
})

// ============================================================================
// S4-P1-6: aria-snapshot hasShadowRoot + fast filtering, htmlrewrite bottom-up
// ============================================================================

describe('S4-P1-6: aria-snapshot hasShadowRoot & fast filtering, htmlrewrite bottom-up', () => {
  it('sets hasShadowRoot for open and closed page shadow roots, ignoring Playwriter UI', async () => {
    const runSnapshotWithDom = async (domNodes: Protocol.DOM.Node[]) => {
      const mainFrame = { frameId: () => 'f1', page: () => page }
      const page = { mainFrame: () => mainFrame } as unknown as Page
      const { cdp } = createMockCdpSession(async (method) => {
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
        if (method === 'Runtime.evaluate') return { result: { type: 'undefined' } }
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { nodeId: '1', ignored: false, role: { type: 'role', value: 'RootWebArea' }, backendDOMNodeId: 1 },
            ],
          }
        }
        if (method === 'DOM.getFlattenedDocument') {
          return { nodes: domNodes }
        }
        return {}
      })
      return getAriaSnapshot({ page, cdp, mode: 'interactive' })
    }

    // Open shadow root on page element
    const openRes = await runSnapshotWithDom([
      {
        nodeId: 1,
        backendNodeId: 10,
        nodeType: 1,
        nodeName: 'DIV',
        localName: 'div',
        nodeValue: '',
        shadowRoots: [
          { nodeId: 2, backendNodeId: 11, nodeType: 11, nodeName: '#document-fragment', localName: '', nodeValue: '', shadowRootType: 'open' },
        ],
      },
    ])
    expect(openRes.hasShadowRoot).toBe(true)
    expect(openRes.hasClosedShadow).toBe(false)

    // Playwriter toolbar closed shadow root is excluded
    const toolbarOnlyRes = await runSnapshotWithDom([
      {
        nodeId: 1,
        backendNodeId: 10,
        nodeType: 1,
        nodeName: 'DIV',
        localName: 'div',
        nodeValue: '',
        attributes: ['data-playwriter-toolbar', 'true'],
        shadowRoots: [
          { nodeId: 2, backendNodeId: 11, nodeType: 11, nodeName: '#document-fragment', localName: '', nodeValue: '', shadowRootType: 'closed' },
        ],
      },
    ])
    expect(toolbarOnlyRes.hasShadowRoot).toBe(false)
    expect(toolbarOnlyRes.hasClosedShadow).toBe(false)
  })

  it('skips name-set allocation when includeSignals / preserveSignals is true', () => {
    const rawTree: SnapshotNode = {
      role: 'main',
      name: '',
      children: Array.from({ length: 50 }, (_, i) => ({
        role: 'button',
        name: `Action ${i}`,
        backendNodeId: (i + 1) as Protocol.DOM.BackendNodeId,
        children: [],
      })),
    }
    const interactive = filterInteractiveSnapshotTree({
      node: rawTree,
      ancestorNames: [],
      labelContext: false,
      includeSignals: true,
      domByBackendId: new Map(),
      createRefForNode: ({ name }) => name,
    })
    expect(interactive.names.size).toBe(0)
    expect(interactive.nodes[0]?.children).toHaveLength(50)

    const compact = filterFullSnapshotTree({
      node: rawTree,
      ancestorNames: [],
      preserveSignals: true,
      domByBackendId: new Map(),
      createRefForNode: ({ name }) => name,
    })
    expect(compact.names.size).toBe(0)
    expect(compact.nodes[0]?.children).toHaveLength(50)
  })

  it('formatHtmlForPrompt bottom-up passes collapse deep wrappers and empty subtrees cleanly', async () => {
    const html = `
      <main role="main">
        <div><div><div><span></span></div></div></div>
        <div><section></section></div>
        <div><div><div><p>Hello world</p></div></div></div>
      </main>
    `
    const out = await formatHtmlForPrompt({ html })
    expect(out.trim()).toBe('<main role="main">\n <p>Hello world</p>\n</main>')

    const bare = `<div><div><div><p>Only text</p></div></div></div>`
    expect((await formatHtmlForPrompt({ html: bare })).trim()).toBe('<p>Only text</p>')
  })
})

// ============================================================================
// S4-P1-7: waitForPageLoad bounds hung evaluateIsolated and finally cleanup
// ============================================================================

describe('S4-P1-7: waitForPageLoad respects timeout when evaluation hangs', () => {
  it('returns timedOut: true near timeout even when evaluateIsolated never resolves', async () => {
    const never = () => new Promise<never>(() => {})
    const hangingPage = {
      isClosed: () => false,
      mainFrame: () => ({
        evaluate: never,
        _evaluateInUtility: never,
      }),
      evaluate: never,
      context: () => ({
        newCDPSession: never,
      }),
    } as unknown as Page

    const start = Date.now()
    const result = await waitForPageLoad({
      page: hangingPage,
      timeout: 120,
      minWait: 500,
      pollInterval: 100,
      quietMs: 500,
    })
    const elapsed = Date.now() - start

    expect(result.success).toBe(false)
    expect(result.timedOut).toBe(true)
    // 120ms wait timeout + 500ms finally cleanup cap
    expect(elapsed).toBeLessThan(1200)
  })
})
