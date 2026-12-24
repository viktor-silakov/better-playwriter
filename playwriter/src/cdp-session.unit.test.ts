import { describe, expect, it, vi } from 'vitest'
import type { Page } from '@xmorse/playwright-core'
import { evaluateInPlaywriterWorld, getCDPSessionForPage } from './cdp-session.js'

function createFakePage() {
  let created = 0
  const getExistingCDPSession = vi.fn(async () => {
    created += 1
    return {
      id: created,
      send: vi.fn(async () => ({})),
      on: vi.fn(),
      off: vi.fn(),
      detach: vi.fn(async () => undefined),
    }
  })

  const page = {
    context: () => ({ getExistingCDPSession }),
    targetId: () => 'target-1',
  } as unknown as Page

  return { page, getExistingCDPSession }
}

describe('getCDPSessionForPage', () => {
  it('reuses the cached session and evicts it if detached', async () => {
    const { page, getExistingCDPSession } = createFakePage()

    const first = await getCDPSessionForPage({ page })
    const second = await getCDPSessionForPage({ page })
    expect(second).toBe(first)
    expect(getExistingCDPSession).toHaveBeenCalledTimes(1)

    await first.detach()

    const third = await getCDPSessionForPage({ page })
    expect(third).not.toBe(first)
    expect(getExistingCDPSession).toHaveBeenCalledTimes(2)
  })
})

describe('evaluateInPlaywriterWorld', () => {
  it('caches the isolated world per page, invalidates on navigation, and retries stale contexts', async () => {
    let nextContextId = 10
    let failFirstEvalForContext: number | null = null
    const navListeners: Array<(frame: unknown) => void> = []
    const mainFrame = { frameId: () => 'frame-main' }

    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: ++nextContextId }
      }
      if (method === 'Runtime.evaluate') {
        if (failFirstEvalForContext === params?.contextId) {
          failFirstEvalForContext = null
          throw new Error('Cannot find context with specified id')
        }
        return { result: { value: params?.contextId } }
      }
      return {}
    })

    const page = {
      context: () => ({
        getExistingCDPSession: async () => ({
          send,
          on: vi.fn(),
          off: vi.fn(),
          detach: vi.fn(async () => undefined),
        }),
      }),
      mainFrame: () => mainFrame,
      targetId: () => 'target-world',
      on: (event: string, listener: (frame: unknown) => void) => {
        if (event === 'framenavigated') navListeners.push(listener)
      },
    } as unknown as Page

    // First two calls reuse the same isolated world (only 1 Page.createIsolatedWorld).
    expect(await evaluateInPlaywriterWorld({ page, expression: '1' })).toBe(11)
    expect(await evaluateInPlaywriterWorld({ page, expression: '2' })).toBe(11)
    expect(send.mock.calls.filter(([m]) => m === 'Page.createIsolatedWorld')).toHaveLength(1)

    // Main-frame navigation invalidates the cached world.
    navListeners.forEach((fn) => fn(mainFrame))
    expect(await evaluateInPlaywriterWorld({ page, expression: '3' })).toBe(12)
    expect(send.mock.calls.filter(([m]) => m === 'Page.createIsolatedWorld')).toHaveLength(2)

    // A stale context error triggers one refresh and retry.
    failFirstEvalForContext = 12
    expect(await evaluateInPlaywriterWorld({ page, expression: '4' })).toBe(13)
    expect(send.mock.calls.filter(([m]) => m === 'Page.createIsolatedWorld')).toHaveLength(3)
  })
})
