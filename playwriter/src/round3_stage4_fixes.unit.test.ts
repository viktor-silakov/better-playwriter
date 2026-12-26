import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Page } from '@xmorse/playwright-core'
import type { GhostCursorController } from './ghost-cursor-controller.js'
import { buildStreamFfmpegArgs, snapshotRtmpUrls } from './rtmp-capture.js'
import { createRecordingApi, ScreenRecording } from './screen-recording.js'
import { createStreamApi, ScreenStream } from './screen-stream.js'

const noopLogger = { log: () => {}, error: () => {} }

function createFakePage(overrides: Record<string, any> = {}): Page {
  const emitter = new EventEmitter()
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true })
  const context = Object.assign(new EventEmitter(), {
    browser: () => browser,
    pages: () => [page],
  })
  const page: any = Object.assign(emitter, {
    isClosed: () => false,
    url: () => 'https://example.test/',
    viewportSize: () => ({ width: 1280, height: 800 }),
    setViewportSize: vi.fn(async () => {}),
    context: () => context,
    evaluate: async () => {},
    ...overrides,
  })
  return page as Page
}

function createFakeStream(label = 's1') {
  let resolveDone!: (res: { duration: number; error?: Error }) => void
  const done = new Promise<{ duration: number; error?: Error }>((r) => {
    resolveDone = r
  })
  const stop = vi.fn(async () => {
    resolveDone({ duration: 0 })
    return { duration: 0, frames: 0 }
  })
  const stream = {
    destinations: [`rtmp://${label}.example/…`],
    capture: {
      startedAt: Date.now(),
      stats: { videoFrames: 0, capturedFrames: 0, audioChunks: 0 },
      done,
      error: null,
    },
    stop,
    status: () => ({ streaming: true, destinations: [`rtmp://${label}.example/…`] }),
  } as unknown as ScreenStream
  return { stream, stop, resolveDone }
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ============================================================================
// R3-S4-P0-1: rtmpUrls non-Array iterable & custom .map bypass
// ============================================================================

describe('R3-S4-P0-1: snapshotRtmpUrls blocks non-Array iterables and custom .map overrides', () => {
  const validFfmpegOpts = {
    width: 1280,
    height: 720,
    fps: 30,
    videoBitrateKbps: 4500,
    audioBitrateKbps: 128,
    audio: false,
    preset: 'veryfast',
    codec: 'libx264',
    keyframeSeconds: 3,
  }

  it('snapshotRtmpUrls rejects non-Array iterables, primitives, empty arrays, and sparse arrays', () => {
    const customIterable = {
      length: 1,
      0: 'rtmp://allowed.example/live/key',
      *[Symbol.iterator]() {
        yield 'file:///etc/passwd'
      },
    }
    expect(() => snapshotRtmpUrls(new Set(['rtmp://allowed.example/live/key']))).toThrow(TypeError)
    expect(() => snapshotRtmpUrls(customIterable)).toThrow(TypeError)
    expect(() => snapshotRtmpUrls('rtmp://allowed.example/live/key')).toThrow(TypeError)
    expect(() => snapshotRtmpUrls(null)).toThrow(TypeError)
    expect(() => snapshotRtmpUrls(undefined)).toThrow(TypeError)
    expect(() => snapshotRtmpUrls([])).toThrow(TypeError)
    expect(() => snapshotRtmpUrls(new Array(1))).toThrow(TypeError)
  })

  it('createStreamApi.start rejects non-Array iterables and ignores custom .map on rtmpUrls', async () => {
    const page = createFakePage()
    const validateDestination = vi.fn((dest: string) => {
      if (!dest.startsWith('rtmp://')) {
        throw new Error(`disallowed destination: ${dest}`)
      }
    })
    const startSpy = vi.spyOn(ScreenStream, 'start')
    const api = createStreamApi({ logger: noopLogger, validateDestination })

    // Non-Array iterable with length property must be rejected before ScreenStream.start
    const iterableBypass = {
      length: 1,
      *[Symbol.iterator]() {
        yield 'file:///etc/passwd'
      },
    }
    await expect(api.start({ page, rtmpUrls: iterableBypass as unknown as string[] })).rejects.toThrow(TypeError)
    await expect(api.start({ page, rtmpUrls: new Set(['file:///etc/passwd']) as unknown as string[] })).rejects.toThrow(TypeError)
    expect(startSpy).not.toHaveBeenCalled()

    // Array with custom .map returning a benign URL must not fool validation
    const customMapSpy = vi.fn(() => ['rtmp://allowed.example/live/key'])
    const evilArray = ['file:///etc/passwd'] as string[]
    ;(evilArray as any).map = customMapSpy

    await expect(api.start({ page, rtmpUrls: evilArray })).rejects.toThrow(/disallowed destination: file:\/\/\/etc\/passwd/)
    expect(customMapSpy).not.toHaveBeenCalled()
    expect(startSpy).not.toHaveBeenCalled()

    // Valid array with custom .map still ignores custom .map and forwards a fresh built-in Array
    const { stream } = createFakeStream('clean')
    startSpy.mockResolvedValueOnce(stream)
    const benignWithCustomMap = ['rtmp://allowed.example/live/key'] as string[]
    const evilMap = vi.fn(() => ['file:///etc/passwd'])
    ;(benignWithCustomMap as any).map = evilMap

    await api.start({ page, rtmpUrls: benignWithCustomMap })
    expect(evilMap).not.toHaveBeenCalled()
    const forwardedUrls = startSpy.mock.calls[0]?.[0].rtmpUrls
    expect(forwardedUrls).toEqual(['rtmp://allowed.example/live/key'])
    expect(forwardedUrls).not.toBe(benignWithCustomMap)
    expect(forwardedUrls?.map).toBe(Array.prototype.map)
    await api.stopAll()
  })

  it('ScreenStream.start rejects non-Array iterables and ignores custom .map on rtmpUrls', async () => {
    const page = createFakePage()
    const iterableBypass = {
      length: 1,
      *[Symbol.iterator]() {
        yield 'rtmp://allowed.example/live/key'
      },
    }
    await expect(ScreenStream.start({ page, rtmpUrls: iterableBypass as unknown as string[] })).rejects.toThrow(TypeError)
    await expect(
      ScreenStream.start({ page, rtmpUrls: new Set(['rtmp://allowed.example/live/key']) as unknown as string[] }),
    ).rejects.toThrow(TypeError)

    const customMapSpy = vi.fn(() => ['rtmp://allowed.example/live/key'])
    const evilArray = ['-f'] as string[]
    ;(evilArray as any).map = customMapSpy

    await expect(ScreenStream.start({ page, rtmpUrls: evilArray })).rejects.toThrow(/cannot start with "-"/)
    expect(customMapSpy).not.toHaveBeenCalled()
  })

  it('buildStreamFfmpegArgs rejects non-Array iterables and ignores custom .map in tee output', () => {
    const iterableBypass = {
      length: 1,
      *[Symbol.iterator]() {
        yield 'rtmp://allowed.example/live/key'
      },
    }
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, rtmpUrls: iterableBypass as unknown as string[] })).toThrow(TypeError)
    expect(() =>
      buildStreamFfmpegArgs({ ...validFfmpegOpts, rtmpUrls: new Set(['rtmp://allowed.example/live/key']) as unknown as string[] }),
    ).toThrow(TypeError)

    // Custom .map trying to sneak an unvalidated destination into the tee muxer must never run
    const evilMap = vi.fn(() => ['[f=flv]file:///etc/passwd'])
    const multi = ['rtmp://a.example/live/1', 'rtmp://b.example/live/2'] as string[]
    ;(multi as any).map = evilMap

    const args = buildStreamFfmpegArgs({ ...validFfmpegOpts, rtmpUrls: multi })
    expect(evilMap).not.toHaveBeenCalled()
    expect(args.at(-1)).toBe('[f=flv:onfail=ignore]rtmp://a.example/live/1|[f=flv:onfail=ignore]rtmp://b.example/live/2')

    // Array with dangerous element masked by custom .map is rejected
    const maskedFlag = ['-protocol_whitelist'] as string[]
    const maskMap = vi.fn(() => ['rtmp://a.example/live/1'])
    ;(maskedFlag as any).map = maskMap
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, rtmpUrls: maskedFlag })).toThrow(/cannot start with "-"/)
    expect(maskMap).not.toHaveBeenCalled()
  })
})

