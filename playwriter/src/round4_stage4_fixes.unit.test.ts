import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserContext, Page } from '@xmorse/playwright-core'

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
import { PageCapture } from './rtmp-capture.js'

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

function createFakeFfmpeg() {
  const proc = new EventEmitter() as ChildProcess & EventEmitter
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
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
  const audioIn = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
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
    stderr,
    kill,
    emitClose,
    triggerSpawn: () => {
      queueMicrotask(() => {
        proc.emit('spawn')
      })
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

// ============================================================================
// R4-S4-P1-1: PageCapture.start() cleans up & rejects when ffmpeg exits mid-attach
// ============================================================================

describe('R4-S4-P1-1: PageCapture.start() avoids ticker & hook leaks when ffmpeg exits during attachPage()', () => {
  it('rejects, never starts ticker, skips attachAudio, and drains screencast cleanups when ffmpeg exits during Page.startScreencast', async () => {
    const fakeFfmpeg = createFakeFfmpeg()
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    let resolveStartScreencast!: () => void
    const startScreencastDeferred = new Promise<void>((resolve) => {
      resolveStartScreencast = resolve
    })

    const { cdp, sent } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        // ffmpeg dies before Page.startScreencast finishes
        fakeFfmpeg.stderr.emit('data', Buffer.from('Connection refused\n'))
        fakeFfmpeg.emitClose(1, null)
        await startScreencastDeferred
        return {}
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const startPromise = PageCapture.start({
      page,
      fps: 30,
      audio: true,
      size: { width: 1280, height: 720 },
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    // Let ffmpeg close + its initial detach settle before resolving Page.startScreencast
    await new Promise((r) => setTimeout(r, 20))
    resolveStartScreencast()

    await expect(startPromise).rejects.toThrow(/ffmpeg exited with code 1/)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(sent.some((cmd) => cmd.method === 'Page.stopScreencast')).toBe(true)
    expect(sent.some((cmd) => cmd.method === 'Page.captureScreenshot')).toBe(false)
    expect(sent.some((cmd) => cmd.method === 'Runtime.addBinding')).toBe(false)
    expect(sent.some((cmd) => cmd.method === 'Page.addScriptToEvaluateOnNewDocument')).toBe(false)
    expect(sent.some((cmd) => cmd.method === 'Runtime.evaluate')).toBe(false)
    expect(cdp.listenerCount('Page.screencastFrame')).toBe(0)
    expect(cdp.listenerCount('Runtime.bindingCalled')).toBe(0)
    expect((page as unknown as EventEmitter).listenerCount('close')).toBe(0)
  })

  it('drains late cleanups pushed after close detach settled when ffmpeg exits mid-Runtime.addBinding', async () => {
    const fakeFfmpeg = createFakeFfmpeg()
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    let resolveAddBinding!: () => void
    const addBindingDeferred = new Promise<void>((resolve) => {
      resolveAddBinding = resolve
    })

    const { cdp, emit, sent } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: Buffer.from('jpeg-frame').toString('base64') })
        return {}
      }
      if (method === 'Runtime.addBinding') {
        // ffmpeg exits while Runtime.addBinding is in flight; close's detach() runs & settles
        // BEFORE Runtime.removeBinding cleanup is pushed onto pageCleanups
        fakeFfmpeg.emitClose(1, null)
        await addBindingDeferred
        return {}
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const startPromise = PageCapture.start({
      page,
      fps: 30,
      audio: true,
      size: { width: 1280, height: 720 },
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    // Wait so close handler's first detach() has already run and settled
    await new Promise((r) => setTimeout(r, 25))
    expect(sent.some((cmd) => cmd.method === 'Page.stopScreencast')).toBe(true)
    expect(sent.some((cmd) => cmd.method === 'Runtime.removeBinding')).toBe(false)

    // Now Runtime.addBinding finishes and pushes Runtime.removeBinding onto pageCleanups
    resolveAddBinding()

    await expect(startPromise).rejects.toThrow(/ffmpeg exited with code 1/)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    // Subsequent detach() inside abort() must drain the late-pushed Runtime.removeBinding cleanup
    expect(sent.some((cmd) => cmd.method === 'Runtime.removeBinding')).toBe(true)
    // Must not proceed to install the new-document script or evaluate the audio tap
    expect(sent.some((cmd) => cmd.method === 'Page.addScriptToEvaluateOnNewDocument')).toBe(false)
    expect(sent.some((cmd) => cmd.method === 'Runtime.evaluate')).toBe(false)
    expect(cdp.listenerCount('Page.screencastFrame')).toBe(0)
    expect(cdp.listenerCount('Runtime.bindingCalled')).toBe(0)
  })

  it('drains Page.removeScriptToEvaluateOnNewDocument and skips audio tap eval when ffmpeg exits mid-addScript', async () => {
    const fakeFfmpeg = createFakeFfmpeg()
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    let resolveAddScript!: (value: { identifier: string }) => void
    const addScriptDeferred = new Promise<{ identifier: string }>((resolve) => {
      resolveAddScript = resolve
    })

    const { cdp, emit, sent } = createMockCdpSession(async (method) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: Buffer.from('jpeg-frame').toString('base64') })
        return {}
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        fakeFfmpeg.emitClose(0, null)
        return await addScriptDeferred
      }
      return {}
    })
    getCDPSessionForPageMock.mockResolvedValue(cdp)

    const page = createFakePage()
    const startPromise = PageCapture.start({
      page,
      fps: 30,
      audio: true,
      size: { width: 1280, height: 720 },
      buildArgs: () => ['-f', 'null', '-'],
      logger: noopLogger,
    })

    await new Promise((r) => setTimeout(r, 25))
    resolveAddScript({ identifier: 'late-script-id' })

    await expect(startPromise).rejects.toThrow(/ffmpeg exited before the capture/i)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(sent.some((cmd) => cmd.method === 'Runtime.removeBinding')).toBe(true)
    expect(
      sent.some(
        (cmd) =>
          cmd.method === 'Page.removeScriptToEvaluateOnNewDocument' && cmd.params?.identifier === 'late-script-id',
      ),
    ).toBe(true)
    // Runtime.evaluate must NOT install __playwriterAudioTap(...) — only the teardown stop call is allowed
    const evals = sent.filter((cmd) => cmd.method === 'Runtime.evaluate')
    expect(evals.some((cmd) => String(cmd.params?.expression).includes('__playwriterAudioTap('))).toBe(false)
    expect(evals.some((cmd) => String(cmd.params?.expression).includes('__playwriterAudioTapStop?.('))).toBe(true)
  })
})

