import { afterAll, beforeAll, expect, it } from 'vitest'
import { chromium } from '@xmorse/playwright-core'
import { cleanupTestContext, getExtensionServiceWorker, setupTestContext, type TestContext } from './test-utils.js'
import { getExtensionsStatus } from './relay-client.js'
import { getCdpUrl } from './utils.js'

const port = 19996
let context: TestContext | null = null

beforeAll(async () => {
  context = await setupTestContext({ port, tempDirPrefix: 'pw-tab-creation-' })
}, 120_000)

afterAll(async () => {
  await cleanupTestContext(context, null)
})

it.each([false, true])('reports debugger cancellation during tab creation (user activated: %s)', async (activate) => {
  const worker = await getExtensionServiceWorker(context!.browserContext)
  await expect.poll(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/extension/status`)
    const status = (await response.json()) as { inventoryReady?: boolean }
    return status.inventoryReady
  }).toBe(true)
  const browser = await chromium.connectOverCDP(getCdpUrl({ port }))
  const before = await worker.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id))

  await worker.evaluate((activate) => {
    const original = chrome.debugger.sendCommand
    Object.defineProperty(chrome.debugger, 'sendCommand', {
      configurable: true,
      value: async (debuggee: chrome.debugger.DebuggerSession, method: string, params?: object) => {
        if (method === 'Page.enable' && debuggee.tabId !== undefined) {
          Object.defineProperty(chrome.debugger, 'sendCommand', { value: original, configurable: true })
          if (activate) await chrome.tabs.update(debuggee.tabId, { active: true })
          const test = globalThis as typeof globalThis & { simulateDebuggerCancellation(tabId: number): void }
          test.simulateDebuggerCancellation(debuggee.tabId)
          throw new Error('Debugger is not attached to the tab.')
        }
        return original(debuggee, method, params)
      },
    })
  }, activate)

  await expect(browser.contexts()[0].newPage()).rejects.toThrow('Chrome canceled debugging')
  const after = await worker.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id))
  expect(after).toEqual(expect.arrayContaining(before))
  const newTabs = after.filter((tabId) => !before.includes(tabId))
  expect(newTabs).toHaveLength(activate ? 1 : 0)
  expect((await getExtensionsStatus(port))[0]?.activeTargets).toBe(0)
  await worker.evaluate(async (ids) => {
    for (const tabId of ids) {
      if (tabId !== undefined) await chrome.tabs.remove(tabId)
    }
  }, newTabs)

  const page = await browser.contexts()[0].newPage()
  try {
    expect(await page.evaluate(() => 2 + 3)).toBe(5)
  } finally {
    await page.close()
  }
})

it('ignores a queued group addition after debugger cancellation and accepts a later move', async () => {
  const worker = await getExtensionServiceWorker(context!.browserContext)
  await expect.poll(async () => {
    const result = await (await fetch(`http://127.0.0.1:${port}/extension/status`)).json() as { inventoryReady: boolean }
    return result.inventoryReady
  }).toBe(true)
  const browser = await chromium.connectOverCDP(getCdpUrl({ port }))
  const gate = await worker.evaluateHandle(() => {
    const group = chrome.tabs.group.bind(chrome.tabs)
    const send = chrome.debugger.sendCommand.bind(chrome.debugger)
    const grouped = Promise.withResolvers<number>()
    const cancelled = Promise.withResolvers<void>()
    const outcome = Promise.withResolvers<'ungrouped' | 'reattached'>()
    let cancelledId: number | undefined
    const observe = (id: number, change: chrome.tabs.TabChangeInfo) => {
      if (change.groupId === undefined) return
      if (change.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) grouped.resolve(id)
      else if (id === cancelledId) outcome.resolve('ungrouped')
    }
    chrome.tabs.onUpdated.addListener(observe)
    chrome.tabs.group = (async args => {
      const id = await group(args)
      // Chrome has changed membership, but the sync that requested it is still running.
      await cancelled.promise
      return id
    }) as typeof chrome.tabs.group
    chrome.debugger.sendCommand = (async (debuggee, method, params) => {
      const tabId = debuggee.tabId
      if (method === 'Page.enable' && typeof tabId === 'number') {
        if (cancelledId === undefined) {
          cancelledId = tabId
          await chrome.tabs.update(tabId, { active: true })
          if (await grouped.promise !== cancelledId) throw new Error('Unexpected grouped tab')
          const test = globalThis as typeof globalThis & { simulateDebuggerCancellation(id: number): void }
          test.simulateDebuggerCancellation(tabId)
          cancelled.resolve()
          throw new Error('Debugger is not attached to the tab.')
        }
        if (tabId === cancelledId) outcome.resolve('reattached')
      }
      return send(debuggee, method, params)
    }) as typeof chrome.debugger.sendCommand
    return {
      outcome: outcome.promise,
      tabId: () => cancelledId!,
      reset: () => {
        cancelled.resolve()
        chrome.tabs.onUpdated.removeListener(observe)
        chrome.tabs.group = group
        chrome.debugger.sendCommand = send
      },
    }
  })
  let id: number
  try {
    await expect(browser.contexts()[0].newPage()).rejects.toThrow('Chrome canceled debugging')
    expect(await gate.evaluate(g => g.outcome)).toBe('ungrouped')
    id = await gate.evaluate(g => g.tabId())
    expect(await worker.evaluate(id => globalThis.getExtensionState().tabs.has(id), id)).toBe(false)
  } finally {
    await gate.evaluate(g => g.reset())
    await gate.dispose()
  }

  const anchor = await browser.contexts()[0].newPage()
  try {
    await expect.poll(async () => {
      const groups = await worker.evaluate(async () => (await chrome.tabGroups.query({ title: 'playwriter' })).map(g => g.id))
      return groups[0]
    }).toBeDefined()
    await worker.evaluate(async id => {
      const [group] = await chrome.tabGroups.query({ title: 'playwriter' })
      await chrome.tabs.group({ tabIds: id, groupId: group.id })
    }, id)
    await expect.poll(() => worker.evaluate(id => globalThis.getExtensionState().tabs.get(id)?.state, id)).toBe('connected')
  } finally {
    await worker.evaluate(id => chrome.tabs.remove(id), id)
    await anchor.close()
  }
}, 30000)
