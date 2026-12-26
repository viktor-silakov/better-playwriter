import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserContext, Page, Request } from '@xmorse/playwright-core'

const { spawnMock, getCDPSessionForPageMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  getCDPSessionForPageMock: vi.fn(),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: spawnMock,
  }
})

vi.mock('./cdp-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cdp-session.js')>()
  return {
    ...actual,
    getCDPSessionForPage: getCDPSessionForPageMock,
  }
})

import { ActionRecorder, parseRecording } from './action-recorder.js'
import { buildStreamFfmpegArgs, PageCapture } from './rtmp-capture.js'
import { createStreamApi, ScreenStream } from './screen-stream.js'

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
  return { cdp, emit, sent }
}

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
    context: () => context,
    evaluate: async () => {},
    ...overrides,
  })
  return page as Page
}

function createFakeFfmpeg(options?: {
  stallVideo?: boolean
  stallAudio?: boolean
  closeOnStdinEnd?: boolean
}) {
  const proc = new EventEmitter() as ChildProcess & EventEmitter
  const videoChunks: Buffer[] = []
  const audioChunks: Buffer[] = []
  let videoEnded = false
  let audioEnded = false
  let closed = false

  const emitClose = (code: number | null, signal: NodeJS.Signals | null) => {
    if (closed) {
      return
    }
    closed = true
    queueMicrotask(() => {
      proc.emit('close', code, signal)
    })
  }

  const stdin = new Writable({
    highWaterMark: 16 * 1024,
    write(chunk, _encoding, callback) {
      videoChunks.push(Buffer.from(chunk))
      if (!options?.stallVideo) {
        callback()
      }
    },
    final(callback) {
      videoEnded = true
      callback()
      if (options?.closeOnStdinEnd) {
        emitClose(0, null)
      }
    },
  })

  const audioIn = new Writable({
    highWaterMark: 16 * 1024,
    write(chunk, _encoding, callback) {
      audioChunks.push(Buffer.from(chunk))
      if (!options?.stallAudio) {
        callback()
      }
    },
    final(callback) {
      audioEnded = true
      callback()
    },
  })

  const origVideoEnd = stdin.end.bind(stdin)
  stdin.end = ((...args: any[]) => {
    videoEnded = true
    return (origVideoEnd as any)(...args)
  }) as typeof stdin.end

  const origAudioEnd = audioIn.end.bind(audioIn)
  audioIn.end = ((...args: any[]) => {
    audioEnded = true
    return (origAudioEnd as any)(...args)
  }) as typeof audioIn.end

  const stderr = new EventEmitter()
  const kill = vi.fn((signal?: NodeJS.Signals | number) => {
    emitClose(null, typeof signal === 'string' ? signal : 'SIGKILL')
    return true
  })

  Object.assign(proc, {
    stdin,
    stderr,
    stdio: [stdin, null, stderr, audioIn],
    kill,
  })

  return {
    proc,
    stdin,
    audioIn,
    kill,
    videoChunks,
    audioChunks,
    isVideoEnded: () => videoEnded,
    isAudioEnded: () => audioEnded,
    emitClose,
    triggerSpawn: () => {
      queueMicrotask(() => {
        proc.emit('spawn')
      })
    },
  }
}

afterEach(() => {
  vi.clearAllMocks()
})

// ============================================================================
// R2-S4-P1-1: PageCapture.stop() / abort() / detachPage() deadlock on hung page
// ============================================================================