// ============================================================================
// R4-S4-P1-2: Malformed Runtime.bindingCalled payloads must not throw
// ============================================================================

describe('R4-S4-P1-2: Runtime.bindingCalled handlers reject untrusted non-string payloads without throwing', () => {
  it('PageCapture audio tap ignores {"pcm":1} and other non-string payloads without throwing', async () => {
    const fakeFfmpeg = createFakeFfmpeg()
    spawnMock.mockImplementation(() => {
      fakeFfmpeg.triggerSpawn()
      return fakeFfmpeg.proc
    })

    let bindingName = ''
    const { cdp, emit } = createMockCdpSession(async (method, params) => {
      if (method === 'Page.startScreencast') {
        emit('Page.screencastFrame', { data: Buffer.from('jpeg-frame').toString('base64') })
        return {}
      }
      if (method === 'Runtime.addBinding') {
        bindingName = params.name
        return {}
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'audio-script-1' }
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

    try {
      expect(bindingName).toMatch(/^__playwriterAudio_/)

      const badPayloads = [
        '{"pcm":1}',
        '{"pcm":true}',
        '{"pcm":{}}',
        '{"pcm":["abc"]}',
        '{"pcm":null}',
        '{"pcm":""}',
        'null',
        '123',
        '"raw-string"',
        '{not-json',
      ]
      for (const payload of badPayloads) {
        expect(() => emit('Runtime.bindingCalled', { name: bindingName, payload })).not.toThrow()
      }
      expect(capture.stats.audioChunks).toBe(0)

      // Valid base64 PCM string still works normally
      const validPayload = JSON.stringify({ pcm: Buffer.from([1, 2, 3, 4]).toString('base64') })
      expect(() => emit('Runtime.bindingCalled', { name: bindingName, payload: validPayload })).not.toThrow()
      expect(capture.stats.audioChunks).toBe(1)
    } finally {
      await capture.abort()
    }
  })

  it('ActionRecorder toast tap ignores {"text":1,"role":2} and sanitizes non-string/oversized role without throwing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-r4-toast-'))
    const prev = process.env.PLAYWRITER_RECORDINGS_DIR
    process.env.PLAYWRITER_RECORDINGS_DIR = dir
    try {
      let toastBindingName = ''
      const { cdp, emit } = createMockCdpSession(async (method, params) => {
        if (method === 'Runtime.addBinding') {
          toastBindingName = params.name
          return {}
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          return { identifier: 'toast-script-1' }
        }
        return {}
      })
      getCDPSessionForPageMock.mockResolvedValue(cdp)

      const page = createFakePage()
      const context = Object.assign(new EventEmitter(), {
        pages: () => [page],
        _startRecording: async () => {},
        _stopRecording: async () => {},
      }) as unknown as BrowserContext

      const recorder = new ActionRecorder({
        context,
        sessionId: '1',
        recordingId: '401',
        logger: noopLogger,
      })

      await recorder.start()
      expect(toastBindingName).toBe('__playwriterRecorderToast')

      const badPayloads = [
        '{"text":1,"role":2}',
        '{"text":{},"role":[]}',
        '{"text":true}',
        '{"text":""}',
        'null',
        '42',
        '"just-a-string"',
        '{broken',
      ]
      for (const payload of badPayloads) {
        expect(() => emit('Runtime.bindingCalled', { name: toastBindingName, payload })).not.toThrow()
      }

      // Valid string text with non-string role -> recorded with role undefined
      expect(() =>
        emit('Runtime.bindingCalled', {
          name: toastBindingName,
          payload: JSON.stringify({ text: 'Saved successfully', role: 2 }),
        }),
      ).not.toThrow()

      // Valid string text with oversized string role -> role truncated to 100 chars
      const longRole = 'r'.repeat(150)
      expect(() =>
        emit('Runtime.bindingCalled', {
          name: toastBindingName,
          payload: JSON.stringify({ text: 'Alert message', role: longRole }),
        }),
      ).not.toThrow()

      const result = await recorder.stop()
      const events = parseRecording(fs.readFileSync(result.filePath, 'utf-8'))
      const toasts = events.filter((e) => e.type === 'toast')

      expect(toasts).toHaveLength(2)
      expect(toasts[0]?.text).toBe('Saved successfully')
      expect(toasts[0]?.role).toBeUndefined()
      expect(toasts[1]?.text).toBe('Alert message')
      expect(typeof toasts[1]?.role).toBe('string')
      expect(String(toasts[1]?.role)).toBe(`${'r'.repeat(100)}… (50 more chars)`)
    } finally {
      if (prev === undefined) delete process.env.PLAYWRITER_RECORDINGS_DIR
      else process.env.PLAYWRITER_RECORDINGS_DIR = prev
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
