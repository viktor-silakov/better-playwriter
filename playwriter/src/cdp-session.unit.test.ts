import { describe, expect, it, vi } from 'vitest'
import type { Page } from '@xmorse/playwright-core'
import { getCDPSessionForPage } from './cdp-session.js'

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