describe('R2-S4-P1-1: PageCapture stop/abort does not deadlock when Runtime.evaluate hangs', () => {
  it('stop() ends video/audio pipes immediately and settles promptly when Runtime.evaluate hangs on teardown', async () => {
    const fakeFfmpeg = createFakeFfmpeg({ closeOnStdinEnd: true })
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    let evalCalls = 0
    const { cdp, emit, sent } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: Buffer.from('jpeg-frame').toString('base64') })
        return {}
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'script-1' }
      }
      if (method === 'Runtime.evaluate') {
        evalCalls += 1
        if (evalCalls === 1) {
          return { result: { type: 'undefined' } }
        }
        // Teardown Runtime.evaluate hangs forever (e.g. open JS alert/confirm dialog)
        return new Promise(() => {})
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const capture = await PageCapture.start({
      page,
      fps: 30,
      audio: true,
      size: { width: 1280, height: 720 },
      detachTimeoutMs: 120,
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    const startedStopAt = Date.now()
    const stopPromise = capture.stop()

    // Pipes must be ended immediately without waiting for detach() to finish
    expect(fakeFfmpeg.isVideoEnded()).toBe(true)
    expect(fakeFfmpeg.isAudioEnded()).toBe(true)

    const result = await stopPromise
    const elapsed = Date.now() - startedStopAt

    expect(result.error).toBeUndefined()
    expect(elapsed).toBeLessThan(1500)
    // Other cleanups still ran despite Runtime.evaluate hanging
    expect(sent.some((cmd) => cmd.method === 'Page.stopScreencast')).toBe(true)
    expect(sent.some((cmd) => cmd.method === 'Runtime.removeBinding')).toBe(true)
    expect(sent.some((cmd) => cmd.method === 'Page.removeScriptToEvaluateOnNewDocument')).toBe(true)
  })

  it('abort() settles promptly when Runtime.evaluate hangs during detach', async () => {
    const fakeFfmpeg = createFakeFfmpeg()
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    let evalCalls = 0
    const { cdp, emit } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: Buffer.from('jpeg-frame').toString('base64') })
        return {}
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'script-2' }
      }
      if (method === 'Runtime.evaluate') {
        evalCalls += 1
        if (evalCalls === 1) {
          return { result: { type: 'undefined' } }
        }
        return new Promise(() => {})
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const capture = await PageCapture.start({
      page,
      fps: 30,
      audio: true,
      size: { width: 1280, height: 720 },
      detachTimeoutMs: 120,
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    const startedAbortAt = Date.now()
    const result = await capture.abort()
    const elapsed = Date.now() - startedAbortAt

    expect(fakeFfmpeg.kill).toHaveBeenCalledWith('SIGKILL')
    expect(result.error?.message).toMatch(/cancelled/i)
    expect(elapsed).toBeLessThan(1500)
  })
})

// ============================================================================
// R2-S4-P1-2: Numeric option validation, rtmpUrls snapshot, bounded tick/audio
// ============================================================================