// ============================================================================
// R3-S4-P1-1: Concurrent start() and stopAll()/cancelAll() races
// ============================================================================

describe('R3-S4-P1-1: createStreamApi prevents concurrent start() and stopAll() leaks', () => {
  it('rejects a second concurrent start() on the same page while the first is in-flight', async () => {
    const page = createFakePage()
    let resolveStart!: (stream: ScreenStream) => void
    const startDeferred = new Promise<ScreenStream>((resolve) => {
      resolveStart = resolve
    })
    const startSpy = vi.spyOn(ScreenStream, 'start').mockReturnValueOnce(startDeferred)

    const api = createStreamApi({ logger: noopLogger })
    const firstStart = api.start({ page, rtmpUrls: ['rtmp://a.example/live/key'] })

    await expect(api.start({ page, rtmpUrls: ['rtmp://b.example/live/key'] })).rejects.toThrow(/already running/i)
    expect(startSpy).toHaveBeenCalledTimes(1)

    const { stream } = createFakeStream('a')
    resolveStart(stream)
    await firstStart

    await api.stopAll()
  })

  it('stops a newly started stream and throws when stopAll() runs while start() is in-flight', async () => {
    const page = createFakePage()
    let resolveStart!: (stream: ScreenStream) => void
    const startDeferred = new Promise<ScreenStream>((resolve) => {
      resolveStart = resolve
    })
    const startSpy = vi.spyOn(ScreenStream, 'start').mockReturnValueOnce(startDeferred)

    const api = createStreamApi({ logger: noopLogger })
    const inFlightStart = api.start({ page, rtmpUrls: ['rtmp://a.example/live/key'] })

    await api.stopAll()

    const { stream, stop } = createFakeStream('leaked')
    resolveStart(stream)

    await expect(inFlightStart).rejects.toThrow('Stream start cancelled')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(await api.status({ page })).toEqual({ streaming: false, error: undefined })

    // Page is no longer stuck in `starting` and can start again cleanly
    const { stream: secondStream } = createFakeStream('second')
    startSpy.mockResolvedValueOnce(secondStream)
    await api.start({ page, rtmpUrls: ['rtmp://second.example/live/key'] })
    expect((await api.status({ page })).streaming).toBe(true)
    await api.stopAll()
  })
})

