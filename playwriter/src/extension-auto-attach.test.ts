import { afterAll, beforeAll, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { AUTO_ATTACH_STORAGE_KEY } from './auto-attach-rules.js'
import { getExtensionsStatus } from './relay-client.js'
import { cleanupTestContext, getExtensionServiceWorker, setupTestContext, type TestContext } from './test-utils.js'

const port = 20108
const site = createServer((_, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' })
  response.end('<!doctype html><title>Example</title>')
})
let context: TestContext | null = null
let origin: string

beforeAll(async () => {
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`
  context = await setupTestContext({ port, tempDirPrefix: 'pw-auto-attach-', rememberConnections: true })
}, 120_000)

afterAll(async () => {
  await cleanupTestContext(context, null)
  site.close()
})

it('remembers manual connections and uses editable URL masks for future tabs', async () => {
  const worker = await getExtensionServiceWorker(context!.browserContext)
  const activeTargets = async () => (await getExtensionsStatus(port))[0]?.activeTargets
  const isTracked = (url: string) => worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === url)
    return tab?.id !== undefined && globalThis.getExtensionState().tabs.has(tab.id)
  }, url)

  const manualTab = await context!.browserContext.newPage()
  await manualTab.goto(`${origin}/manual?private=example`)
  await manualTab.bringToFront()
  const toggle = () =>
    worker.evaluate(async () => {
      const browser = globalThis as typeof globalThis & {
        toggleExtensionForActiveTab(): Promise<{ isConnected: boolean }>
      }
      return (await browser.toggleExtensionForActiveTab()).isConnected
    })
  await expect(toggle()).resolves.toBe(true)
  await expect
    .poll(() => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], AUTO_ATTACH_STORAGE_KEY))
    .toEqual({ masks: [`${origin}*`], remember: true, group: true })

  const automaticTab = await context!.browserContext.newPage()
  await automaticTab.goto(`${origin}/automatic`)
  await expect.poll(activeTargets).toBe(2)
  // Hold removal from the old group until the matching navigation has checked that group.
  const holdGroupRemoval = () => worker.evaluateHandle(() => {
    const ungroup = chrome.tabs.ungroup.bind(chrome.tabs)
    const getGroup = chrome.tabGroups.get.bind(chrome.tabGroups)
    const gate = Promise.withResolvers<void>()
    const checked = Promise.withResolvers<void>()
    let waiting = false
    chrome.tabs.ungroup = (async (ids: number | number[]) => {
      waiting = true
      await gate.promise
      return ungroup(ids)
    }) as typeof chrome.tabs.ungroup
    chrome.tabGroups.get = (async (id: number) => {
      const group = await getGroup(id)
      if (waiting) checked.resolve()
      return group
    }) as typeof chrome.tabGroups.get
    return {
      groupChecked: checked.promise,
      finish() {
        chrome.tabs.ungroup = ungroup
        chrome.tabGroups.get = getGroup
        gate.resolve()
      },
    }
  })
  const removal = await holdGroupRemoval()
  try {
    await automaticTab.goto('about:blank')
    await expect.poll(activeTargets).toBe(1)
    await automaticTab.goto(`${origin}/automatic`)
    await removal.evaluate((state) => state.groupChecked)
  } finally {
    await removal.evaluate((state) => state.finish())
    await removal.dispose()
  }
  await expect.poll(activeTargets).toBe(2)
  await automaticTab.bringToFront()
  await expect(toggle()).resolves.toBe(false)
  await automaticTab.goto(`${origin}/automatic-next`)

  const options = await context!.browserContext.newPage()
  await options.goto(new URL('src/profile-options.html', worker.url()).href)
  await expect.poll(() => options.locator('#masks').inputValue()).toBe(`${origin}*`)
  await options.locator('#masks').fill(`${origin}/chosen/*`)
  await options.locator('#remember').uncheck()
  await options.locator('#save-masks').click()
  await expect.poll(() => options.locator('#masks-status').textContent()).toContain('Saved')

  const newTab = await context!.browserContext.newPage()
  await newTab.goto(`${origin}/chosen/page`)
  // The original manual tab stays available. The manually disconnected tab
  // stays paused even after the new mask is installed.
  await automaticTab.goto(`${origin}/chosen/paused`)
  await expect.poll(() => isTracked(newTab.url())).toBe(true)
  expect(await isTracked(automaticTab.url())).toBe(false)
  await expect.poll(activeTargets).toBe(2)

  const secondTab = await context!.browserContext.newPage()
  await secondTab.goto(`${origin}/chosen/second`)
  await expect.poll(activeTargets).toBe(3)

  // Unchecking "Group auto-connected tabs" ungroups existing automatic tabs and
  // leaves newly auto-connected tabs out of the playwriter group.
  const tabGroupId = (url: string) => worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === url)
    return tab?.groupId ?? chrome.tabGroups.TAB_GROUP_ID_NONE
  }, url)
  const ungroupedId = await worker.evaluate(() => chrome.tabGroups.TAB_GROUP_ID_NONE)
  await expect.poll(() => tabGroupId(secondTab.url())).not.toBe(ungroupedId)
  await options.locator('#group').uncheck()
  await options.locator('#save-masks').click()
  await expect.poll(() => options.locator('#masks-status').textContent()).toContain('Saved')
  await expect.poll(() => tabGroupId(secondTab.url())).toBe(ungroupedId)

  const ungroupedAutoTab = await context!.browserContext.newPage()
  await ungroupedAutoTab.goto(`${origin}/chosen/ungrouped`)
  await expect.poll(activeTargets).toBe(4)
  expect(await isTracked(ungroupedAutoTab.url())).toBe(true)
  expect(await tabGroupId(ungroupedAutoTab.url())).toBe(ungroupedId)

  const pendingRemoval = await holdGroupRemoval()
  try {
    await options.locator('#masks').fill('')
    await options.locator('#save-masks').click()
    // Removing a rule disconnects all automatic tabs even if Chrome has yet to
    // finish removing the first one from its group. The manual tab stays attached.
    await expect.poll(activeTargets).toBe(1)
    expect(await isTracked(manualTab.url())).toBe(true)
  } finally {
    await pendingRemoval.evaluate((state) => state.finish())
    await pendingRemoval.dispose()
  }
})
