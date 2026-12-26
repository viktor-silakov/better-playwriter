import fs from 'node:fs'
import type { Page } from '@xmorse/playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as network from './network-requests.js'
import * as utils from './utils.js'
import { PlaywrightExecutor } from './executor.js'
import { createSimpleServer } from './test-utils.js'

describe('agent snapshot views', () => {
  let executor: PlaywrightExecutor

  beforeAll(() => {
    executor = new PlaywrightExecutor({
      cdpConfig: { headless: true },
      logger: { log() {}, error() {} },
    })
  })

  afterAll(async () => {
    await executor.dispose()
  })

  it('limits the default view, keeps late status text, and resolves a reference after an identical control is inserted', async () => {
    const buttons = Array.from({ length: 250 }, (_, index) => `<button>Item ${index}</button>`).join('')
    const fixture = `
      <main>
        <p>Visible reading text</p>
        <button id="original" onclick="document.body.dataset.clicked = 'original'">Test card</button>
        ${buttons}
        <div role="status">Ready for lookup</div>
      </main>
    `
    const first = await executor.execute(`
      state.page = await context.newPage()
      await state.page.setContent(${JSON.stringify(fixture)})
      return await snapshot({ page: state.page })
    `)
    expect(first.isError).toBe(false)
    expect(first.text.length).toBeLessThan(4200)
    expect(first.text).toContain('Ready for lookup')
    expect(first.text).toContain('snapshot lines omitted')
    expect(first.text).not.toContain('Visible reading text')
    const ref = first.text.match(/button "Test card" (@e\d+)/)?.[1]
    expect(ref).toBeDefined()

    const afterInsert = await executor.execute(`
      await state.page.locator('#original').evaluate((element) => {
        element.insertAdjacentHTML('beforebegin', '<button>Test card</button>')
      })
      const refreshed = await snapshot({ page: state.page, showDiffSinceLastCall: false })
      const target = await elementForRef({ page: state.page, ref: ${JSON.stringify(ref)} })
      await target.click()
      return { sameRef: refreshed.includes('Test card" ' + ${JSON.stringify(ref)}), clicked: await state.page.locator('body').getAttribute('data-clicked') }
    `)
    expect(afterInsert.isError).toBe(false)
    expect(afterInsert.text).toContain('sameRef: true')
    expect(afterInsert.text).toContain("clicked: 'original'")

    const compact = await executor.execute(`snapshot({ locator: state.page.locator('main'), mode: 'compact' })`)
    expect(compact.isError).toBe(false)
    expect(compact.text).toContain('Visible reading text')

    const stale = await executor.execute(`
      await state.page.goto('data:text/html,%3Cbutton%3ETest%20card%3C%2Fbutton%3E')
      const next = await snapshot({ page: state.page })
      if (next.includes('Test card" ' + ${JSON.stringify(ref)})) throw new Error('Old reference was reused')
      await elementForRef({ page: state.page, ref: ${JSON.stringify(ref)} })
    `)
    expect(stale.isError).toBe(true)
    expect(stale.text).toContain('Take a fresh snapshot.')
  })

  it('snapshots a page that keeps changing and leaves no DOM events behind', async () => {
    const result = await executor.execute(`
      state.busyPage = await context.newPage()
      await state.busyPage.setContent('<main><button>Busy action</button>' + '<span>cell</span>'.repeat(500) + '</main>')
      await state.busyPage.evaluate(() => {
        const cells = [...document.querySelectorAll('span')]
        let turn = 0
        const tick = () => {
          for (const cell of cells) { cell.textContent = 'cell ' + turn; cell.setAttribute('data-turn', String(turn)) }
          turn++
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      const cdp = await getCDPSession({ page: state.busyPage })
      let domEvents = 0
      const count = () => { domEvents++ }
      cdp.on('DOM.attributeModified', count)
      cdp.on('DOM.characterDataModified', count)
      cdp.on('DOM.childNodeInserted', count)
      const first = await snapshot({ page: state.busyPage, showDiffSinceLastCall: false })
      const second = await snapshot({ page: state.busyPage, showDiffSinceLastCall: false })
      await state.busyPage.waitForTimeout(500)
      const turns = await state.busyPage.evaluate(() => Number(document.querySelector('span').getAttribute('data-turn')))
      await state.busyPage.close()
      return { found: first.includes('Busy action') && second.includes('Busy action'), domEvents, pageKeptChanging: turns > 5 }
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    expect(result.text).toContain('found: true')
    expect(result.text).toContain('pageKeptChanging: true')
    // A few events can slip in while Chrome handles the disable right behind the document request
    const domEvents = Number(result.text.match(/domEvents: (\d+)/)?.[1])
    expect(domEvents).toBeLessThan(2000)
  })

  it('shows the control that replaces a quiet page shell at 570 ms', async () => {
    const server = await createSimpleServer({ routes: { '/replace': '<button>Preview</button>' } })
    const url = server.baseUrl + '/replace'
    const start = Date.now()
    let elapsed = 0
    let pollPage: Page | undefined
    const realSleep = utils.sleep
    const realActivity = network.getNetworkActivity
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => start + elapsed)
    const activity = vi.spyOn(network, 'getNetworkActivity').mockImplementation((page) => {
      if (page.url() !== url) return realActivity(page)
      // No requests follow the navigation. Advance the fixture clock on each requested polling delay.
      pollPage = page
      return { inFlight: 0, quietForMs: elapsed }
    })
    const sleeper = vi.spyOn(utils, 'sleep').mockImplementation(async (ms) => {
      const page = pollPage
      pollPage = undefined
      if (!page || page.isClosed()) return realSleep(ms)
      const previous = elapsed
      elapsed += ms
      if (previous < 570 && elapsed >= 570) {
        await page.locator('button').evaluate((button) => { button.textContent = 'Continue' })
      }
    })
    try {
      const result = await executor.execute(`
        const page = await context.newPage()
        try {
          await page.goto(${JSON.stringify(url)})
          return await snapshot({ page, showDiffSinceLastCall: false })
        } finally {
          await page.close()
        }
      `)
      expect(result.isError).toBe(false)
      expect(result.text).toContain('button "Continue"')
      expect(result.text).not.toContain('button "Preview"')
    } finally {
      sleeper.mockRestore()
      activity.mockRestore()
      clock.mockRestore()
      await server.close()
    }
  })

  it('waits for a single-page app to stop fetching before calling the page loaded', async () => {
    const fetching = (script: string) => `<title>App</title><div id="root"></div><script>${script}</script>`
    const server = await createSimpleServer({
      routes: {
        '/data': 'ok',
        // The shell fires load at once, then fetches for about a second before it shows anything.
        '/app': fetching(`
          let left = 7
          const next = () => fetch('/data?' + left).then(() => {
            if (--left > 0) return setTimeout(next, 150)
            document.querySelector('#root').innerHTML = '<button>Loaded</button>'
          })
          next()
        `),
        // Content is on screen at once, and the app keeps fetching in the background for good.
        '/busy': fetching(`document.querySelector('#root').innerHTML = '<button>Inbox</button>'; setInterval(() => fetch('/data?' + Date.now()), 100)`),
        // A shell with a menu, whose rows arrive 600 ms later while it keeps fetching.
        '/shell': fetching(`
          document.querySelector('#root').innerHTML = '<nav><a href="#m">Mail</a></nav><ul></ul>'
          setInterval(() => fetch('/data?' + Date.now()), 100)
          setTimeout(() => { document.querySelector('ul').innerHTML = Array.from({ length: 20 }, (_, i) => '<li><a href="#' + i + '">Message ' + i + '</a></li>').join('') }, 600)
        `),
        // A splash that fetches nothing for almost two seconds while the app's scripts start.
        '/splash': fetching(`document.querySelector('#root').insertAdjacentHTML('beforebegin', '<div style="display:none"><button>Hidden</button></div>'); setTimeout(() => { document.querySelector('#root').innerHTML = '<button>Chats</button>' }, 1800)`),
        '/heartbeat': fetching(`setInterval(() => fetch('/data?' + Date.now()), 100)`),
        // A sign-in hop: the first document is complete and quiet, then leaves for the real app.
        '/hop': '<title>Hop</title><script>setTimeout(() => location.replace("/app"), 300)</script>',
      },
    })
    try {
      const result = await executor.execute(`
        const appPage = await context.newPage()
        const loadedButtons = () => appPage.getByRole('button', { name: 'Loaded' }).count()
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/app')
        const shell = await waitForPageLoad({ page: appPage, quietMs: 0 })
        const shellButtons = await loadedButtons()
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/app')
        const app = await waitForPageLoad({ page: appPage })
        const appButtons = await loadedButtons()
        // The first example of the skill: go to the page, take a snapshot. It has to show the app.
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/app', { waitUntil: 'domcontentloaded' })
        const early = await snapshot({ page: appPage, waitForLoad: false })
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/app', { waitUntil: 'domcontentloaded' })
        const settled = await snapshot({ page: appPage })
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/busy', { waitUntil: 'domcontentloaded' })
        const busyStart = Date.now()
        const busy = await snapshot({ page: appPage })
        const busyMs = Date.now() - busyStart
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/shell', { waitUntil: 'domcontentloaded' })
        const rows = await snapshot({ page: appPage })
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/splash', { waitUntil: 'domcontentloaded' })
        const splash = await snapshot({ page: appPage })
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/hop')
        const hop = await waitForPageLoad({ page: appPage })
        const hopButtons = await loadedButtons()
        await appPage.goto(${JSON.stringify(server.baseUrl)} + '/heartbeat')
        const heartbeat = await waitForPageLoad({ page: appPage, timeout: 20000 })
        await appPage.close()
        return JSON.stringify({ shell, shellButtons, app, appButtons, early, settled, busy, busyMs, rows, splash, hop, hopButtons, heartbeat })
      `, { timeout: 40000 })
      expect(result.isError).toBe(false)
      const { shell, shellButtons, app, appButtons, early, settled, busy, busyMs, rows, splash, hop, hopButtons, heartbeat } = JSON.parse(result.text.replace('[return value] ', ''))
      expect(early).not.toContain('Loaded')
      expect(settled).toContain('button "Loaded"')
      // Content that holds still is enough: the snapshot does not wait out the background fetching.
      expect(busy).toContain('button "Inbox"')
      expect(busyMs).toBeLessThan(2500)
      // A shell that is still fetching gets time for its rows.
      expect(rows).toContain('Message 19')
      expect(splash).toContain('button "Chats"')
      // Without the quiet wait the page counts as loaded while it is still empty.
      expect({ success: shell.success, shellButtons }).toEqual({ success: true, shellButtons: 0 })
      expect({ success: app.success, appButtons }).toEqual({ success: true, appButtons: 1 })
      // A redirect in the middle of the wait leads to the page that counts.
      expect({ success: hop.success, hopButtons }).toEqual({ success: true, hopButtons: 1 })
      // A page that never stops fetching is still reported as loaded, after a bounded wait.
      expect(heartbeat).toMatchObject({ success: true, timedOut: false })
      expect(heartbeat.waitTimeMs).toBeGreaterThan(4000)
      expect(heartbeat.waitTimeMs).toBeLessThan(9000)
    } finally {
      await server.close()
    }
  }, 60000)

  it('names the ref or the other names of a role that getByRole did not find', async () => {
    const result = await executor.execute(`
      state.rolePage = await context.newPage()
      await state.rolePage.setContent('<main><div contenteditable aria-label="To"></div><button>New</button><button>Send</button></main>')
      return await snapshot({ page: state.rolePage, showDiffSinceLastCall: false })
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    expect(result.text).toMatch(/textbox "To" \[use ref\] @e\d+/)
    expect(result.text).toMatch(/button "New" @e\d+/)
    const sameName = await executor.execute(`await state.rolePage.getByRole('textbox', { name: /^To$/ }).click({ timeout: 500 })`, { timeout: 10000 })
    expect(sameName.text).toMatch(/Your last snapshot has textbox "To" @e\d+: Playwright gives that element another role, so use the ref\./)
    const byLabel = await executor.execute(`await state.rolePage.getByRole('textbox', { name: 'To' }).click({ timeout: 500 })`, { timeout: 10000 })
    expect(byLabel.text).toContain("page.getByLabel('To', { exact: true }) matches one element: use it.")
    const wrongName = await executor.execute(`await state.rolePage.getByRole('button', { name: 'New mail' }).click({ timeout: 500 })`, { timeout: 10000 })
    // Other tests of this file leave pages in state: their buttons are listed too.
    expect(wrongName.text).toMatch(/The page has \d+ named button elements: "New", "Send"/)
    const byPattern = await executor.execute(`await state.rolePage.getByRole('button', { name: /send it/i }).click({ timeout: 500 })`, { timeout: 10000 })
    expect(byPattern.text).toMatch(/The page has \d+ named button elements: "Send", "New"/)
    const noScope = await executor.execute(`await state.rolePage.getByRole('banner').getByRole('button').last().click({ timeout: 500 })`, { timeout: 10000 })
    expect(noScope.text).toContain('The page has no element with role banner, the scope of this locator.')
    await executor.execute(`await state.rolePage.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button disabled>Archive</button>'))`)
    const found = await executor.execute(`await state.rolePage.getByRole('button', { name: 'Archive' }).click({ timeout: 500 })`, { timeout: 10000 })
    expect(found.text).toContain('The locator found the element')
    expect(found.text).not.toContain('No element matched')
    // A guessed control name on a page that holds still stops in seconds, with the names the page has.
    const quiet = await executor.execute(`
      const started = Date.now()
      const message = await state.rolePage.getByRole('button', { name: /^Compose mail$/ }).waitFor({ timeout: 20000 }).catch((error) => error.message)
      return JSON.stringify({ message, ms: Date.now() - started })
    `, { timeout: 30000 })
    const stopped = JSON.parse(quiet.text.replace('[return value] ', ''))
    expect(stopped.message).toContain('has not changed for 3 s')
    expect(stopped.message).toMatch(/named button elements: .*"New"/)
    expect(stopped.ms).toBeLessThan(9000)
    const typo = await executor.execute(`
      const started = Date.now()
      const message = await state.rolePage.getByRole('button', { name: /^Sendd$/ }).waitFor({ timeout: 20000 }).catch((error) => error.message)
      return JSON.stringify({ message, ms: Date.now() - started })
    `, { timeout: 30000 })
    const near = JSON.parse(typo.text.replace('[return value] ', ''))
    expect(near.message).toContain('The page has button "Send", a letter or two away.')
    // A control that comes while the page keeps changing is waited for.
    const later = await executor.execute(`
      await state.rolePage.evaluate(() => {
        const timer = setInterval(() => document.body.insertAdjacentHTML('beforeend', '<span>tick</span>'), 400)
        setTimeout(() => { clearInterval(timer); document.body.insertAdjacentHTML('beforeend', '<button>Discard draft</button>') }, 6000)
      })
      await state.rolePage.getByRole('button', { name: 'Discard draft' }).waitFor({ timeout: 15000 })
      return 'came'
    `, { timeout: 30000 })
    expect(later.text).toContain('came')
    // A click on a missing control stops too, and the stopped click does not happen later.
    const clickMiss = await executor.execute(`
      const started = Date.now()
      const message = await state.rolePage.getByRole('button', { name: /^Compose mail$/ }).click({ timeout: 20000 }).catch((error) => error.message)
      const ms = Date.now() - started
      await state.rolePage.evaluate(() => {
        const button = document.createElement('button')
        button.textContent = 'Compose mail'
        button.onclick = () => { window.composeClicked = true }
        document.body.append(button)
      })
      await state.rolePage.waitForTimeout(1500)
      const clicked = await state.rolePage.evaluate(() => Boolean(window.composeClicked))
      await state.rolePage.evaluate(() => document.querySelectorAll('button').forEach((button) => button.textContent === 'Compose mail' && button.remove()))
      return JSON.stringify({ message, ms, clicked })
    `, { timeout: 30000 })
    const stoppedClick = JSON.parse(clickMiss.text.replace('[return value] ', ''))
    expect(stoppedClick.message).toContain('locator.click: No button named /^Compose mail$/')
    expect(stoppedClick.ms).toBeLessThan(9000)
    expect(stoppedClick.clicked).toBe(false)
    const cssMiss = await executor.execute(`
      const started = Date.now()
      const message = await state.rolePage.locator('#toolbar button').last().click({ timeout: 20000 }).catch((error) => error.message)
      return JSON.stringify({ message, ms: Date.now() - started })
    `, { timeout: 30000 })
    const stoppedCss = JSON.parse(cssMiss.text.replace('[return value] ', ''))
    expect(stoppedCss.message).toContain("locator.click: Nothing matches locator('#toolbar button').last()")
    expect(stoppedCss.ms).toBeLessThan(9000)
    const readMiss = await executor.execute(`
      const started = Date.now()
      const message = await state.rolePage.locator('#account').getAttribute('aria-label', { timeout: 20000 }).catch((error) => error.message)
      return JSON.stringify({ message, ms: Date.now() - started })
    `, { timeout: 30000 })
    const stoppedRead = JSON.parse(readMiss.text.replace('[return value] ', ''))
    expect(stoppedRead.message).toContain("locator.getAttribute: Nothing matches locator('#account')")
    expect(stoppedRead.ms).toBeLessThan(9000)
  }, 60000)

  it('shows what a field holds, except a password', async () => {
    const result = await executor.execute(`
      const fieldPage = await context.newPage()
      await fieldPage.setContent('<main><input aria-label="Title" value="Weekly notes"><input type="password" aria-label="Secret" value="hunter2"><div contenteditable aria-label="To">\u200B<span contenteditable="false">Ann Lee</span>; Bo Kim\u200B</div><select aria-label="Size"><option>Small</option><option selected>Large</option></select><input aria-label="Empty"></main>')
      const text = await snapshot({ page: fieldPage, showDiffSinceLastCall: false })
      await fieldPage.close()
      return text
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    expect(result.text).toMatch(/textbox "Title" \[value="Weekly notes"\]/)
    expect(result.text).toMatch(/textbox "To" \[value="Ann Lee; Bo Kim"\] \[use ref\]/)
    expect(result.text).toMatch(/combobox "Size" \[value="Large"\]/)
    expect(result.text).not.toContain('hunter2')
    expect(result.text).not.toMatch(/"Secret" \[value/)
    expect(result.text).not.toMatch(/"Empty" \[value/)
  }, 60000)

  it('getCleanHTML of a locator keeps the element\'s own attributes', async () => {
    const result = await executor.execute(`
      const rowPage = await context.newPage()
      await rowPage.setContent('<div role="listbox"><div role="option" data-key="k-1"><span>First</span></div></div>')
      const html = await getCleanHTML({ locator: rowPage.getByRole('option'), showDiffSinceLastCall: false })
      await rowPage.close()
      return html
    `, { timeout: 30000 })
    expect(result.text).toContain('data-key="k-1"')
    expect(result.text).toContain('First')
  }, 60000)

  it('openEachRow opens rows in screen order and reads the pane each fills', async () => {
    const result = await executor.execute(`
      const paneTest = await context.newPage()
      const rows = Array.from({ length: 30 }, (_, i) => '<div role="option" data-key="k' + i + '" style="height:30px">Row ' + i + '</div>').join('')
      await paneTest.setContent('<div role="listbox" aria-label="Rows" style="height:120px;overflow-y:auto">' + rows + '</div><div role="region" aria-label="Ribbon"><span id="ribbon"></span>' + 'Tools '.repeat(200) + '</div><main aria-label="Pane"><h2></h2><article></article></main>')
      await paneTest.evaluate(() => document.querySelectorAll('[role=option]').forEach((row, i) => row.addEventListener('click', () => {
        document.querySelectorAll('[role=option]').forEach((other) => other.removeAttribute('aria-selected'))
        row.setAttribute('aria-selected', 'true')
        document.querySelector('#ribbon').textContent = 'Selected ' + i
        setTimeout(() => { document.querySelector('h2').textContent = 'Subject ' + i }, 100)
        setTimeout(() => { const article = document.createElement('article'); article.textContent = i === 3 || i === 4 ? 'Same' : 'Body ' + i; document.querySelector('article').replaceWith(article) }, 300)
      })))
      const read = await openEachRow({ page: paneTest, count: 10 })
      await paneTest.close()
      return JSON.stringify(read)
    `, { timeout: 60000 })
    expect(result.isError).toBe(false)
    const read = JSON.parse(result.text.replace('[return value] ', ''))
    expect(read.map((row: { id: string }) => row.id)).toEqual(['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9'])
    expect(read.every((row: { fresh: boolean; from: string }) => row.fresh && row.from === 'body')).toBe(true)
    expect(result.text).not.toContain('After your actions')
    expect(read.map((row: { text: string }) => row.text)).toEqual(['Body 0', 'Body 1', 'Body 2', 'Same', 'Same', 'Body 5', 'Body 6', 'Body 7', 'Body 8', 'Body 9'])
  }, 90000)

  it('collectRows scrolls a history up and returns the newest rows in screen order', async () => {
    const result = await executor.execute(`
      const historyPage = await context.newPage()
      const rows = Array.from({ length: 60 }, (_, i) => '<div role="listitem" data-mid="m' + i + '" style="height:30px">Message ' + i + '</div>').join('')
      await historyPage.setContent('<div role="list" aria-label="Chat history" style="height:150px;overflow-y:auto">' + rows + '</div>')
      await historyPage.evaluate(() => { const list = document.querySelector('[role=list]'); list.scrollTop = list.scrollHeight })
      const collected = await collectRows({ page: historyPage, count: 50 })
      await historyPage.close()
      return JSON.stringify(collected.map((row) => row.text))
    `, { timeout: 60000 })
    expect(result.isError).toBe(false)
    const texts = JSON.parse(result.text.replace('[return value] ', ''))
    expect(texts).toHaveLength(50)
    expect(texts[0]).toBe('Message 10')
    expect(texts[49]).toBe('Message 59')
  }, 90000)

  it('openEachRow waits for a late body, skips dividers and marks reads to check', async () => {
    const result = await executor.execute(`
      const slowPage = await context.newPage()
      const rows = Array.from({ length: 8 }, (_, i) => (i === 2 ? '<div role="separator" style="height:20px">Yesterday</div>' : '') + '<div role="option" data-key="r' + i + '" style="height:30px">Row ' + i + (i === 5 ? ' Message body 1' : '') + '</div>').join('')
      await slowPage.setContent('<div role="listbox" aria-label="Inbox" style="height:120px;overflow-y:auto">' + rows + '</div><main aria-label="Reading"><h2></h2><article>Old</article></main>')
      await slowPage.evaluate(() => document.querySelectorAll('[role=option]').forEach((row, i) => row.addEventListener('click', () => {
        document.querySelector('article')?.remove()
        setTimeout(() => { document.querySelector('h2').textContent = 'Subject ' + i }, 100)
        // The body comes well after the header has held still for a second.
        setTimeout(() => { const article = document.createElement('article'); article.textContent = 'Message body ' + (i === 4 ? 3 : i === 5 ? 1 : i); document.querySelector('main').append(article) }, 2000)
      })))
      const read = await openEachRow({ page: slowPage, count: 6 })
      await slowPage.setContent('<div role="listbox" aria-label="Plain" style="height:90px;overflow-y:auto">' + Array.from({ length: 6 }, (_, i) => '<div role="option" data-key="p' + i + '" style="height:30px">Plain ' + i + '</div>').join('') + '</div><main aria-label="Text"></main>')
      await slowPage.evaluate(() => document.querySelectorAll('[role=option]').forEach((row, i) => row.addEventListener('click', () => {
        setTimeout(() => { document.querySelector('main').textContent = 'Plain body ' + i }, 200)
      })))
      const plain = await openEachRow({ page: slowPage, count: 2 })
      await slowPage.close()
      return JSON.stringify({ read, plain })
    `, { timeout: 90000 })
    expect(result.isError).toBe(false)
    const { read, plain } = JSON.parse(result.text.replace('[return value] ', ''))
    expect(read.map((row: { id: string }) => row.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5'])
    expect(read.map((row: { text: string }) => row.text)).toEqual(['Message body 0', 'Message body 1', 'Message body 2', 'Message body 3', 'Message body 3', 'Message body 1'])
    expect(read.map((row: { check?: string }) => row.check ?? '')).toEqual(['', '', '', '', 'same text as results[3]', ''])
    expect(plain.map((row: { text: string; check?: string }) => [row.text, row.check])).toEqual([
      ['Plain body 0', 'no separate body: the text is the whole pane'],
      ['Plain body 1', 'no separate body: the text is the whole pane'],
    ])
  }, 120000)

  it('collectRows tracks whole rows, not their parts with ids or nested items', async () => {
    const result = await executor.execute(`
      const chatPage = await context.newPage()
      const rows = Array.from({ length: 60 }, (_, i) => '<div role="listitem" data-mid="m' + i + '" style="height:40px"><span id="author-' + i + '">Ann</span> <span id="time-' + i + '">10:' + i + '</span><p id="body-' + i + '">Message ' + i + '</p><div role="listitem" id="reaction-' + i + '"></div></div>').join('')
      await chatPage.setContent('<div role="list" aria-label="Chat history" style="height:200px;overflow-y:auto">' + rows + '</div>')
      await chatPage.evaluate(() => { const list = document.querySelector('[role=list]'); list.scrollTop = list.scrollHeight })
      const collected = await collectRows({ list: chatPage.getByRole('list', { name: 'Chat history' }), count: 50 })
      await chatPage.close()
      return JSON.stringify(collected.map((row) => row.id))
    `, { timeout: 60000 })
    const ids = JSON.parse(result.text.replace('[return value] ', ''))
    expect(ids).toHaveLength(50)
    expect(ids[0]).toBe('m10')
    expect(ids[49]).toBe('m59')
  }, 90000)

  it('marks the current item of a set', async () => {
    const result = await executor.execute(`
      const navPage = await context.newPage()
      await navPage.setContent('<nav aria-label="Folders"><a href="#a" aria-current="page">Inbox</a><a href="#b" aria-current="false">Sent</a></nav>')
      const text = await snapshot({ page: navPage, showDiffSinceLastCall: false })
      await navPage.close()
      return text
    `, { timeout: 30000 })
    expect(result.text).toMatch(/link "Inbox" \[current\]/)
    expect(result.text).not.toMatch(/link "Sent" \[current\]/)
  }, 60000)

  it('counts page errors thrown while the page loads and shows those after it in full', async () => {
    const server = await createSimpleServer({ routes: { '/noisy': '<h1>Noisy</h1><script>setTimeout(() => { throw new Error("startup-noise") }, 0)</script>' } })
    try {
      const loaded = await executor.execute(`
        state.noisy = await context.newPage()
        await state.noisy.goto('${server.baseUrl}/noisy')
        await state.noisy.waitForTimeout(300)
        return 'ok'
      `, { timeout: 30000 })
      expect(loaded.text).toContain("[The page's scripts threw 1 error while it loaded, not your code")
      expect(loaded.text).not.toContain('startup-noise')
      const later = await executor.execute(`
        await new Promise((resolve) => setTimeout(resolve, 2200)) // not page.waitForTimeout: that would use up the once-a-session wait hint
        await state.noisy.evaluate(() => setTimeout(() => { throw new Error('after-load-error') }, 0))
        await state.noisy.waitForTimeout(300)
        await state.noisy.close()
        return 'ok'
      `, { timeout: 30000 })
      expect(later.text).toContain('[ERROR IN PAGE SCRIPT] after-load-error')
    } finally {
      await server.close()
    }
  }, 60000)

  it('gives the short scrolls note after an in-app address change and a renamed list', async () => {
    const result = await executor.execute(`
      const notePage = await context.newPage()
      const rows = Array.from({ length: 40 }, (_, i) => '<div role="option" data-id="n' + i + '" style="height:30px">Row ' + i + '</div>').join('')
      await notePage.setContent('<div role="listbox" aria-label="Messages none selected" style="height:120px;overflow-y:auto">' + rows + '</div>')
      const first = await snapshot({ page: notePage, showDiffSinceLastCall: false })
      await notePage.evaluate(() => { history.pushState({}, '', '#item'); document.querySelector('[role=listbox]').setAttribute('aria-label', 'Messages 1 selected') })
      const second = await snapshot({ page: notePage, showDiffSinceLastCall: false })
      await notePage.close()
      const note = (text) => text.split('\\n').find((line) => line.startsWith('[scrolls')) ?? ''
      return JSON.stringify({ first: note(first).includes('openEachRow('), second: note(second).includes("this page's first [scrolls] note") })
    `, { timeout: 30000 })
    expect(JSON.parse(result.text.replace('[return value] ', ''))).toEqual({ first: true, second: true })
  }, 60000)

  it('an early stop lists the names and points to the snapshot ref getByRole cannot see', async () => {
    const result = await executor.execute(`
      state.refPage = await context.newPage()
      await state.refPage.setContent('<button>New</button><div contenteditable aria-label="To"></div><input aria-label="Subject">')
      await snapshot({ page: state.refPage, showDiffSinceLastCall: false })
      return 'ok'
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    const guessed = await executor.execute(`await state.refPage.getByRole('button', { name: /^New mail/ }).click({ timeout: 20000 })`, { timeout: 30000 })
    expect(guessed.text).toContain('No button named /^New mail/')
    expect(guessed.text).toContain('"New"')
    expect(guessed.text).not.toContain('stopped: missing control')
    const field = await executor.execute(`await state.refPage.getByRole('textbox', { name: /^To/ }).click({ timeout: 20000 })`, { timeout: 30000 })
    expect(field.text).toContain('No textbox named /^To/')
    expect(field.text).toContain('page.getByLabel("To") finds one element: use it')
    // Other tests of this file leave pages with a "To" field in state: their refs may be listed too.
    expect(field.text).toMatch(/Your last snapshot has textbox "To" @e\d+.*: Playwright gives that element another role, so use the ref\./)
    await executor.execute('await state.refPage.close()')
  }, 90000)

  it('a locator that matched nothing names the elements that carry its words', async () => {
    await executor.execute(`
      state.wordsPage = await context.newPage()
      await state.wordsPage.setContent('<button>Save draft</button><a href="#d">Drafts</a><button>Send</button><p>Other</p>')
    `, { timeout: 30000 })
    const stopped = await executor.execute(`await state.wordsPage.locator('#draft-button').click({ timeout: 20000 })`, { timeout: 30000 })
    expect(stopped.text).toContain("Nothing matches locator('#draft-button')")
    expect(stopped.text).toContain('Elements with its words: button "Save draft", link "Drafts"')
    const timedOut = await executor.execute(`await state.wordsPage.locator('.send-now').click({ timeout: 800 })`, { timeout: 30000 })
    expect(timedOut.text).toContain('Elements with its words: button "Send"')
    await executor.execute('await state.wordsPage.close()')
  }, 60000)

  it('stops a missing control inside an iframe early and lists the names of that frame', async () => {
    const result = await executor.execute(`
      const framePage = await context.newPage()
      await framePage.setContent('<h1>Top</h1><iframe srcdoc="<button>Alpha</button><button>Beta</button>"></iframe>')
      await framePage.waitForTimeout(300)
      const frame = framePage.frames()[1]
      const started = Date.now()
      const message = await frame.getByRole('button', { name: 'Gamma' }).click({ timeout: 20000 }).catch((error) => error.message)
      await framePage.close()
      return JSON.stringify({ message, ms: Date.now() - started })
    `, { timeout: 40000 })
    const { message, ms } = JSON.parse(result.text.replace('[return value] ', ''))
    expect(message).toContain('No button named Gamma')
    expect(message).toMatch(/"Alpha"/)
    expect(ms).toBeLessThan(9000)
  }, 60000)

  it('shows the part a smaller snapshot cut off instead of "no changes"', async () => {
    const result = await executor.execute(`
      const bigPage = await context.newPage()
      await bigPage.setContent(Array.from({ length: 60 }, (_, i) => '<button>Button number ' + i + '</button>').join(''))
      const small = await snapshot({ page: bigPage, maxChars: 600 })
      const larger = await snapshot({ page: bigPage, maxChars: 6000 })
      const same = await snapshot({ page: bigPage, maxChars: 6000 })
      await bigPage.close()
      return JSON.stringify({ smallHasLast: small.includes('Button number 59'), largerHasLast: larger.includes('Button number 59'), sameNoChange: same.includes('No changes') })
    `, { timeout: 30000 })
    expect(JSON.parse(result.text.replace('[return value] ', ''))).toEqual({ smallHasLast: false, largerHasLast: true, sameNoChange: true })
  }, 60000)

  it('waitForSettled returns when the page holds still, and a long fixed wait says so once', async () => {
    const result = await executor.execute(`
      state.still = await context.newPage()
      await state.still.setContent('<h1>Still</h1>')
      const settled = await waitForSettled({ page: state.still })
      return JSON.stringify(settled)
    `, { timeout: 30000 })
    expect(JSON.parse(result.text.replace(/^[\s\S]*\[return value\] /, '')).waitedMs).toBeLessThan(2500)
    const waited = await executor.execute(`await state.still.waitForTimeout(3000)`, { timeout: 30000 })
    expect(waited.text).toMatch(/waitForTimeout\(3000\) went on \d\.\d s after the page stopped changing/)
    const again = await executor.execute(`await state.still.waitForTimeout(3000); await state.still.close()`, { timeout: 30000 })
    expect(again.text).not.toContain('went on')
  }, 60000)

  it('refuses a ref whose row a list reused for another item', async () => {
    const result = await executor.execute(`
      state.reuse = await context.newPage()
      await state.reuse.setContent('<div role="listbox" aria-label="Mail"><div role="option" data-convid="c1" tabindex="0">First mail</div><div role="option" data-convid="c2" tabindex="0">Second mail</div></div>')
      const text = await snapshot({ page: state.reuse, showDiffSinceLastCall: false })
      state.firstRef = text.match(/option "First mail".*?@(e\\d+)/)[1]
      await state.reuse.evaluate(() => { const row = document.querySelector('[data-convid=c1]'); row.dataset.convid = 'c9'; row.textContent = 'Ninth mail' })
      return await (await elementForRef({ page: state.reuse, ref: state.firstRef })).click().then(() => 'clicked', (error) => error.message)
    `, { timeout: 30000 })
    expect(result.text).toContain('Snapshot ref now shows another row: its data-convid changed')
    const same = await executor.execute(`
      const text = await snapshot({ page: state.reuse, showDiffSinceLastCall: false })
      const ref = text.match(/option "Second mail".*?@(e\\d+)/)[1]
      await (await elementForRef({ page: state.reuse, ref })).click()
      await state.reuse.close()
      return 'clicked'
    `, { timeout: 30000 })
    expect(same.text).toContain('clicked')
  }, 60000)

  it('says when a named form closes after an action', async () => {
    const result = await executor.execute(`
      state.formFx = await context.newPage()
      await state.formFx.setContent('<form aria-label="New message"><input aria-label="Subject"><button type="button" id="send">Send</button></form>')
      await state.formFx.evaluate(() => document.querySelector('#send').addEventListener('click', () => setTimeout(() => document.querySelector('form').remove(), 100)))
      return 'ready'
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    const sent = await executor.execute(`await state.formFx.getByRole('button', { name: 'Send' }).click()`, { timeout: 30000 })
    expect(sent.text).toContain('form "New message" closed')
    await executor.execute('await state.formFx.close()')
  }, 60000)

  it('says what an action changed, and that a click changed nothing', async () => {
    const setup = await executor.execute(`
      state.fx = await context.newPage()
      await state.fx.setContent('<button id="save">Save</button><button id="go">Go</button><button id="noop">Noop</button><div role="status" id="st"></div><div id="dlg" role="dialog" aria-label="Confirm" hidden>Sure?</div>')
      await state.fx.evaluate(() => {
        document.querySelector('#save').addEventListener('click', () => setTimeout(() => { document.querySelector('#st').textContent = 'Saved'; document.querySelector('#dlg').hidden = false }, 100))
        document.querySelector('#go').addEventListener('click', () => { location.hash = 'next' })
      })
      return 'ready'
    `, { timeout: 30000 })
    expect(setup.isError).toBe(false)
    const saved = await executor.execute(`await state.fx.locator('#save').click()`, { timeout: 30000 })
    expect(saved.text).toContain('[After your actions: status "Saved" · dialog "Confirm" opened]')
    const moved = await executor.execute(`await state.fx.getByRole('button', { name: 'Go' }).click()`, { timeout: 30000 })
    expect(moved.text).toMatch(/\[After your actions: URL \S* → \S*#next\]/)
    const quiet = await executor.execute(`await state.fx.locator('#noop').click(); return 'done'`, { timeout: 30000 })
    // A submit that did nothing at all is worth a line: agents read on as if it had worked.
    expect(quiet.text).toContain('[After your actions: nothing on the page changed]')
    const viaRef = await executor.execute(`
      await state.fx.evaluate(() => { document.querySelector('#dlg').hidden = true; document.querySelector('#st').textContent = '' ; document.querySelector('#noop').addEventListener('click', () => { document.querySelector('#st').textContent = 'Noted' }) })
      const text = await snapshot({ page: state.fx, showDiffSinceLastCall: false })
      const ref = text.match(/button "Noop" @(e\\d+)/)[1]
      await (await elementForRef({ page: state.fx, ref })).click()
    `, { timeout: 30000 })
    expect(viaRef.text).toContain('[After your actions: status "Noted"]')
    await executor.execute('await state.fx.close()')
  }, 60000)

  it.each([
    { availability: 'initially enabled', disabled: false },
    { availability: 'enabled after a delay', disabled: true },
  ])('reports a newly inserted status after a button ($availability) changes its caption', async ({ disabled }) => {
    const setup = await executor.execute(`
      state.receiptPage = await context.newPage()
      await state.receiptPage.setContent('<button${disabled ? ' disabled' : ''}>Submit</button>')
      await state.receiptPage.evaluate(() => {
        const button = document.querySelector('button')
        button.onclick = () => {
          button.textContent = 'Accepted'
          setTimeout(() => {
            const status = document.createElement('p')
            status.setAttribute('role', 'status')
            status.textContent = 'Receipt sent'
            document.body.append(status)
          }, 240)
        }
      })
    `)
    try {
      expect(setup.isError).toBe(false)
      const clicked = await executor.execute(`
        if (${disabled}) {
          await state.receiptPage.evaluate(() => setTimeout(() => { document.querySelector('button').disabled = false }, 500))
        }
        await state.receiptPage.getByRole('button').click()
      `)
      expect(clicked.isError).toBe(false)
      expect(clicked.text).toContain('status "Receipt sent"')
    } finally {
      await executor.execute('await state.receiptPage?.close()')
    }
  })

  it('checks live feedback after a delayed click and ignores a status that clears', async () => {
    const setup = await executor.execute(`
      state.feedback = await context.newPage()
      await state.feedback.setContent('<button disabled>Apply</button><p role="status"></p>')
      await state.feedback.evaluate(() => {
        const button = document.querySelector('button')
        const status = document.querySelector('p')
        let clicks = 0
        button.onclick = () => {
          ++clicks
          status.setAttribute('aria-busy', 'true')
          setTimeout(() => status.textContent = 'Working', 20)
          setTimeout(() => { status.textContent = clicks === 1 ? 'Complete' : ''; status.removeAttribute('aria-busy') }, 260)
        }
      })
    `)
    expect(setup.isError).toBe(false)
    try {
      const completed = await executor.execute(`
        await state.feedback.evaluate(() => { setTimeout(() => document.querySelector('button').disabled = false, 600) })
        await state.feedback.getByRole('button').click()
      `)
      expect(completed.text).toContain('status "Complete"')
      const cleared = await executor.execute(`
        await state.feedback.evaluate(() => document.querySelector('p').textContent = '')
        await state.feedback.getByRole('button').click()
      `)
      expect(cleared.text).toContain('nothing on the page changed')
      expect(cleared.text).not.toContain('Working')
    } finally {
      await executor.execute('await state.feedback.close()')
    }
  }, 30000)

  it('shows in full an error after a click that changes the address without a reload', async () => {
    const result = await executor.execute(`
      state.spa = await context.newPage()
      await state.spa.setContent('<button id="open">Open</button>')
      await state.spa.evaluate(() => document.querySelector('#open').addEventListener('click', () => { history.pushState({}, '', '#item'); setTimeout(() => { throw new Error('click-error') }, 0) }))
      await state.spa.waitForTimeout(2200)
      await state.spa.locator('#open').click()
      await state.spa.waitForTimeout(300)
      return 'ok'
    `, { timeout: 30000 })
    expect(result.text).toContain('[ERROR IN PAGE SCRIPT] click-error')
    await executor.execute('await state.spa.close()')
  }, 60000)

  it('says when a navigation ends on another host', async () => {
    const server = await createSimpleServer({
      routes: {
        '/start': "<script>location.href = location.href.replace('127.0.0.1', 'localhost').replace('/start', '/landing')</script>",
        '/landing': '<h1>Landing</h1>',
      },
    })
    try {
      const result = await executor.execute(`
        state.hostPage = await context.newPage()
        await state.hostPage.goto('${server.baseUrl}/start', { waitUntil: 'domcontentloaded' })
        await state.hostPage.waitForURL(/landing/)
        return 'ok'
      `, { timeout: 30000 })
      expect(result.text).toMatch(/Navigation to 127\.0\.0\.1:\d+ ended on localhost:\d+\./)
      await executor.execute('await state.hostPage.close()')
    } finally {
      await server.close()
    }
  }, 60000)

  it('takes a Locator passed as the page as the scope', async () => {
    const result = await executor.execute(`
      const scopePage = await context.newPage()
      await scopePage.setContent('<nav><button>Outside</button></nav><form aria-label="Lookup"><button>Inside</button></form>')
      const text = await snapshot({ page: scopePage.getByRole('form'), showDiffSinceLastCall: false })
      const ref = text.match(/@e\\d+/)?.[0]
      const button = await elementForRef({ page: scopePage, ref })
      if (await button.textContent() !== 'Inside') throw Error('Scoped ref resolved to another element')
      await scopePage.close()
      return text
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    expect(result.text).toContain('Inside')
    expect(result.text).not.toContain('Outside')
  }, 60000)

  it('says when every row of a scrolling list has the same aria-posinset', async () => {
    const result = await executor.execute(`
      const listPage = await context.newPage()
      const rows = Array.from({ length: 40 }, (_, i) => '<div role="option" aria-posinset="0" data-id="r' + i + '" style="height:30px">Row ' + i + '</div>').join('')
      await listPage.setContent('<div style="height:120px;overflow-y:auto"><div role="listbox" aria-label="Rows">' + rows + '</div></div>')
      const text = await snapshot({ page: listPage, mode: 'compact', showDiffSinceLastCall: false })
      await listPage.close()
      return text.split('\\n').filter((line) => line.startsWith('[scrolls')).join('\\n')
    `, { timeout: 30000 })
    expect(result.text).toContain('Every row has aria-posinset="0", so it gives no order: keep rows in screen order.')
  }, 60000)

  it('notes a list that scrolls inside the page and explains an index past the last row', async () => {
    const result = await executor.execute(`
      const listPage = await context.newPage()
      const rows = Array.from({ length: 40 }, (_, i) => '<div role="option" data-id="row-' + i + '" style="height:30px">Row ' + (i + 1) + '</div>').join('')
      await listPage.setContent('<main><div style="height:120px;overflow-y:auto"><div role="listbox" aria-label="Rows">' + rows + '</div></div><ul><li>One</li><li>Two</li></ul></main>')
      state.listPage = listPage
      const whole = await snapshot({ page: listPage, mode: 'compact', showDiffSinceLastCall: false })
      const scoped = await snapshot({ locator: listPage.getByRole('listbox'), mode: 'compact', showDiffSinceLastCall: false })
      return JSON.stringify({ whole: whole.split('\\n').filter((line) => line.startsWith('[scrolls')), scoped: scoped.split('\\n').filter((line) => line.startsWith('[scrolls')) })
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    const { whole, scoped } = JSON.parse(result.text.replace('[return value] ', ''))
    expect(whole).toMatchInlineSnapshot(`
      [
        "[scrolls: listbox "Rows" has 40 rows in the page and shows 10% of its height. More rows load as it scrolls: await scrollRegion({ locator: page.getByRole('listbox', { name: /^Rows/ }).first(), by: 1500 }) to go down. Track rows by their data-id attribute. To open each row and read the pane it fills: await openEachRow({ list: page.getByRole('listbox', { name: /^Rows/ }).first(), key: 'data-id', count: 10 }), with --timeout 60000. To collect rows: await collectRows({ list: page.getByRole('listbox', { name: /^Rows/ }).first(), key: 'data-id', count: 100 }).]",
      ]
    `)
    expect(scoped).toEqual([
      '[scrolls: listbox "Rows" has 40 rows in the page and shows 10% of its height. Rows carry data-id. Its scrollRegion, openEachRow and collectRows calls are in this page\'s first [scrolls] note.]',
    ])
    // The whole note comes once per document; later snapshots, searches too, get its first sentence.
    const searches = await executor.execute(`
      const first = await snapshot({ page: state.listPage, search: /Row 1/ })
      const second = await snapshot({ page: state.listPage, search: /Row 2/ })
      return JSON.stringify({ short: [first, second].every((text) => text.includes("this page's first [scrolls] note")), full: first.includes('openEachRow(') })
    `, { timeout: 30000 })
    expect(JSON.parse(searches.text.replace('[return value] ', ''))).toEqual({ short: true, full: false })
    // The scroller is the wrapper above the listbox, and a plain labelled div counts as a list too.
    const scrolled = await executor.execute(`
      const down = await scrollRegion({ locator: state.listPage.getByRole('listbox'), by: 300 })
      const again = await scrollRegion({ locator: state.listPage.getByRole('option').first(), by: 100000 })
      await state.listPage.setContent('<div aria-label="Thread" style="height:100px;overflow-y:auto"><div><div style="height:300px"></div><div>' + Array.from({ length: 30 }, (_, i) => (i % 3 ? '<div data-mid="m' + i + '" style="height:30px">Message ' + i + '</div>' : '<div style="height:30px">Day ' + i + '</div>')).join('') + '</div><div style="height:200px"></div></div></div>')
      const plain = await snapshot({ page: state.listPage, mode: 'compact', showDiffSinceLastCall: false })
      return JSON.stringify({ down, again, plain: plain.split('\\n').filter((line) => line.startsWith('[scrolls')) })
    `, { timeout: 30000 })
    expect(scrolled.isError).toBe(false)
    const { down, again, plain } = JSON.parse(scrolled.text.replace('[return value] ', ''))
    expect(down).toMatchObject({ scrolled: true, top: 300, atStart: false, atEnd: false })
    expect(again).toMatchObject({ scrolled: true, atEnd: true })
    expect(plain).toMatchInlineSnapshot(`
      [
        "[scrolls: div "Thread" has 30 rows in the page and shows 7% of its height. More rows load as it scrolls: await scrollRegion({ locator: page.getByLabel(/^Thread/).first(), by: 1500 }) to go down. Track rows by their data-mid attribute (20 of 30 rows have it; tracking by it leaves out the others, often dividers or headers). To open each row and read the pane it fills: await openEachRow({ list: page.getByLabel(/^Thread/).first(), key: 'data-mid', count: 10 }), with --timeout 60000. To collect rows: await collectRows({ list: page.getByLabel(/^Thread/).first(), key: 'data-mid', count: 100 }).]",
      ]
    `)
    await executor.execute(`
      const rows = Array.from({ length: 40 }, (_, i) => '<div role="option" style="height:30px">Row ' + (i + 1) + '</div>').join('')
      await state.listPage.setContent('<main><div style="height:120px;overflow-y:auto"><div role="listbox" aria-label="Rows">' + rows + '</div></div></main>')
    `)
    const miss = await executor.execute(`await state.listPage.getByRole('option').nth(60).click({ timeout: 500 })`, { timeout: 10000 })
    expect(miss.isError).toBe(true)
    expect(miss.text).toContain('check count() first')
    const keyed = await executor.execute(`await state.listPage.evaluate(() => document.querySelectorAll('[role=option]').forEach((row, i) => { row.dataset.id = 'row-' + i; row.dataset.pos = '0' }))`)
    expect(keyed.isError).toBe(false)
    const badValue = await executor.execute(`await state.listPage.locator('[role=option][data-id="row-1"][data-pos="1"]').click({ timeout: 500 })`, { timeout: 10000 })
    expect(badValue.text).toContain('Without the value of [data-pos] it matches 1 element: that value is wrong.')
    const noList = await executor.execute(`
      const started = Date.now()
      const message = await scrollRegion({ locator: state.listPage.getByRole('grid'), by: 100 }).catch((error) => error.message)
      return JSON.stringify({ message, ms: Date.now() - started })
    `, { timeout: 30000 })
    const { message, ms } = JSON.parse(noList.text.replace('[return value] ', ''))
    expect(message).toContain('scrollRegion: the locator matched 0 elements')
    expect(ms).toBeLessThan(4000)
  }, 60000)

  it('searches with refs, fails fast on an empty scope, and points to the ref when a role finds nothing', async () => {
    const result = await executor.execute(`
      const formPage = await context.newPage()
      await formPage.setContent('<main><p>Quarterly report is ready</p><div contenteditable aria-label="To"></div><button>Send</button></main>')
      const found = await snapshot({ page: formPage, search: 'send' })
      const text = await snapshot({ page: formPage, search: /quarterly/i })
      const started = Date.now()
      const empty = await snapshot({ locator: formPage.getByRole('navigation') }).catch((error) => error.message)
      const emptyMs = Date.now() - started
      state.formPage = formPage
      return JSON.stringify({ found, text, empty, emptyMs })
    `, { timeout: 30000 })
    expect(result.isError).toBe(false)
    const { found, text, empty, emptyMs } = JSON.parse(result.text.replace('[return value] ', ''))
    expect(found).toMatch(/button "Send" @e\d+/)
    expect(found).not.toContain('role=')
    expect(text).toContain('Quarterly report is ready')
    expect(empty).toContain('snapshot: the locator matched 0 elements')
    expect(emptyMs).toBeLessThan(4000)
    const miss = await executor.execute(`await state.formPage.getByRole('textbox', { name: 'Recipient' }).click({ timeout: 500 })`, { timeout: 10000 })
    expect(miss.isError).toBe(true)
    expect(miss.text).toContain('act on its ref instead')
    expect(miss.text).toContain('page.getByLabel(name, { exact: true })')
    // A search in between does not count as having seen the page: the next snapshot still shows what changed.
    const afterSearch = await executor.execute(`
      await state.formPage.setContent('<button aria-expanded="false" onclick="this.setAttribute(\\'aria-expanded\\', \\'true\\')">Apps</button><p>Text</p>')
      await snapshot({ page: state.formPage, mode: 'compact', showDiffSinceLastCall: false })
      await state.formPage.getByRole('button', { name: 'Apps' }).click()
      await snapshot({ page: state.formPage, search: 'no such thing' })
      const next = await snapshot({ page: state.formPage, mode: 'compact' })
      await state.formPage.setContent('<main><p>Quarterly report is ready</p><div contenteditable aria-label="To"></div><button>Send</button></main>')
      return next
    `, { timeout: 10000 })
    expect(afterSearch.text).toContain('[expanded]')
    // A panel the page hides from assistive technology while showing it: the snapshot says where it is.
    const hidden = await executor.execute(`
      await state.formPage.setContent('<button>Apps</button><div role="dialog" aria-hidden="true"><button>Files</button><button>Mail</button></div><div aria-hidden="true" style="display:none"><button>A</button><button>B</button></div>')
      const withPanel = await snapshot({ page: state.formPage, showDiffSinceLastCall: false })
      const panel = await getCleanHTML({ locator: state.formPage.locator('div[role="dialog"][aria-hidden="true"]'), showDiffSinceLastCall: false })
      await state.formPage.setContent('<main><p>Quarterly report is ready</p><div contenteditable aria-label="To"></div><button>Send</button></main>')
      return JSON.stringify({ withPanel, panel })
    `, { timeout: 10000 })
    const { withPanel, panel } = JSON.parse(hidden.text.replace('[return value] ', ''))
    expect(withPanel).not.toContain('"Files"')
    expect(withPanel.match(/visible region not included/g)).toHaveLength(1)
    expect(withPanel).toContain(`getCleanHTML({ locator: page.locator('div[role="dialog"][aria-hidden="true"]') })`)
    expect(panel).toContain('Mail')
    // A styled checkbox: the input sits under its own drawn mark.
    const styled = await executor.execute(`
      await state.formPage.setContent('<label style="position:relative;display:block;width:24px;height:24px"><input type="checkbox" aria-label="Select row" style="position:absolute;inset:0;margin:0;opacity:0"><span style="position:absolute;inset:0;background:#ccc"></span></label><button>Other</button>')
      const ref = /checkbox "Select row"[^@]*(@e\\d+)/.exec(await snapshot({ page: state.formPage, showDiffSinceLastCall: false }))[1]
      const box = await elementForRef({ ref, page: state.formPage })
      await box.click({ timeout: 2000 })
      const checked = await state.formPage.getByLabel('Select row').isChecked()
      await state.formPage.setContent('<main><p>Quarterly report is ready</p><div contenteditable aria-label="To"></div><button>Send</button></main>')
      return checked
    `, { timeout: 15000 })
    expect(styled.text).toContain('true')
    // A file list: the row's selection cell lies over its own checkbox and toggles it.
    const cell = await executor.execute(`
      await state.formPage.setContent('<div role="row"><div role="gridcell" onclick="this.querySelector(\\'input\\').checked = true" style="width:32px;height:32px"><input type="checkbox" aria-label="Select file" style="pointer-events:none"></div><div role="gridcell"><button>report.txt</button></div></div>')
      const ref = /checkbox "Select file"[^@]*(@e\\d+)/.exec(await snapshot({ page: state.formPage, showDiffSinceLastCall: false }))[1]
      await (await elementForRef({ ref, page: state.formPage })).click({ timeout: 2000 })
      const checked = await state.formPage.getByLabel('Select file').isChecked()
      await state.formPage.setContent('<main><p>Quarterly report is ready</p><div contenteditable aria-label="To"></div><button>Send</button></main>')
      return checked
    `, { timeout: 15000 })
    expect(cell.text).toContain('true')
    const html = await executor.execute(`
      const ref = /button "Send" (@e\\d+)/.exec(await snapshot({ page: state.formPage, showDiffSinceLastCall: false }))[1]
      return await getCleanHTML({ ref, page: state.formPage, showDiffSinceLastCall: false })
    `, { timeout: 10000 })
    expect(html.text).toContain('<button>Send</button>')
    // Covered with no dialog open: a hover-only control, reachable from the keyboard.
    const hover = await executor.execute(`
      await state.formPage.setContent('<button>More</button><div role="dialog" aria-label="Details" style="position:fixed;inset:0"></div><div role="dialog" aria-modal="true" aria-label="Closed" style="visibility:hidden;position:fixed;inset:0"></div>')
      await state.formPage.getByRole('button', { name: 'More' }).click({ timeout: 800 })
    `, { timeout: 10000 })
    // A side panel with the dialog role is not a modal: the hint must not blame it.
    expect(hover.text).not.toContain('covered by the dialog')
    expect(hover.text).toContain('Another element covers the target and no dialog is open. Inspect the covered area with a screenshot.')
    // A click under an open dialog names the dialog, not only the backdrop's markup.
    const covered = await executor.execute(`
      await state.formPage.setContent('<button>Save</button><div role="dialog" aria-modal="true" aria-label="Discard draft?" style="position:fixed;inset:0;background:#fff"><button>Cancel</button></div>')
      await state.formPage.getByRole('button', { name: 'Save' }).click({ timeout: 800 })
    `, { timeout: 10000 })
    expect(covered.text).toContain('covered by the dialog "Discard draft?"')
    expect(covered.text).not.toContain('\u001b[')
    await executor.execute('await state.formPage.close()')
  }, 60000)

it('stops early on a read-only field and on a target a modal covers, and names the other role or field', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<a href="#home">Home</a><input aria-label="Email" readonly><div id="logout" onclick="1"><button>Logout</button></div><label>First Name <span></span></label><input placeholder="First Name"><button id="under">Behind</button><div role="dialog" aria-label="Thanks" style="position:fixed;inset:0;background:#fff8">Thanks for submitting</div>')
      const run = async (action) => { const started = Date.now(); const message = await action().catch((error) => error.message); return { message, ms: Date.now() - started } }
      const readonly = await run(() => p.getByLabel('Email').fill('a@example.com', { timeout: 20000 }))
      const covered = await run(() => p.locator('#under').click({ timeout: 20000 }))
      const role = await run(() => p.getByRole('link', { name: 'Logout' }).click({ timeout: 20000 }))
      const lower = await run(() => p.getByRole('link', { name: 'logout', exact: true }).click({ timeout: 20000 }))
      const label = await run(() => p.getByLabel('First Name', { exact: true }).fill('Alex', { timeout: 20000 }))
      await p.close()
      return JSON.stringify({ readonly, covered, role, label, lower })
    `, { timeout: 90000 })
    const { readonly, covered, role, label, lower } = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(lower.message).toContain("use getByRole('button', { name: /^logout$/i })")
    expect(lower.ms).toBeLessThan(9000)
    expect(readonly.message).toContain('is read-only and stayed so')
    expect(readonly.ms).toBeLessThan(9000)
    expect(covered.message).toContain('is covered by dialog "Thanks')
    expect(covered.ms).toBeLessThan(9000)
    expect(role.message).toContain('The page has button "Logout"')
    expect(label.message).toContain("getByRole('textbox', { name: \"First Name\" }) finds it")
  }, 120000)

  it('keeps waiting while a reply the page asked for is on its way', async () => {
    const server = await createSimpleServer({
      routes: {
        '/ajax': '<button onclick="fetch(\'/slow\').then(() => { const p = document.createElement(\'p\'); p.className = \'done\'; p.textContent = \'Loaded\'; document.body.append(p) })">Load</button>',
      },
    })
    try {
      const result = await executor.execute(`
        const p = await context.newPage()
        await p.route('**/slow', async (route) => { await new Promise((resolve) => setTimeout(resolve, 7000)); await route.fulfill({ body: 'ok' }) })
        await p.goto(${JSON.stringify(server.baseUrl)} + '/ajax')
        await p.getByRole('button', { name: 'Load' }).click()
        const text = await p.locator('.done').textContent({ timeout: 15000 })
        await p.close()
        return text
      `, { timeout: 40000 })
      expect(result.text).toContain('Loaded')
    } finally {
      await server.close()
    }
  }, 60000)

  it('says what text an interactive snapshot leaves out and finds a split price', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<main>' + [1, 2, 3, 4, 5, 6, 7, 8].map((i) => '<article><h3>Item ' + i + '</h3><p>A long description of item number ' + i + ' that is not a control.</p><div class="price">$<!-- -->' + i + '9.99</div><button>Add to cart</button></article>').join('') + '<div draggable="true">Card A</div><div draggable="true">Card B</div></main>')
      const view = await snapshot({ page: p })
      const found = await snapshot({ page: p, search: /\\$\\d/ })
      await p.close()
      return JSON.stringify({ view, found })
    `, { timeout: 30000 })
    const { view, found } = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(view).toMatch(/\[\d+ lines of page text are not shown/)
    expect(view).toContain('button "Add to cart"')
    expect(view).toContain('(in article with text "Item 1")')
    expect(view).toContain('2 draggable elements without a role are not in this snapshot ("Card A", "Card B")')
    expect(found).toContain('"$19.99"')
    expect(found).toContain('"$49.99"')
  }, 60000)

  it('names a srcdoc iframe by its title and stays quiet when a script visits several sites', async () => {
    const server = await createSimpleServer({ routes: { '/one': '<h1>One</h1>', '/two': '<h1>Two</h1>' } })
    try {
      const result = await executor.execute(`
        const p = await context.newPage()
        await p.setContent('<button>Host</button><iframe title="Form in a frame" width="600" height="300" srcdoc="<button>Inner</button>"></iframe>')
        await p.waitForTimeout(300)
        const view = await snapshot({ page: p })
        await p.goto(${JSON.stringify(server.baseUrl)} + '/one')
        await p.goto(${JSON.stringify(server.baseUrl.replace('127.0.0.1', 'localhost'))} + '/two')
        await p.close()
        return view
      `, { timeout: 30000 })
      expect(result.text).toContain('[iframe "Form in a frame" not included: about:srcdoc, it has button "Inner".')
      expect(result.text).not.toContain('ended on')
    } finally {
      await server.close()
    }
  }, 60000)

  it('says a dialog nobody handled was dismissed, names a nameless field by the text before it, and shows a label with its value', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<button onclick="document.querySelector(\\'#out\\').textContent = String(confirm(\\'Delete it?\\'))">Ask</button><p id="out"></p><div><span>Employee Id</span><input></div><div><span>Total Paid</span><span>€51.26</span></div>')
      await p.getByRole('button', { name: 'Ask' }).click()
      const answer = await p.locator('#out').textContent()
      const view = await snapshot({ page: p })
      const found = await snapshot({ page: p, search: /Total Paid/ })
      await p.close()
      return JSON.stringify({ answer, view, found })
    `, { timeout: 30000 })
    expect(result.text).toContain('A confirm dialog "Delete it?" opened and was dismissed, as no dialog handler was set.')
    const { answer, view, found } = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(answer).toBe('false')
    expect(view).toMatch(/textbox @e\d+ \(no name, after "Employee Id"\)/)
    expect(found).toContain('"€51.26"')
  }, 60000)

  it('lets go of the mouse after a drag that failed half way, so later clicks reach the page', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<div id="a" draggable="true" style="width:100px;height:50px;background:#ccc">A</div><div id="b" style="width:100px;height:50px;margin-top:20px;background:#eee">B</div><div id="cover" style="position:fixed;left:0;top:70px;width:200px;height:60px"></div><button id="go" style="margin-top:80px" onclick="this.textContent = \\'clicked\\'">Go</button>')
      const failed = await p.locator('#a').dragTo(p.locator('#b'), { timeout: 2000 }).then(() => 'moved', (error) => 'failed')
      await p.evaluate(() => document.querySelector('#cover').remove())
      await p.locator('#go').click()
      const text = await p.locator('#go').textContent()
      await p.close()
      return JSON.stringify({ failed, text })
    `, { timeout: 30000 })
    expect(JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))).toEqual({ failed: 'failed', text: 'clicked' })
  }, 60000)

  it('names the options of a select that lacks the asked one, and marks a control in a closed shadow root', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<a href="#x">Home</a><select aria-label="Size"><option>Small</option><option>Large</option></select><div id="host"></div>')
      await p.evaluate(() => { const root = document.querySelector('#host').attachShadow({ mode: 'closed' }); root.innerHTML = '<button>Hidden action</button>' })
      const run = async (action) => { const started = Date.now(); const message = await action().catch((error) => error.message); return { message, ms: Date.now() - started } }
      const select = await run(() => p.getByLabel('Size').selectOption('Medium', { timeout: 20000 }))
      const view = await snapshot({ page: p })
      await p.close()
      return JSON.stringify({ select, view })
    `, { timeout: 90000 })
    const { select, view } = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(select.message).toContain('has no option "Medium". Its options: "Small", "Large".')
    expect(select.ms).toBeLessThan(9000)
    expect(view, view).toMatch(/button "Hidden action" \[use ref\] @e\d+/)
  }, 120000)

  it('drags between list items that are not on one screen', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setViewportSize({ width: 800, height: 600 })
      await p.setContent('<ul id="list" style="margin:0;padding:0;list-style:none">' + Array.from({ length: 14 }, (_, i) => '<li draggable="true" style="height:100px;border:1px solid #999">Item ' + i + '</li>').join('') + '</ul>')
      await p.evaluate(() => {
        let dragged
        for (const li of document.querySelectorAll('li')) {
          li.addEventListener('dragstart', () => { dragged = li })
          li.addEventListener('dragover', (event) => event.preventDefault())
          li.addEventListener('drop', (event) => { event.preventDefault(); if (dragged && dragged !== li) li.before(dragged) })
        }
      })
      const order = () => p.locator('li').allInnerTexts()
      await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
      await p.locator('li').nth(9).dragTo(p.locator('li').nth(5))
      const near = (await order()).slice(4, 7).join(',')
      await p.locator('li').nth(13).dragTo(p.locator('li').nth(0))
      const far = (await order())[0]
      const missStarted = Date.now()
      const missing = await p.locator('li').nth(1).dragTo(p.locator('li[data-slot]'), { timeout: 15000 }).then(() => 'dragged', (error) => error.message)
      const missingMs = Date.now() - missStarted
      await p.evaluate(() => { const wrap = document.createElement('div'); wrap.id = 'wrap'; const cover = document.createElement('div'); cover.id = 'cover'; cover.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.3)'; wrap.append(cover); document.body.append(wrap) })
      const started = Date.now()
      const blocked = await p.locator('li').nth(1).dragTo(p.locator('li').nth(2)).then(() => 'dragged', (error) => error.message)
      const blockedMs = Date.now() - started
      await p.close()
      return JSON.stringify({ near, far, blocked, blockedMs, missing, missingMs })
    `, { timeout: 60000 })
    expect(result.text).toContain("the drop was done with the page's drag events")
    const parsed = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect({ near: parsed.near, far: parsed.far }).toEqual({ near: 'Item 4,Item 9,Item 5', far: 'Item 13' })
    expect(parsed.blocked).toMatch(/locator\.dragTo: its source is covered by div; if it has no close control, remove it: .*#wrap/)
    expect(parsed.blockedMs).toBeLessThan(5000)
    expect(parsed.missing).toContain("locator.dragTo: Nothing matches locator('li[data-slot]')")
    expect(parsed.missingMs).toBeLessThan(9000)
  }, 90000)

  it('scrolls a drag end out from under stacked sticky bars, and names an overlay that hides the page from role queries', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setViewportSize({ width: 800, height: 600 })
      await p.setContent('<div style="position:fixed;top:0;left:390px;width:24px;height:14px;z-index:7"></div><div style="position:fixed;top:0;left:0;right:0;height:40px;background:#fe9;z-index:6">News</div><header style="position:sticky;top:40px;height:110px;background:#eee;z-index:5">Header</header><div style="height:900px"></div><div id="src" draggable="true" style="height:60px;background:#9cf">Card</div><div style="height:200px"></div><div id="dst" style="height:60px;background:#fc9">Box</div><div style="height:1500px"></div>')
      await p.evaluate(() => {
        const dst = document.querySelector('#dst')
        dst.addEventListener('dragover', (event) => event.preventDefault())
        dst.addEventListener('drop', (event) => { event.preventDefault(); dst.textContent = 'Dropped' })
        window.scrollTo(0, document.querySelector('#src').offsetTop - 60)
      })
      const dragged = await p.locator('#src').dragTo(p.locator('#dst'), { timeout: 10000 }).then(() => p.locator('#dst').innerText(), (error) => error.message)
      await p.setContent('<main aria-hidden="true"><h1>Sign in</h1><button>Login</button></main><ins id="ad" style="position:fixed;inset:0;background:#0006"><iframe style="width:100%;height:100%;border:0" srcdoc="<button>Close ad</button>"></iframe></ins>')
      const started = Date.now()
      const veiled = await p.getByRole('button', { name: 'Login' }).click({ timeout: 20000 }).then(() => 'clicked', (error) => error.message)
      const veiledMs = Date.now() - started
      await p.setContent('<main aria-hidden="true" style="min-height:500px"><h1>Form</h1><a href="#a">A</a><a href="#b">B</a><input aria-label="Name"><label><input type="checkbox"> Agree</label></main><ins id="ad" style="position:fixed;inset:0;background:#0006"><button>Close ad</button></ins>')
      const unnamed = await p.getByRole('checkbox').check({ timeout: 20000 }).then(() => 'checked', (error) => error.message)
      await p.close()
      return JSON.stringify({ dragged, veiled, veiledMs, unnamed })
    `, { timeout: 60000 })
    const parsed = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(parsed.dragged).toBe('Dropped')
    expect(parsed.veiled).toContain('The page has button "Login" on screen, but aria-hidden="true" on main hides it from role queries: the overlay #ad over the page set it')
    expect(parsed.veiled).not.toContain('field above')
    expect(parsed.veiled).toContain('Close the overlay with its button "Close ad", inside its frame: page.frameLocator("#ad iframe")')
    expect(parsed.veiledMs).toBeLessThan(12000)
    expect(parsed.unnamed).toContain('Most of the page (main) is under aria-hidden="true", set by the overlay #ad over it')
  }, 90000)

  it('shows sort order, placeholders, icon classes and nested frames, and counts a hidden-attribute step as a change', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<table><thead><tr><th aria-sort="descending"><button>Size</button></th><th>Name</th></tr></thead><tbody><tr><td>a.pdf</td><td><button class="edit"><i class="bi-pencil"></i></button><button class="remove"><i class="bi-trash"></i></button><button><i class="bi-x">\uE5CD</i></button></td></tr></tbody></table><label for="d">Due date</label><input id="d" placeholder="MM/DD/YYYY"><input aria-label="Town" role="combobox"><button aria-haspopup="listbox" aria-expanded="false">Pick add-ons</button><label>States <select multiple><option>Ohio</option><option>Utah</option></select></label><input type="range" aria-label="Budget" min="0" max="100" step="5" value="20"><iframe title="Form" style="width:500px;height:200px" srcdoc="<button>Send</button><iframe title=Inner></iframe>"></iframe><section id="s1"><button onclick="document.getElementById(\\'s1\\').hidden = true; document.getElementById(\\'s2\\').hidden = false">Continue</button></section><section id="s2" hidden><p>Step two</p></section>')
      await p.waitForTimeout(300)
      console.log(await snapshot({ page: p }))
      console.log(await p.getByRole('combobox', { name: 'Town' }).selectOption('Oslo', { timeout: 3000 }).then(() => 'picked', (error) => 'error ' + error.message.split('\\n')[0]))
      state.wp = p
    `, { timeout: 30000 })
    expect(result.text).toContain('button "Size" [sort=descending]')
    expect(result.text).toContain('class "edit bi-pencil"')
    expect(result.text).toContain('class "remove bi-trash"')
    expect(result.text).toMatch(/button @e\d+ \(no name, in row "a\.pdf", class "bi-x"\)/)
    expect(result.text).toContain('textbox "Due date" [placeholder="MM/DD/YYYY"]')
    expect(result.text).toMatch(/it has button "Send", iframe "Inner" \(page\.frames\(\)\[\d\]\)/)
    expect(result.text).toContain('combobox "Town" [text field: type, then click an option]')
    expect(result.text).toContain(`slider "Budget" [value="20"] [range=0–100 step 5, fill('n') sets it]`)
    expect(result.text).toMatch(/listbox "States" \[multiple\] @e\d+/)
    expect(result.text).toContain('button "Pick add-ons" [opens listbox]')
    expect(result.text).not.toContain('in section')
    const step = await executor.execute(`await state.wp.getByRole('button', { name: 'Continue' }).click()`, { timeout: 30000 })
    expect(step.text).not.toContain('nothing on the page changed')
    await executor.execute(`await state.wp.setContent('<div class="track" style="width:200px"><div class="fill" style="width:20%;height:8px;background:#2a9"></div></div><button onclick="document.querySelector(\\'.fill\\').style.width = \\'40%\\'">Boost</button>')`, { timeout: 30000 })
    const bar = await executor.execute(`await state.wp.getByRole('button', { name: 'Boost' }).click()`, { timeout: 30000 })
    await executor.execute(`await state.wp.close()`, { timeout: 30000 })
    expect(bar.text).toContain('div.fill width 20% → 40%')
    const bars = await executor.execute(`const p = await context.newPage(); await p.setContent('<div class="track" style="width:200px"><div class="fill" style="width:60%;height:8px"></div></div><button>Go</button>'); const s = await snapshot({ page: p }); await p.close(); return s`, { timeout: 30000 })
    expect(bars.text).toContain('[bars drawn with CSS, not in the accessibility tree: div.fill width 60%.')
    const hint = await executor.execute(`
      const p = await context.newPage()
      try {
        await p.setContent('<input aria-label="Town" role="combobox">')
        await p.getByRole('combobox', { name: 'Town' }).selectOption('Oslo', { timeout: 3000 })
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(hint.text).toContain('This combobox is a text field that shows suggestions')
  }, 90000)

  it('says how far apart the rows of a long virtual list are, and scrollRegion goes to a position', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<div id="box" aria-label="Records" style="height:300px;overflow:auto;position:relative"><div style="height:' + 36 * 3000 + 'px"></div></div>')
      await p.evaluate(() => {
        const box = document.getElementById('box')
        const draw = () => {
          box.querySelectorAll('.row').forEach((row) => row.remove())
          const start = Math.floor(box.scrollTop / 36)
          for (let n = start + 1; n < start + 12; n++) {
            const row = document.createElement('div')
            row.className = 'row'
            row.style.cssText = 'position:absolute;left:0;right:0;height:36px;top:' + (n - 1) * 36 + 'px'
            row.innerHTML = '<button>Open ' + n + '</button>'
            box.append(row)
          }
        }
        box.addEventListener('scroll', draw)
        draw()
      })
      console.log(await snapshot({ page: p }))
      await scrollRegion({ locator: p.getByLabel('Records'), to: (2500 - 1) * 36 })
      console.log('found ' + await p.getByRole('button', { name: 'Open 2500', exact: true }).count())
      await p.close()
    `, { timeout: 30000 })
    expect(result.text).toContain('Its rows are 36 px apart, about 3000 in all')
    expect(result.text).toContain('found 1')
  }, 60000)

  it('shows a short page with its text at once, waits out a busy mark, and counts a sort as a change', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      state.sp = p
      await p.setContent('<h1>Verify</h1><p>Your code is 4821.</p><p>It expires in 5 minutes.</p><p>Step 2 of 3</p><button>Verify</button>')
      console.log(await snapshot({ page: p }))
      await p.setContent('<button onclick="const s = document.createElement(\\'span\\'); s.setAttribute(\\'aria-busy\\', \\'true\\'); s.textContent = \\'Sending\\'; document.body.append(s); setTimeout(() => { s.remove(); const d = document.createElement(\\'p\\'); d.textContent = \\'Reference WZ-77\\'; document.body.append(d) }, 2500)">Submit</button>')
      await p.getByRole('button', { name: 'Submit' }).click()
      console.log(await snapshot({ page: p, mode: 'compact', showDiffSinceLastCall: false }))
      await p.setContent('<table><tbody><tr><td>b</td></tr><tr><td>a</td></tr></tbody></table><button onclick="const t = document.querySelector(\\'tbody\\'); t.append(t.firstElementChild)">Sort</button>')
    `, { timeout: 30000 })
    expect(result.text).toContain('Your code is 4821.')
    expect(result.text).not.toContain('lines of page text are not shown')
    expect(result.text).toContain('Reference WZ-77')
    const sorted = await executor.execute(`await state.sp.getByRole('button', { name: 'Sort' }).click()`, { timeout: 30000 })
    await executor.execute(`await state.sp.close()`, { timeout: 30000 })
    expect(sorted.text).not.toContain('nothing on the page changed')
  }, 60000)

  it('says what a rejected step shows when a wait for the next address times out', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      state.rp = p
      await p.setContent('<form onsubmit="event.preventDefault(); const f = document.getElementById(\\'phone\\'); f.setAttribute(\\'aria-invalid\\', \\'true\\'); document.getElementById(\\'phone-error\\').textContent = \\'Phone number is required\\'"><label for="phone">Phone</label><input id="phone" aria-describedby="phone-error"><span id="phone-error"></span><button>Next</button></form>')
      await p.getByRole('button', { name: 'Next' }).click()
      await p.waitForURL(/step=review/, { timeout: 2000 })
    `, { timeout: 30000 })
    await executor.execute(`await state.rp.close()`, { timeout: 30000 })
    expect(result.text).toContain('invalid field "Phone"')
    expect(result.text).toContain('error "Phone number is required"')
  }, 60000)

  it('lets a read with a long timeout of its own wait for content that comes later', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      try {
        await p.setContent('<button onclick="setTimeout(() => { const d = document.createElement(\\'p\\'); d.className = \\'done\\'; d.textContent = \\'Loaded later\\'; document.body.append(d) }, 7000)">Load</button>')
        await p.getByRole('button', { name: 'Load' }).click()
        const started = Date.now()
        await p.locator('#nothing-here').evaluate((el) => el.remove()).catch(() => {})
        console.log('missing evaluate took ' + (Date.now() - started < 9000 ? 'under 9 s' : 'too long'))
        return await p.locator('.done').innerText({ timeout: 15000 })
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(result.text).toContain('Loaded later')
    expect(result.text).toContain('missing evaluate took under 9 s')
  }, 60000)

  it('reports nothing changed beside a ticking clock, names an alertdialog, and reads the new view after waitForURL', async () => {
    await executor.execute(`
      state.cp = await context.newPage()
      await state.cp.setContent('<p>Time <span id="clock">100</span></p><button>Noop</button><button id="ask" onclick="const d = document.createElement(\\'div\\'); d.setAttribute(\\'role\\', \\'alertdialog\\'); d.setAttribute(\\'aria-label\\', \\'Confirm delete\\'); d.textContent = \\'Sure?\\'; document.body.append(d)">Delete</button><ul id="items"><li>Old one</li><li>Old two</li></ul><button id="go" onclick="history.pushState(null, \\'\\', \\'#cart\\'); setTimeout(() => { document.getElementById(\\'items\\').innerHTML = \\'<li>Cart item</li>\\' }, 400)">Cart</button>')
      await state.cp.evaluate(() => { let n = 100; setInterval(() => { document.getElementById('clock').textContent = String(n++) }, 150) })
    `, { timeout: 30000 })
    const quiet = await executor.execute(`await state.cp.getByRole('button', { name: 'Noop' }).click(); return 'done'`, { timeout: 30000 })
    const asked = await executor.execute(`await state.cp.getByRole('button', { name: 'Delete' }).click(); return 'done'`, { timeout: 30000 })
    const read = await executor.execute(`await state.cp.getByRole('button', { name: 'Cart' }).click(); await state.cp.waitForURL(/#cart/); return await state.cp.locator('#items li').allInnerTexts()`, { timeout: 30000 })
    await executor.execute(`await state.cp.close()`, { timeout: 30000 })
    expect(quiet.text).toContain('nothing on the page changed')
    expect(asked.text).toContain('alertdialog "Confirm delete" opened')
    expect(read.text).toContain('Cart item')
  }, 60000)

  it('lists clickable items without a role with their drawn state, and suggestions that open under a field', async () => {
    const result = await executor.execute(`
      state.sg = await context.newPage()
      await state.sg.setContent('<style>.slot{cursor:pointer;display:inline-block;padding:4px}.taken{cursor:not-allowed}</style><div class="slot taken">09:00</div><div class="slot">09:30</div><div class="slot taken">10:00</div><div class="slot">10:30</div><div style="position:relative"><input aria-label="Add tag" oninput="const l = document.getElementById(\\'sug\\'); l.innerHTML = this.value ? \\'<li>research</li><li>release</li>\\' : \\'\\'; l.hidden = !this.value"><ul id="sug" hidden style="position:absolute;top:100%;left:0;margin:0;background:#fff"></ul></div>')
      const view = await snapshot({ page: state.sg })
      await state.sg.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<div style="height:2000px"></div><div id="more" aria-busy="true">Loading…</div>') })
      return view + await snapshot({ page: state.sg, showDiffSinceLastCall: false })
    `, { timeout: 30000 })
    const typed = await executor.execute(`await state.sg.getByLabel('Add tag').click(); await state.sg.keyboard.type('re')`, { timeout: 30000 })
    await executor.execute(`await state.sg.close()`, { timeout: 30000 })
    expect(result.text).toContain('4 clickable items without a role are not in this snapshot: "09:00" (not-allowed), "09:30", "10:00" (not-allowed), "10:30"')
    expect(result.text).toContain('[the page ends with "Loading…": it loads more as the window scrolls.')
    expect(typed.text).toContain('suggestions under the field: "research", "release"; click one, Enter may not pick it')
  }, 60000)

  it('keeps what a failed script read, reads after a click once the page settles, and points to a titled frame by frameLocator', async () => {
    const failed = await executor.execute(`
      const p = await context.newPage()
      state.rv = p
      await p.setContent('<h1>Total 42</h1><ul id="rows"><li>b</li><li>a</li></ul><button onclick="setTimeout(() => { const u = document.getElementById(\\'rows\\'); u.append(u.firstElementChild) }, 100)">Sort</button><iframe title="Billing form" style="width:400px;height:150px" srcdoc="<button>Pay</button>"></iframe>')
      const total = await p.locator('h1').innerText()
      const all = await p.locator('#rows li').allInnerTexts()
      await p.getByRole('button', { name: 'Sort' }).click()
      const first = await p.locator('#rows li').first().innerText()
      console.log('first after sort ' + first)
      await p.locator('#missing').click({ timeout: 2000 })
      return total
    `, { timeout: 30000 })
    const view = await executor.execute(`const s = await snapshot({ page: state.rv }); await state.rv.close(); return s`, { timeout: 30000 })
    expect(failed.text).toContain('first after sort a')
    expect(failed.text).toContain('[Read before the error: locator(\'h1\').innerText() → "Total 42"; locator(\'#rows li\').allInnerTexts() → ["b","a"]')
    expect(view.text).toContain('page.frameLocator("iframe[title=\\"Billing form\\"]")')
  }, 60000)

  it('warns when a text wait right after a click matched text that was already there, and counts a change inside a frame', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      state.lf = p
      await p.setContent('<p>Click Start and wait for the text "Liftoff!" to show.</p><button onclick="setTimeout(() => { document.getElementById(\\'out\\').textContent = \\'Liftoff!\\' }, 1500)">Start</button><div id="out">10</div><button onclick="document.getElementById(\\'out2\\').textContent = \\'Fresh result\\'">Go</button><div id="out2"></div><iframe srcdoc="<button onclick=&quot;this.textContent=\\'Clicked\\'&quot;>Press</button>"></iframe>')
      await p.getByRole('button', { name: 'Start' }).click()
      await p.getByText('Liftoff!').first().waitFor()
      await p.getByRole('button', { name: 'Go' }).click()
      await p.getByText('Fresh result').waitFor()
      return 'done'
    `, { timeout: 30000 })
    const framed = await executor.execute(`await state.lf.frameLocator('iframe').getByRole('button', { name: 'Press' }).click(); return 'ok'`, { timeout: 30000 })
    const retyped = await executor.execute(`await state.lf.setContent('<input aria-label="Digit" maxlength="1" value="9">'); await state.lf.getByLabel('Digit').click(); await state.lf.keyboard.press('End'); await state.lf.keyboard.type('9'); return 'ok'`, { timeout: 30000 })
    expect(retyped.text).not.toContain('left its value unchanged')
    await executor.execute(`await state.lf.close()`, { timeout: 30000 })
    expect(result.text).toContain('.waitFor() returned at once: its text "Click Start and wait for the text \\"Liftoff!\\" to show." was on the page before the last action')
    expect(result.text.match(/returned at once/g)).toHaveLength(1)
    expect(framed.text).not.toContain('nothing on the page changed')
  }, 60000)

  it('a broad snapshot search skips list markers, a list item is told by its text not its name, and cut names end with an ellipsis', async () => {
    const result = await executor.execute(`
      const p = await context.newPage(); state.lm = p
      await p.setContent('<main><ol>' + [1, 2, 3, 4, 5, 6, 7, 8].map((i) => '<li><h3>Row ' + i + '</h3><p>A long description of row number ' + i + ' that is not a control.</p><button>Select</button></li>').join('') + '</ol><button aria-label="Population (million) per region in the latest census: Activate to invert sorting">^</button></main>')
      console.log('FOUND', await snapshot({ page: p, search: /./ }))
      console.log('VIEW', await snapshot({ page: p }))
      await p.getByRole('button', { name: 'Population (million) per region: Activate to sort' }).click({ timeout: 1500 })
    `, { timeout: 30000 })
    await executor.execute(`await state.lm.close()`, { timeout: 30000 })
    expect(result.text.slice(result.text.indexOf('FOUND'), result.text.indexOf('VIEW'))).not.toContain('listmarker')
    expect(result.text).toMatch(/button "Select" @e\d+ \(in listitem with text "Row 1"\)/)
    expect(result.text).toContain('"Population (million) per region in the latest census: Activa…"')
  }, 60000)

  it('does not take the next list item marker for the text after an unnamed link', async () => {
    const result = await executor.execute(`
      const p = await context.newPage(); state.ch = p
      await p.setContent('<main><nav><ul>' + [0, 1, 2, 3].map(() => '<li><a href="#home" class="icon-button"><svg width="20" height="20"></svg></a></li>').join('') + '</ul></nav><p>Menu demo</p></main>')
      return await snapshot({ page: p })
    `, { timeout: 30000 })
    await executor.execute(`await state.ch.close()`, { timeout: 30000 })
    expect(result.text).not.toContain('then "•"')
    expect(result.text.match(/link @e\d+ \(no name, href "#home", class "icon-button"\)/g)).toHaveLength(4)
  }, 60000)

  it('says what text inside shadow roots an innerText read left out', async () => {
    const result = await executor.execute(`
      const p = await context.newPage(); state.sh = p
      await p.setContent('<main><h1>Demo</h1><greet-card></greet-card><p>Plain text</p></main>')
      await p.evaluate(() => {
        const host = document.querySelector('greet-card')
        const root = host.attachShadow({ mode: 'open' })
        root.innerHTML = '<style>p { color: red }</style><p>Hello, Alex Tester!</p><count-box></count-box>'
        root.querySelector('count-box').attachShadow({ mode: 'open' }).innerHTML = '<span>Count: 3</span>'
      })
      const text = await p.locator('main').innerText()
      const plain = await p.locator('h1').innerText()
      return text.includes('Hello') ? 'included' : 'left out'
    `, { timeout: 30000 })
    await executor.execute(`await state.sh.close()`, { timeout: 30000 })
    expect(result.text).toContain('left out')
    expect(result.text).toContain('leaves out text inside shadow roots: "greet-card: Hello, Alex Tester!", "count-box: Count: 3"')
    expect(result.text).not.toContain('color: red')
    expect(result.text.match(/leaves out text inside shadow roots/g)).toHaveLength(1)
  }, 60000)

  it('keeps waiting for a control while a loading indicator shows', async () => {
    const result = await executor.execute(`
      const p = await context.newPage(); state.ld = p
      await p.setContent('<main><div id="wait" role="progressbar" aria-label="Loading" hidden>Wait for it...</div><button onclick="document.getElementById(\\'wait\\').hidden = false; setTimeout(() => { document.getElementById(\\'wait\\').hidden = true; this.textContent = \\'Disable\\' }, 5000)">Enable</button></main>')
      await p.getByRole('button', { name: 'Enable' }).click()
      await p.getByRole('button', { name: 'Disable' }).waitFor()
      return 'renamed'
    `, { timeout: 30000 })
    await executor.execute(`await state.ld.close()`, { timeout: 30000 })
    expect(result.text).toContain('renamed')
    expect(result.text).not.toContain('letter case')
  }, 60000)

  it('names what covers a click target when no dialog is open', async () => {
    const result = await executor.execute(`
      const p = await context.newPage(); state.cv = p
      await p.setContent('<button>Go</button><div class="notice-root"><div class="veil" style="position:fixed;inset:0;background:#0003"></div></div>')
      await p.getByRole('button', { name: 'Go' }).click({ timeout: 1500 })
    `, { timeout: 30000 })
    await executor.execute(`await state.cv.close()`, { timeout: 30000 })
    expect(result.text).toContain('div.notice-root covers the target')
    expect(result.text).toContain('await page.locator("div.notice-root").evaluate((el) => el.remove())')
  }, 60000)

  it('does not call a code input that moves focus deaf, and finds a name shown in capitals by CSS', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<div>' + [0, 1, 2, 3].map((i) => '<input aria-label="Digit ' + i + '" maxlength="1">').join('') + '</div><button style="text-transform:uppercase">Boost</button>')
      await p.evaluate(() => {
        const boxes = [...document.querySelectorAll('input')]
        boxes.forEach((box, i) => box.addEventListener('input', () => boxes[i + 1]?.focus()))
      })
      await p.getByLabel('Digit 0').click()
      await p.keyboard.type('1234')
      const code = await p.locator('input').evaluateAll((els) => els.map((el) => el.value).join(''))
      const view = await snapshot({ page: p })
      const started = Date.now()
      const miss = await p.getByRole('button', { name: /BOOST/ }).click({ timeout: 8000 }).then(() => 'clicked', (error) => error.message)
      const ms = Date.now() - started
      // Focus moves a moment after each key: keys typed in one burst are lost.
      await p.setContent([0, 1, 2, 3].map((i) => '<input aria-label="Box ' + i + '" maxlength="1">').join(''))
      await p.evaluate(() => {
        const boxes = [...document.querySelectorAll('input')]
        boxes.forEach((box, i) => box.addEventListener('keyup', () => { if (box.value) setTimeout(() => boxes[i + 1]?.focus(), 400) }))
        boxes.forEach((box) => box.addEventListener('keydown', (event) => { if (box.value) event.preventDefault() }))
      })
      await p.getByLabel('Box 0').click()
      await p.keyboard.type('5678')
      // An input whose old text select-all does not reach, and a modal dialog over the page.
      await p.setContent('<input aria-label="Date" value="30 Nov"><div aria-hidden="true"><button>Behind</button></div><div role="dialog" aria-modal="true" aria-label="Promo"><button>Close</button></div>')
      await p.evaluate(() => document.querySelector('input').addEventListener('keydown', (event) => { if (event.key === 'a' && (event.ctrlKey || event.metaKey)) event.preventDefault() }))
      await p.getByLabel('Date').press('Control+a')
      await p.getByLabel('Date').pressSequentially('15 Jan')
      // An append on purpose: no select-all before it, so no note.
      await p.getByLabel('Date').press('End')
      await p.getByLabel('Date').pressSequentially(' 2026')
      const behind = await p.getByRole('button', { name: 'Behind' }).click({ timeout: 8000 }).then(() => 'clicked', (error) => error.message)
      await p.close()
      return JSON.stringify({ code, miss, ms, behind, view })
    `, { timeout: 60000 })
    expect(result.text).not.toContain('ignores typed keys')
    const { code, miss, ms, behind, view } = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(code).toBe('1234')
    expect(view).toMatch(/button "Boost"/)
    expect(miss).toContain("getByRole('button', { name: /BOOST/i }) finds it")
    expect(miss).not.toContain('another role')
    expect(ms).toBeLessThan(3000)
    expect(result.text).toMatch(/4 keys typed, but the fields took only [123]/)
    expect(result.text).toMatch(/"30 Nov" became "(30 Nov15 Jan|15 Jan30 Nov)"/)
    expect(result.text).not.toContain('2026"')
    expect(behind).toContain('an open dialog "Promo" hides the rest of the page')
  }, 90000)

  it('says which Enter sent a form, and leaves no mark on the page', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<form id="signup"><label>Topic <input name="topic"></label><label>Tag <input id="tag"></label><button>Send</button></form>')
      await p.evaluate(() => {
        document.querySelector('form').addEventListener('submit', (event) => event.preventDefault())
        document.querySelector('#tag').addEventListener('keydown', (event) => { if (event.key === 'Enter') event.preventDefault() })
      })
      await p.getByLabel('Tag').fill('x')
      await p.keyboard.press('Enter')
      await p.getByLabel('Topic').fill('Maths')
      await p.keyboard.press('Enter')
      await p.getByLabel('Topic').press('Enter')
      // A select-all the field does not take: the typed text lands next to the old one.
      await p.evaluate(() => document.querySelector('#tag').addEventListener('keydown', (event) => { if (event.key === 'a' && (event.ctrlKey || event.metaKey)) event.preventDefault() }))
      await p.getByLabel('Tag').fill('Old')
      await p.keyboard.press('Control+a')
      await p.keyboard.type('New')
      await p.getByRole('button', { name: 'Send' }).click()
      await snapshot({ page: p })
      const own = await p.evaluate(() => Object.keys(window).filter((key) => /playwriter|a11y|readability/i.test(key)))
      await p.close()
      return JSON.stringify(own)
    `, { timeout: 60000 })
    expect(result.text).toMatch(/Enter \(line 11\) in field "Topic" submitted its form \(form#signup\)/)
    expect(result.text).toMatch(/Enter \(line 12\) in field "Topic" submitted its form/)
    expect(result.text).not.toContain('field "Tag"')
    expect(result.text).toContain('"Old" became "OldNew"')
    expect(result.text).toContain('Use fill() with the whole value')
    // The tool's own scripts run in an isolated world: nothing of theirs in window.
    expect(result.text).toContain('[return value] []')
  }, 90000)

  it('ties a covered step to the Enter that sent the form, and names a native option among strict-mode matches', async () => {
    const covered = await executor.execute(`
      const p = await context.newPage()
      try {
        await p.setContent('<form id="f"><input aria-label="Topic"></form><button>Next</button>')
        await p.evaluate(() => document.querySelector('form').addEventListener('submit', (event) => {
          event.preventDefault()
          document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-label="Thanks" style="position:fixed;inset:0;background:#fff">Thanks</div>')
        }))
        await p.getByLabel('Topic').fill('Maths')
        await p.keyboard.press('Enter')
        await p.locator('button').click({ timeout: 8000 })
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(covered.text).toContain('Enter at line 10 sent the form earlier in this script')
    const strict = await executor.execute(`
      const p = await context.newPage()
      try {
        await p.setContent('<select><option>Black</option><option>Blue</option></select><div role="listbox"><div role="option">Black</div></div>')
        await p.getByRole('option', { name: 'Black' }).click({ timeout: 3000 })
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(strict.text).toContain('One match is an <option> of a native <select>')
  }, 60000)

  it('hints at frameLocator when a frame read by index is not there yet', async () => {
    const byUrl = await executor.execute(`
      const p = await context.newPage()
      try {
        await p.setContent('<p>No frames yet</p>')
        await p.frame({ url: /editor/ }).locator('body').click()
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(byUrl.text).toContain("Use page.frameLocator('iframe')")
    const result = await executor.execute(`
      const p = await context.newPage()
      try {
        await p.setContent('<p>No frames yet</p>')
        await p.frames()[1].getByRole('button').click()
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(result.text).toContain("Use page.frameLocator('iframe')")
  }, 60000)

  it('reports text typed next to an editor frame\'s old text, and dialog handlers left from earlier calls', async () => {
    await executor.execute(`
      state.dp = await context.newPage()
      await state.dp.setContent('<button onclick="document.title = String(prompt(\\'Name?\\'))">Ask</button>')
      state.dp.on('dialog', (dialog) => dialog.accept('first').catch(() => {}))
    `, { timeout: 30000 })
    const result = await executor.execute(`
      const p = state.dp
      p.on('dialog', (dialog) => dialog.accept('second').catch(() => {}))
      await p.getByRole('button', { name: 'Ask' }).click()
      p.removeAllListeners('dialog')
      p.once('dialog', (dialog) => dialog.accept('third'))
      await Promise.all([p.waitForEvent('dialog'), p.getByRole('button', { name: 'Ask' }).click()])
      console.log('title ' + await p.title())
      await p.setContent('<iframe srcdoc="<body contenteditable>Old</body>"></iframe>')
      const editor = p.frameLocator('iframe').locator('body')
      await editor.evaluate((body) => body.addEventListener('keydown', (event) => { if (event.key === 'a' && (event.ctrlKey || event.metaKey)) event.preventDefault() }))
      await editor.click()
      await p.keyboard.press('Control+a')
      await p.keyboard.type('New')
      await p.close()
    `, { timeout: 30000 })
    expect(result.text.match(/dialog handlers tried to answer/g)).toHaveLength(1)
    expect(result.text).toContain('Two dialog handlers tried to answer the prompt "Name?"')
    expect(result.text).toContain('title third')
    const answered = await executor.execute(`
      state.ap = await context.newPage()
      await state.ap.setContent('<button onclick="document.title = String(confirm(\\'Sure?\\'))">Ask</button>')
      state.ap.once('dialog', (dialog) => dialog.accept())
      await state.ap.getByRole('button', { name: 'Ask' }).click()
    `, { timeout: 30000 })
    await executor.execute(`await state.ap.close()`, { timeout: 30000 })
    expect(answered.text).toContain('confirm "Sure?" accepted')
    expect(result.text).toMatch(/"Old" became "(OldNew|NewOld)"/)
  }, 60000)

  it('reports an unsuccessful dialog answer when another client already closed it', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      try {
        const cdp = await context.newCDPSession(p)
        await cdp.send('Page.enable')
        await p.setContent('<button onclick="document.title=String(confirm(\\'Continue?\\'))">Choose</button>')
        let failed = false
        p.once('dialog', async d => {
          await cdp.send('Page.handleJavaScriptDialog', {accept:false})
          await d.accept().catch(() => { failed = true })
        })
        await p.getByRole('button').click()
        console.log('result=' + await p.title() + ' failed=' + failed)
        await cdp.detach()
      } finally {
        await p.close()
      }
    `, { timeout: 30000 })
    expect(result.text, result.text).toContain('result=false failed=true')
    expect(result.text).toContain('Could not accept the confirm dialog')
    expect(result.text).not.toContain('confirm "Continue?" accepted')
  })

  it('names inline style changes the accessibility tree misses, and the controls of a frame when a role guess finds none', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent('<button>Go</button><div id="host"></div><iframe srcdoc="<a href=#>Open it</a><input aria-label=Code>"></iframe>')
      await p.evaluate(() => {
        const root = document.querySelector('#host').attachShadow({ mode: 'open' })
        root.innerHTML = '<div class="track"><div class="bar" style="width: 10%"></div></div>'
        document.querySelector('button').addEventListener('click', () => { root.querySelector('.bar').style.width = '95%' })
      })
      await snapshot({ page: p })
      await p.getByRole('button', { name: 'Go' }).click()
      const after = await snapshot({ page: p })
      const frame = p.frames()[1]
      const started = Date.now()
      const miss = await frame.getByRole('button').click({ timeout: 15000 }).then(() => 'clicked', (error) => error.message)
      const ms = Date.now() - started
      await p.close()
      return JSON.stringify({ after, miss, ms })
    `, { timeout: 60000 })
    const { after, miss, ms } = JSON.parse(result.text.replace(/^[\s\S]*?\[return value\] /, ''))
    expect(after).toMatch(/div#host shadow > div\.bar style "width: 10%;?" → "width: 95%;?"/)
    expect(miss).toContain('This frame has link "Open it", textbox "Code"')
    expect(ms).toBeLessThan(12000)
  }, 90000)

  it('lists repeated frame titles with distinct usable frames and one hint', async () => {
    const result = await executor.execute(`
      const p = await context.newPage()
      await p.setContent(['First', 'Second'].map(text => '<iframe title="Panel" srcdoc="<button>'+text+'</button>"></iframe>').join(''))
      await p.frameLocator('iframe').last().getByRole('button').waitFor()
      const view = await snapshot({page:p})
      const buttons = []
      for (const match of view.matchAll(/; frame: page\\.frames\\(\\)\\[(\\d+)\\]/g)) {
        buttons.push(await p.frames()[Number(match[1])].getByRole('button').textContent())
      }
      await p.close()
      return JSON.stringify({view, buttons})
    `)
    expect(result.isError).toBe(false)
    expect(result.text.match(/snapshot\(\{ page, frame \}\)/g)).toHaveLength(1)
    expect(result.text).toContain('First')
    expect(result.text).toContain('Second')
    expect(JSON.parse(result.text.split('[return value] ')[1]!).buttons.sort()).toEqual(['First', 'Second'])
  })

  it('names visible iframes that a page snapshot does not include', async () => {
    const server = await createSimpleServer({
      routes: {
        '/host': '<button>Host action</button><iframe src="/calendar" width="600" height="400"></iframe><iframe src="/pixel" width="1" height="1"></iframe>',
        '/calendar': '<button>Embedded event</button>',
        '/pixel': '<p>tracker</p>',
      },
    })
    try {
      const result = await executor.execute(`
        const framePage = await context.newPage()
        await framePage.goto(${JSON.stringify(server.baseUrl)} + '/host')
        await framePage.frameLocator('iframe').first().getByRole('button').waitFor()
        const pageSnapshot = await snapshot({ page: framePage })
        const index = Number(pageSnapshot.match(/page\\.frames\\(\\)\\[(\\d+)\\]/)[1])
        const frameSnapshot = await snapshot({ page: framePage, frame: framePage.frames()[index] })
        await framePage.close()
        return JSON.stringify({ pageSnapshot, frameSnapshot })
      `)
      expect(result.isError).toBe(false)
      const { pageSnapshot, frameSnapshot } = JSON.parse(result.text.replace('[return value] ', '')) as { pageSnapshot: string; frameSnapshot: string }
      expect(pageSnapshot).toContain('Host action')
      expect(pageSnapshot).not.toContain('- button "Embedded event"')
      expect(pageSnapshot).toContain(`[iframe not included: ${server.baseUrl}/calendar, it has button "Embedded event". Read it with snapshot({ page, frame: page.frames()[`)
      expect(pageSnapshot).not.toContain('/pixel')
      expect(frameSnapshot).toContain('Embedded event')
      expect(frameSnapshot).not.toContain('iframe not included')
    } finally {
      await server.close()
    }
  })

  it('emits annotated screenshots only when the viewport changes', async () => {
    const paths: string[] = []
    const screenshot = 'screenshotWithAccessibilityLabels({ page: state.shotPage, ifChanged: true })'
    try {
      const first = await executor.execute(`
        state.shotPage = await context.newPage()
        await state.shotPage.setContent('<button>Capture</button>')
        await ${screenshot}
      `)
      paths.push(...first.screenshots.map((shot) => shot.path))
      expect(first.isError).toBe(false)
      expect(first.images.length).toBe(1)

      // The label on the image, the ref in the text and elementForRef name the button the same way.
      const ref = first.screenshots[0]!.snapshot.match(/button "Capture" (@e\d+)/)?.[1]
      expect(ref).toBeDefined()
      const resolved = await executor.execute(`
        const button = await elementForRef({ page: state.shotPage, ref: ${JSON.stringify(ref)} })
        return await button.evaluate((element) => element.textContent)
      `)
      expect(resolved).toMatchObject({ isError: false, text: expect.stringContaining('Capture') })

      const unchanged = await executor.execute(screenshot)
      paths.push(...unchanged.screenshots.map((shot) => shot.path))
      expect(unchanged.isError).toBe(false)
      expect(unchanged.images.length).toBe(0)
      expect(unchanged.screenshots.length).toBe(0)
      expect(unchanged.text).toContain('Screenshot unchanged.')

      const changed = await executor.execute(`
        await state.shotPage.locator('button').evaluate((button) => { button.style.backgroundColor = 'orange' })
        await ${screenshot}
      `)
      paths.push(...changed.screenshots.map((shot) => shot.path))
      expect(changed.isError).toBe(false)
      expect(changed.images.length).toBe(1)
    } finally {
      for (const path of paths) {
        fs.rmSync(path, { force: true })
      }
    }
  })
})