describe('R3-S4-P1-1: createRecordingApi prevents concurrent start() and cancelAll() leaks', () => {
  const makeApi = (cwd: string) => {
    const ghostCursorController = { attachToPage: vi.fn() } as unknown as GhostCursorController
    const onStart = vi.fn()
    const onFinish = vi.fn()
    const onWarning = vi.fn()
    const api = createRecordingApi({
      ghostCursorController,
      logger: noopLogger,
      cwd,
      onStart,
      onFinish,
      onWarning,
      getExecutionTimestamps: () => [],
    })
    return { api, onStart, onFinish, onWarning }
  }

  it('rejects a second concurrent start() on the same page while the first is in-flight', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-r3-concurrent-'))
    try {
      const page = createFakePage({ viewportSize: () => ({ width: 1280, height: 720 }) })
      let resolveStart!: (rec: ScreenRecording) => void
      const startDeferred = new Promise<ScreenRecording>((resolve) => {
        resolveStart = resolve
      })
      const startSpy = vi.spyOn(ScreenRecording, 'start').mockReturnValueOnce(startDeferred)
      const { api } = makeApi(tmpDir)

      const firstStart = api.start({ page, outputPath: 'one.mp4', codec: 'av1', clock: 'manual' })

      await expect(api.start({ page, outputPath: 'two.mp4', codec: 'av1', clock: 'manual' })).rejects.toThrow(/already starting/i)
      expect(startSpy).toHaveBeenCalledTimes(1)

      const fakeRecording = {
        page,
        clock: 'manual',
        outputPath: path.join(tmpDir, 'one.mp4'),
        startedAt: Date.now(),
        bytes: 0,
        isCancelled: false,
        result: new Promise(() => {}),
        stop: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
      } as unknown as ScreenRecording
      resolveStart(fakeRecording)
      await firstStart
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('restores viewport and aborts without calling ScreenRecording.start when cancelAll() runs during fitViewport()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-r3-fit-cancel-'))
    try {
      let resolveResize!: () => void
      const resizeDeferred = new Promise<void>((resolve) => {
        resolveResize = resolve
      })
      let resizeCalls = 0
      const setViewportSize = vi.fn(async (_size: { width: number; height: number }) => {
        resizeCalls += 1
        if (resizeCalls === 1) {
          await resizeDeferred
        }
      })
      const page = createFakePage({
        viewportSize: () => ({ width: 1280, height: 800 }),
        setViewportSize,
      })
      const startSpy = vi.spyOn(ScreenRecording, 'start')
      const { api, onStart } = makeApi(tmpDir)

      const inFlight = api.start({ page, outputPath: 'one.mp4', codec: 'av1', clock: 'manual' })
      await api.cancelAll()
      resolveResize()

      await expect(inFlight).rejects.toThrow('Recording start cancelled')
      expect(startSpy).not.toHaveBeenCalled()
      expect(onStart).not.toHaveBeenCalled()
      // Second setViewportSize restores the original 1280x800 viewport
      expect(setViewportSize).toHaveBeenCalledTimes(2)
      expect(setViewportSize).toHaveBeenLastCalledWith({ width: 1280, height: 800 })
      await expect(api.stop({ page })).rejects.toThrow(/No active recording/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('cancels the newly started recording, restores viewport, and throws when cancelAll() runs during ScreenRecording.start()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-r3-start-cancel-'))
    try {
      const setViewportSize = vi.fn(async () => {})
      const page = createFakePage({
        viewportSize: () => ({ width: 1280, height: 800 }),
        setViewportSize,
      })
      let resolveStart!: (rec: ScreenRecording) => void
      const startDeferred = new Promise<ScreenRecording>((resolve) => {
        resolveStart = resolve
      })
      const startSpy = vi.spyOn(ScreenRecording, 'start').mockReturnValueOnce(startDeferred)
      const { api, onStart } = makeApi(tmpDir)

      const inFlight = api.start({ page, outputPath: 'one.mp4', codec: 'av1', clock: 'real' })
      // Yield so fitViewport completes and ScreenRecording.start is in-flight
      await new Promise((r) => setTimeout(r, 10))
      expect(startSpy).toHaveBeenCalledTimes(1)

      await api.cancelAll()

      const cancel = vi.fn(async () => {})
      const fakeRecording = {
        page,
        clock: 'real',
        outputPath: path.join(tmpDir, 'one.mp4'),
        startedAt: Date.now(),
        bytes: 0,
        isCancelled: false,
        result: new Promise(() => {}),
        stop: vi.fn(async () => {}),
        cancel,
      } as unknown as ScreenRecording
      resolveStart(fakeRecording)

      await expect(inFlight).rejects.toThrow('Recording start cancelled')
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(onStart).not.toHaveBeenCalled()
      // Viewport shrunk to 1280x720 then restored back to 1280x800
      expect(setViewportSize).toHaveBeenCalledTimes(2)
      expect(setViewportSize).toHaveBeenLastCalledWith({ width: 1280, height: 800 })
      await expect(api.stop({ page })).rejects.toThrow(/No active recording/)

      // Page is no longer stuck in `starting` and can start a real manual recording cleanly
      startSpy.mockRestore()
      const handle = await api.start({ page, outputPath: 'after.mp4', codec: 'av1', clock: 'manual' })
      expect(handle.isRecording).toBe(true)
      await api.cancelAll()
      expect(handle.isRecording).toBe(false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