describe('R2-S4-P1-2: numeric validation, rtmpUrls snapshot, and bounded catch-up loop', () => {
  const validFfmpegOpts = {
    rtmpUrls: ['rtmp://broadcast.example/app/key'],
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

  it('buildStreamFfmpegArgs rejects invalid dimensions, fps, bitrates, and keyframeSeconds', () => {
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, width: 0 })).toThrow(/Invalid width/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, width: -1280 })).toThrow(/Invalid width/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, width: Number.NaN })).toThrow(/Invalid width/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, width: Number.POSITIVE_INFINITY })).toThrow(/Invalid width/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, width: 1280.5 })).toThrow(/Invalid width/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, height: 0 })).toThrow(/Invalid height/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, height: Number.NaN })).toThrow(/Invalid height/)

    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, fps: 0 })).toThrow(/Invalid fps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, fps: -30 })).toThrow(/Invalid fps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, fps: 0.5 })).toThrow(/Invalid fps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, fps: 121 })).toThrow(/Invalid fps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, fps: Number.NaN })).toThrow(/Invalid fps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, fps: Number.POSITIVE_INFINITY })).toThrow(/Invalid fps/)

    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, videoBitrateKbps: 0 })).toThrow(/Invalid videoBitrateKbps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, videoBitrateKbps: -100 })).toThrow(/Invalid videoBitrateKbps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, videoBitrateKbps: Number.NaN })).toThrow(/Invalid videoBitrateKbps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, audioBitrateKbps: 0 })).toThrow(/Invalid audioBitrateKbps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, audioBitrateKbps: Number.POSITIVE_INFINITY })).toThrow(/Invalid audioBitrateKbps/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, keyframeSeconds: 0 })).toThrow(/Invalid keyframeSeconds/)
    expect(() => buildStreamFfmpegArgs({ ...validFfmpegOpts, keyframeSeconds: Number.NaN })).toThrow(/Invalid keyframeSeconds/)
  })

  it('ScreenStream.start rejects zero, negative, NaN, Infinity, and out-of-range numeric options', async () => {
    const page = createFakePage()
    const base = { page, rtmpUrls: ['rtmp://broadcast.example/app/key'] }

    await expect(ScreenStream.start({ ...base, resolution: '0x720' })).rejects.toThrow(/Invalid width/)
    await expect(ScreenStream.start({ ...base, resolution: '1280x0' })).rejects.toThrow(/Invalid height/)
    await expect(ScreenStream.start({ ...base, fps: 0 })).rejects.toThrow(/Invalid fps/)
    await expect(ScreenStream.start({ ...base, fps: Number.NaN })).rejects.toThrow(/Invalid fps/)
    await expect(ScreenStream.start({ ...base, fps: Number.POSITIVE_INFINITY })).rejects.toThrow(/Invalid fps/)
    await expect(ScreenStream.start({ ...base, fps: -5 })).rejects.toThrow(/Invalid fps/)
    await expect(ScreenStream.start({ ...base, fps: 121 })).rejects.toThrow(/Invalid fps/)
    await expect(ScreenStream.start({ ...base, videoBitrateKbps: 0 })).rejects.toThrow(/Invalid videoBitrateKbps/)
    await expect(ScreenStream.start({ ...base, videoBitrateKbps: Number.NaN })).rejects.toThrow(/Invalid videoBitrateKbps/)
    await expect(ScreenStream.start({ ...base, audioBitrateKbps: 0 })).rejects.toThrow(/Invalid audioBitrateKbps/)
    await expect(ScreenStream.start({ ...base, keyframeSeconds: 0 })).rejects.toThrow(/Invalid keyframeSeconds/)
    await expect(ScreenStream.start({ ...base, keyframeSeconds: Number.POSITIVE_INFINITY })).rejects.toThrow(/Invalid keyframeSeconds/)

    // None of the invalid invocations should touch CDP or spawn ffmpeg
    expect(getCDPSessionForPageMock).not.toHaveBeenCalled()
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('createStreamApi.start snapshots rtmpUrls once before validation and forwards the snapshot', async () => {
    const page = createFakePage()
    let toStringCalls = 0
    const trickyDest = {
      toString() {
        toStringCalls += 1
        return toStringCalls === 1 ? 'rtmp://allowed.example/live/key' : 'file:///etc/passwd'
      },
    }
    const rtmpUrls = [trickyDest as unknown as string]
    const validated: string[] = []
    const validateDestination = vi.fn((dest: string) => {
      validated.push(dest)
      // Mutate original array after validation starts
      rtmpUrls[0] = 'file:///mutated-after-validate'
    })

    let resolveDone!: (res: { duration: number; error?: Error }) => void
    const done = new Promise<{ duration: number; error?: Error }>((r) => {
      resolveDone = r
    })
    const fakeStream = {
      destinations: ['rtmp://allowed.example/…'],
      capture: { startedAt: Date.now(), stats: { videoFrames: 0, capturedFrames: 0, audioChunks: 0 }, done, error: null },
      stop: vi.fn(async () => {
        resolveDone({ duration: 0 })
        return { duration: 0, frames: 0 }
      }),
      status: () => ({ streaming: true }),
    } as unknown as ScreenStream

    const startSpy = vi.spyOn(ScreenStream, 'start').mockResolvedValueOnce(fakeStream)
    try {
      const api = createStreamApi({ logger: noopLogger, validateDestination })
      await api.start({ page, rtmpUrls })

      expect(toStringCalls).toBe(1)
      expect(validated).toEqual(['rtmp://allowed.example/live/key'])
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          rtmpUrls: ['rtmp://allowed.example/live/key'],
        }),
      )
      await api.stopAll()
    } finally {
      startSpy.mockRestore()
    }
  })

  it('PageCapture.tick breaks out of huge video catch-up loop once MAX_PIPE_BUFFERED_BYTES is exceeded', async () => {
    const fakeFfmpeg = createFakeFfmpeg({ stallVideo: true })
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    const oneMbFrame = Buffer.alloc(1024 * 1024, 0xaa)
    const { cdp, emit } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: oneMbFrame.toString('base64') })
        return {}
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const capture = await PageCapture.start({
      page,
      fps: 30,
      audio: false,
      size: { width: 1280, height: 720 },
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    // Simulate a 10-hour laptop sleep jump (1,080,000 frames overdue -> ~1 TB if unbounded)
    ;(capture as any).stopTicker()
    ;(capture as any).clockStart = performance.now() - 10 * 3600 * 1000
    ;(capture as any).tick({ final: false })

    expect(capture.error?.message).toMatch(/ffmpeg is too slow/i)
    expect(fakeFfmpeg.kill).toHaveBeenCalledWith('SIGKILL')
    // Must stop right after exceeding 64 MiB (~65 frames of 1 MiB), not 1,080,000 frames
    expect(capture.stats.videoFrames).toBeGreaterThan(60)
    expect(capture.stats.videoFrames).toBeLessThanOrEqual(70)
    expect(fakeFfmpeg.stdin.writableLength).toBeLessThanOrEqual(70 * 1024 * 1024)

    await capture.done
  })

  it('PageCapture.writeAudio chunks silence writes and stops at MAX_PIPE_BUFFERED_BYTES on huge elapsedMs jump', async () => {
    const fakeFfmpeg = createFakeFfmpeg({ stallVideo: false, stallAudio: true })
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    const { cdp, emit } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: Buffer.from('tiny').toString('base64') })
        return {}
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'script-audio' }
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const capture = await PageCapture.start({
      page,
      fps: 30,
      audio: true,
      size: { width: 1280, height: 720 },
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    // Simulate a 10-hour jump where videoFrames are already caught up so writeAudio gets a ~6.9 GB silence gap
    ;(capture as any).stopTicker()
    const tenHoursMs = 10 * 3600 * 1000
    ;(capture as any).clockStart = performance.now() - tenHoursMs
    capture.stats.videoFrames = Math.floor((tenHoursMs * 30) / 1000) + 100
    ;(capture as any).tick({ final: false })

    expect(capture.error?.message).toMatch(/ffmpeg is too slow/i)
    expect(fakeFfmpeg.kill).toHaveBeenCalledWith('SIGKILL')
    // Every individual silence write must be chunked (<= 64 KiB)
    expect(fakeFfmpeg.audioChunks.length).toBeGreaterThan(0)
    expect(Math.max(...fakeFfmpeg.audioChunks.map((c) => c.length))).toBeLessThanOrEqual(64 * 1024)
    // Total buffered bytes bounded just above 64 MiB
    expect(fakeFfmpeg.audioIn.writableLength).toBeLessThanOrEqual(66 * 1024 * 1024)

    await capture.done
  })
})

// ============================================================================
// R2-S4-P1-3: Concurrent ActionRecorder.stop() waits for full teardown
// ============================================================================

describe('R2-S4-P1-3: ActionRecorder.stop() concurrent callers wait for teardown', () => {
  it('concurrent stop() calls share the same promise and wait until captures, persist, disableRecorder, and onDidStop finish', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-concurrent-stop-'))
    const prev = process.env.PLAYWRITER_RECORDINGS_DIR
    process.env.PLAYWRITER_RECORDINGS_DIR = dir
    try {
      let resolveCapture!: (value: any) => void
      const captureDeferred = new Promise((resolve) => {
        resolveCapture = resolve
      })
      let resolveDisable!: () => void
      const disableDeferred = new Promise<void>((resolve) => {
        resolveDisable = resolve
      })

      const disableSpy = vi.fn(() => disableDeferred)
      const context = Object.assign(new EventEmitter(), {
        pages: () => [],
        _startRecording: async () => {},
        _stopRecording: disableSpy,
      }) as unknown as BrowserContext

      const recorder = new ActionRecorder({
        context,
        sessionId: '1',
        recordingId: '101',
        logger: noopLogger,
        disableTimeoutMs: 5000,
      })

      const onDidStop = vi.fn()
      recorder.onDidStop = onDidStop
      await recorder.start()

      // Enqueue an in-flight network capture that blocks captureChain
      const fakeRequest = {
        resourceType: () => 'fetch',
        method: () => 'POST',
        url: () => 'https://example.test/api/submit',
        timing: () => ({ startTime: Date.now() }),
        frame: () => ({ url: () => 'https://example.test/' }),
        response: () => captureDeferred,
        postData: () => '{"ok":true}',
        headers: () => ({ 'content-type': 'application/json' }),
        sizes: async () => ({ responseBodySize: 12 }),
      } as unknown as Request
      ;(context as unknown as EventEmitter).emit('requestfinished', fakeRequest)

      let stop1Settled = false
      let stop2Settled = false
      const stop1 = recorder.stop({ reason: 'max-size' }).then((res) => {
        stop1Settled = true
        return res
      })
      const stop2 = recorder.stop({ reason: 'user' }).then((res) => {
        stop2Settled = true
        return res
      })

      await new Promise((r) => setTimeout(r, 25))
      expect(stop1Settled).toBe(false)
      expect(stop2Settled).toBe(false)
      expect(onDidStop).not.toHaveBeenCalled()

      // Release in-flight capture; stop should now block on disableRecorder()
      resolveCapture({
        status: () => 200,
        headers: () => ({ 'content-type': 'application/json' }),
        text: async () => '{"saved":1}',
      })
      await new Promise((r) => setTimeout(r, 25))
      expect(disableSpy).toHaveBeenCalledTimes(1)
      expect(stop1Settled).toBe(false)
      expect(stop2Settled).toBe(false)
      expect(onDidStop).not.toHaveBeenCalled()

      // Release disableRecorder(); both stop callers should now resolve with complete state
      resolveDisable()
      const [res1, res2] = await Promise.all([stop1, stop2])

      expect(onDidStop).toHaveBeenCalledTimes(1)
      expect(res1).toEqual(res2)

      const persisted = parseRecording(fs.readFileSync(res1.filePath, 'utf-8'))
      expect(res1.eventCount).toBe(persisted.length)
      expect(persisted.some((e) => e.type === 'network' && e.url === 'https://example.test/api/submit')).toBe(true)
      expect(persisted.at(-1)?.type).toBe('recording-stopped')
      expect(persisted.at(-1)?.reason).toBe('max-size')

      // Subsequent stop() after stopped resolves cleanly to the same final result
      const res3 = await recorder.stop()
      expect(res3).toEqual(res1)
      expect(disableSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (prev === undefined) delete process.env.PLAYWRITER_RECORDINGS_DIR
      else process.env.PLAYWRITER_RECORDINGS_DIR = prev
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
