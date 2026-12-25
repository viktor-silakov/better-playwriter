// Run from a built checkout. Only the runner uses a direct Chrome connection (launch and cleanup).
import { resolveBenchmarkBrowser } from './browser-discovery.mjs'
import { observeCreditForm, readCreditSteps, watchCreditStatus } from './credit-trace.mjs'
import { collectCommands } from './command-metrics.mjs'
import { writeReport } from './report.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(path.join(root, 'playwriter/package.json'))
const { chromium } = require('@xmorse/playwright-core')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { createCdpLogger } = await import('../../playwriter/dist/cdp-log.js')
const { createExecutionId } = await import('../../playwriter/dist/execution-runs.js')
const mcp = new Client({ name: 'benchmark', version: '1' })
const flags = new Set(process.argv.slice(3))
assert(
  [...flags].every((flag) => ['--patchright', '--human-input', '--save-baseline'].includes(flag)),
  'Unknown driver option',
)
const rounds = Number(process.argv[2] ?? 7)
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Expected a positive sample count')
const traceThreshold = Number(process.env.BENCH_RESTART_TRACE_MS ?? 1500)
assert(Number.isFinite(traceThreshold) && traceThreshold >= 0, 'Expected a nonnegative restart trace threshold')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-bench-'))
const dist = path.join(temp, 'extension')
const cli = path.join(root, 'playwriter/bin.js')
const listen = async (server) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const reservation = http.createServer()
const port = await listen(reservation)
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(BETTER_PLAYWRITER_|PLAYWRITER_|TESTING$|PRODUCTION$)/.test(key)),
)
const env = {
  ...inherited,
  BETTER_PLAYWRITER_PORT: String(port),
  BETTER_PLAYWRITER_DATA_DIR: temp,
  BETTER_PLAYWRITER_HOST: '127.0.0.1',
  BETTER_PLAYWRITER_TOKEN: '',
  BETTER_PLAYWRITER_REMOTE_URL: '',
  BETTER_PLAYWRITER_TELEMETRY: '0',
  BETTER_PLAYWRITER_OPEN_WELCOME_PAGE: '0',
  BETTER_PLAYWRITER_EXTENSION_DIST: dist,
}
const pages = new URL('../agent-bench/pages/', import.meta.url)
const oopifServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/oopif-child') {
    return res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        '<!doctype html><title>Remote Panel</title><button aria-label="Cross Ping" onclick="this.textContent=\'Pong\'">Ping</button><p id="child-note">Cross-origin content</p>',
      )
  }
  return res.writeHead(404).end()
})
const oopifPort = await listen(oopifServer)
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/payload') return res.writeHead(200).end('sample')
  if (url.pathname === '/api/event') return res.writeHead(204).end()
  if (url.pathname === '/oopif') {
    return res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        `<!doctype html><title>OOPIF Host</title><h1>Host</h1><iframe title="CrossOrigin" src="http://localhost:${oopifPort}/oopif-child" width="600" height="300"></iframe>`,
      )
  }
  if (url.pathname === '/grid') {
    const rows = url.searchParams.has('large') ? 1000 : 10
    const frames = url.searchParams.has('frames') ? 12 : 0
    return res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        '<!doctype html><title>Ledger</title><h1>Ledger</h1><input aria-label="Filter"><button aria-label="Count" onclick="this.dataset.at=Date.now();this.textContent=Number(this.textContent)+1">0</button><table>' +
          Array.from({ length: rows }, (_, i) => '<tr><td>Record ' + i + '</td><td>Open</td></tr>').join('') +
          '</table><input type="file" aria-label="Attachment"><select aria-label="State"><option>Open</option><option>Closed</option></select>' +
          '<a href="/frame-newsletter" target="_blank">Details</a><a href="/payload" download="sample.txt">Export</a>' +
          '<iframe title="Panel" src="/frame-newsletter"></iframe>'.repeat(frames),
      )
  }
  const name = url.pathname.slice(1)
  if (!['data', 'frames', 'frame-contact', 'frame-newsletter', 'supplies', 'common.js'].includes(name))
    return res.writeHead(404).end()
  try {
    const js = name.endsWith('.js')
    res.setHeader('content-type', js ? 'text/javascript' : 'text/html')
    res.end(await fs.readFile(new URL(js ? name : name + '.html', pages)))
  } catch {
    res.writeHead(500).end()
  }
})
const origin = 'http://127.0.0.1:' + (await listen(server))
function request(route, body, expectedError = false) {
  if (route !== '/cli/execute') return relayRequest(route, body)
  return commandMetrics.measure(
    operation,
    body.code,
    () => relayRequest(route, body),
    (result) => result.text || '',
    expectedError,
  )
}
async function relayRequest(route, body, timeoutMs = 35000) {
  const response = await fetch('http://127.0.0.1:' + port + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  assert(response.ok, route + ' HTTP ' + response.status)
  return response.json()
}
let relay, browser, id
const memoryProbe = fileURLToPath(new URL('./relay-memory.cjs', import.meta.url))
function startRelay() {
  relay = spawn(process.execPath, ['--require', memoryProbe, cli, 'serve', '--host', '127.0.0.1'], { cwd: temp, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
}
async function relayMemory() {
  const reply = once(relay, 'message', { signal: AbortSignal.timeout(3000) })
  relay.send('sample-relay-memory')
  const [sample] = await reply
  assert(sample.peakRssBytes > 0 && sample.rssBytes > 0)
  return sample
}
async function connected(mark = () => {}) {
  let extension
  for (let i = 0; i < 450 && !extension; i++) {
    assert.equal(relay.exitCode, null, 'isolated relay exited')
    const status = await request('/extensions/status').catch(() => null)
    extension = status?.extensions?.find((e) => e.inventoryReady)
    const observed = extension ?? status?.extensions?.[0]
    const phase = observed ? (extension ? 'inventory-ready' : 'inventory-pending') : (status ? 'extension-offline' : 'status-unavailable')
    mark(phase, observed?.activeTabs)
    if (!extension) await delay(100)
  }
  assert(extension, 'Extension did not connect')
  assert.equal((await request('/version')).pid, relay.pid)
  mark('relay-verified')
  return extension
}
// Observe only the synthetic fixture after a failed restart. A missing worker leaves the sample unknown.
async function inspectRestartFixture() {
  const worker = browser.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
  if (!worker) return null
  const sample = worker.evaluate(async url => {
    const tabs = (await chrome.tabs.query({})).filter(tab => tab.url === url)
    if (tabs.length !== 1) return { matchingTabs: tabs.length, tracked: null, debuggerResponded: null }
    const tabId = tabs[0].id
    const tracked = globalThis.getExtensionState?.().tabs.has(tabId) ?? null
    const debuggerResponded = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo').then(
      () => true, () => false,
    )
    return { matchingTabs: 1, tracked, debuggerResponded }
  }, origin + '/data').catch(() => null)
  return Promise.race([sample, delay(1000, null, { ref: false })])
}
async function stopRelay() {
  if (relay && relay.exitCode === null && relay.signalCode === null) {
    const stopped = once(relay, 'exit')
    relay.kill()
    await stopped
  }
}
const samples = {}
const commandMetrics = collectCommands()
let operation = 'round.other'
let roundStart
function finishRound(index, complete) {
  const durationMs = performance.now() - roundStart
  report.commandRounds.push({ index, complete, durationMs, groups: commandMetrics.finish() })
  roundStart = undefined
}
let recording = false
async function timed(name, fn) {
  report.lastOperation = name
  const start = performance.now()
  operation = name
  try {
    const result = await fn()
    if (recording) (samples[name] ??= []).push(+(performance.now() - start).toFixed(2))
    return result
  } finally {
    operation = 'round.other'
  }
}
async function execute(code, sessionId = id, trace, executionId) {
  if (trace) trace.sentAt = Date.now()
  const result = await request('/cli/execute', { sessionId, code, cwd: temp, timeout: 30000, executionId })
  if (trace) trace.receivedAt = Date.now()
  assert(!result.isError, result.text)
  return result.text
}
const goto = (route) => execute('await state.p.goto(' + JSON.stringify(origin + route) + ')')
function checkGridSnapshot(text, size) {
  for (const control of [
    'textbox "Filter"',
    'button "Count"',
    'button "Attachment"',
    'combobox "State"',
    'link "Details"',
    'link "Export"',
  ]) {
    assert(text.includes('- ' + control), `Missing ${control} in the ${size} snapshot`)
  }
  if (size === 'large') {
    assert.match(text, /- cell "Record 0"/)
    assert.match(text, /- cell "Record 999"/)
  }
  if (size === 'frames12') assert.match(text, /checkbox "Subscribe to the monthly newsletter"/)
}

const creditSteps = [
  ['open-deposit', `await p.getByRole('button',{name:'Add credit'}).click()`],
  ['wait-deposit', `await p.getByRole('button',{name:'Deposit',exact:true}).waitFor()`],
  ['fill-deposit', `await p.getByLabel('Amount').fill('5')`],
  ['submit-deposit', `await p.getByRole('button',{name:'Deposit',exact:true}).click()`],
  ['open-redemption', `await p.getByRole('button',{name:'Redeem credit'}).click()`],
  ['wait-redemption', `await redeem.waitFor()`],
  ['fill-excess', `await p.getByLabel('Amount').fill('22')`],
  ['submit-excess', `await redeem.click()`],
  ['wait-decline', `await p.getByText('Insufficient credit',{exact:true}).waitFor()`],
  ['verify-decline', `if (await p.locator('#balance').textContent() !== '21' || await p.locator('#activity li').count() !== 2)
    throw Error('Declined redemption changed account')`],
  ['fill-redemption', `await p.getByLabel('Amount').fill('3')`],
  ['submit-redemption', `await redeem.click()`],
  ['wait-entry', `await p.getByText('Redeem · -3',{exact:true}).waitFor()`],
  ['verify-balance', `if (await p.locator('#balance').textContent() !== '18' || await p.locator('#activity li').count() !== 3)
    throw Error('Unexpected account activity')`],
]
const creditCode = [
  'const p = state.p',
  "const redeem = p.getByRole('button',{name:'Redeem',exact:true})",
  "const fs = require('node:fs')",
  "const mark = i => fs.appendFileSync('credit-progress.log', i + ' ' + Date.now() + '\\n')",
  ...creditSteps.map(([, code], i) => 'mark(' + i + ')\n' + code),
  'mark(' + creditSteps.length + ')',
].join('\n')
// Refuse comparisons across different workload definitions, including the reused fixtures.
const workload = createHash('sha256').update(await fs.readFile(fileURLToPath(import.meta.url)))
for (const name of [
  'data.html',
  'frames.html',
  'frame-contact.html',
  'frame-newsletter.html',
  'supplies.html',
  'common.js',
]) {
  workload.update(await fs.readFile(new URL(name, pages)))
}
workload.update(await fs.readFile(new URL('./credit-trace.mjs', import.meta.url)))
workload.update(await fs.readFile(memoryProbe))
const gitOutput = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const revision = gitOutput(['rev-parse', 'HEAD'])
const clean = () => !gitOutput(['status', '--porcelain', '--ignore-submodules=none'])
const sampleLoad = () => {
  const [load1, load5] = os.loadavg()
  return { load1: +load1.toFixed(2), load5: +load5.toFixed(2) }
}
const cpuCount = os.cpus().length
const startLoad = sampleLoad()
const hostLoad = {
  cpuCount,
  start: startLoad,
  end: null,
  rounds: [],
  maxLoad1: startLoad.load1,
  noisy: startLoad.load1 > cpuCount * 2,
}
const recordHostLoad = (roundIndex) => {
  const current = sampleLoad()
  if (roundIndex !== undefined) {
    hostLoad.rounds.push({ round: roundIndex, ...current })
  }
  hostLoad.maxLoad1 = Math.max(hostLoad.maxLoad1, current.load1)
  hostLoad.noisy = hostLoad.maxLoad1 > hostLoad.cpuCount * 2
  return current
}
const report = {
  cleanRevision: clean(),
  target: process.env.BENCH_TARGET || 'round',
  workload: workload.digest('hex'),
  schema: 1,
  rounds,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  driver: flags.has('--patchright') ? 'patchright' : 'playwright',
  humanInput: flags.has('--human-input'),
  cpu: os.cpus()[0].model,
  extension: require('../extension/manifest.json').version,
  revision,
  samples,
  commandRounds: [],
  restartTraces: [],
  creditTraces: [],
  relayMemory: [],
  hostLoad,
  tokenizer: 'o200k_base',
  complete: false,
}
const reportDir = path.join(root, 'tmp', 'local-bench')
const output = path.join(reportDir, Date.now() + '.json')
try {
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.config.mts'], {
    cwd: path.join(root, 'extension'),
    env,
    stdio: 'pipe',
  })
  await new Promise((resolve) => reservation.close(resolve))
  startRelay()
  const executablePath = resolveBenchmarkBrowser(chromium)
  browser = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
    channel: 'chromium',
    headless: true,
    executablePath,
    viewport: { width: 1280, height: 800 },
    args: ['--load-extension=' + dist, '--disable-extensions-except=' + dist],
  })
  let creditUrl, lastForm
  await browser.exposeBinding('recordBenchmarkCreditForm', ({ frame }, form) => {
    if (frame.url() === creditUrl) lastForm = { ...form, observedAt: Date.now() }
  })
  await browser.addInitScript(observeCreditForm, origin)
  report.chrome = browser.browser().version()
  await connected()
  await mcp.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli], env, cwd: temp, stderr: 'inherit' }),
  )
  const create = async () =>
    request('/cli/session/new', {
      cwd: temp,
      extensionId: (await request('/extensions/status')).extensions[0].extensionId,
      humanInput: flags.has('--human-input'),
      patchright: flags.has('--patchright'),
      client: 'cli',
    })
  for (let i = 0; i <= rounds; i++) {
    report.round = i
    roundStart = performance.now()
    recording = i > 0
    id = (await timed('session.create', create)).id
    assert(id)
    await timed('tab.create', () => execute('state.p = await context.newPage()'))
    await timed('execute.noop', () => execute('return 42').then((t) => assert.match(t, /42/)))
    for (const [size, route] of [
      ['small', '/grid'],
      ['large', '/grid?large'],
      ['frames12', '/grid?frames'],
    ]) {
      await timed('navigate.' + size, () => goto(route))
      const snapshotText = await timed('snapshot.' + size, () =>
        execute('return await snapshot({page:state.p,showDiffSinceLastCall:false})'),
      )
      checkGridSnapshot(snapshotText, size)
      if (size === 'large') {
        const diffNoop = await timed('snapshot.diff.noop', () =>
          execute('return await snapshot({page:state.p,showDiffSinceLastCall:true})'),
        )
        assert(diffNoop.length < 500, `Expected short no-change diff, got ${diffNoop.length} chars`)
      }
      if (i === 0 && size === 'frames12') {
        const lastFrame = await execute(`
          const frames = state.p.frames()
          if (frames.length !== 13) throw Error('Expected twelve child frames')
          return await snapshot({page:state.p,frame:frames[12],showDiffSinceLastCall:false})
        `)
        assert.match(lastFrame, /^\s*- checkbox "Subscribe to the monthly newsletter"/m)
      }
      const clickStart = Date.now()
      await timed('click.' + size, () => execute('await state.p.getByRole("button",{name:"Count",exact:true}).click()'))
      const clickEnd = Date.now()
      const eventText = await execute(
        'return await state.p.getByRole("button",{name:"Count",exact:true}).getAttribute("data-at")',
      )
      const eventTime = Number(eventText.match(/\d{13}/)?.[0])
      assert(eventTime >= clickStart && eventTime <= clickEnd, 'Click event outside measured interval')
      if (recording) {
        ;(samples['clickDelivery.' + size] ??= []).push(eventTime - clickStart)
        ;(samples['clickFeedback.' + size] ??= []).push(clickEnd - eventTime)
      }
      assert.match(
        await execute('return await state.p.getByRole("button",{name:"Count",exact:true}).textContent()'),
        /1/,
      )
      if (size === 'large') {
        const diffChange = await timed('snapshot.diff.change', () =>
          execute('return await snapshot({page:state.p,showDiffSinceLastCall:true})'),
        )
        assert(diffChange.includes('Count') || diffChange.includes('1'), 'Expected changed Count button in diff')
        assert(
          diffChange.length < snapshotText.length,
          `Expected diff (${diffChange.length}) shorter than full snapshot (${snapshotText.length})`,
        )
        const searchText = await timed('snapshot.search', () =>
          execute('return await snapshot({page:state.p,search:/Record 999/,showDiffSinceLastCall:false})'),
        )
        assert.match(searchText, /Record 999/)
      }
    }
    await timed('input.fill', () => execute('await state.p.getByLabel("Filter").fill("sample")'))
    assert.match(await execute('return await state.p.getByLabel("Filter").inputValue()'), /sample/)
    await timed('input.select', () =>
      execute('await state.p.getByLabel("State",{exact:true}).selectOption({label:"Closed"})'),
    )
    assert.match(await execute('return await state.p.getByLabel("State",{exact:true}).inputValue()'), /Closed/)
    await timed('input.upload', () =>
      execute(
        'await state.p.getByLabel("Attachment").setInputFiles({name:"sample.txt",mimeType:"text/plain",buffer:Buffer.from("sample")})',
      ),
    )
    assert.match(await execute('return await state.p.getByLabel("Attachment").evaluate(el=>el.files[0].size)'), /6/)
    await timed('tab.popup', () =>
      execute(`
      const opened = state.p.waitForEvent("popup")
      await state.p.getByRole("link",{name:"Details"}).click()
      state.popup = await opened
      await state.popup.getByRole("checkbox").waitFor()
    `),
    )
    await execute('await state.popup.close()')
    const creditRoute = '/supplies?round=' + i
    creditUrl = origin + creditRoute
    lastForm = null
    await goto(creditRoute)
    await timed('supplies.reserve', () =>
      execute(`
      const p = state.p
      await p.getByLabel('Order by').selectOption({label:'Price'})
      const row = p.getByRole('row').nth(1)
      if (!(await row.innerText()).includes('Paper roll')) throw Error('Expected lowest price first')
      await row.getByRole('button',{name:'Add'}).click()
      if (await p.locator('#total').textContent() !== '4') throw Error('Unexpected basket total')
      await p.getByLabel('Pickup desk').selectOption({label:'Workshop'})
      await p.getByRole('button',{name:'Reserve'}).click()
      await p.getByText('Enter a collection code',{exact:true}).waitFor()
      await p.getByLabel('Collection code').fill('R42')
      await p.getByRole('button',{name:'Reserve'}).click()
      await p.getByText('Reserved for R42 at Workshop',{exact:true}).waitFor()
      if (await p.locator('#balance').textContent() !== '16' || await p.locator('#total').textContent() !== '0')
        throw Error('Receipt and account disagree')
    `),
    )
    const journal = path.join(temp, 'credit-progress.log')
    await fs.writeFile(journal, '')
    const trace = { round: i, sentAt: null, receivedAt: null, failedAt: null }
    const executionId = createExecutionId()
    const statusRoute = '/cli/execute/status/' + encodeURIComponent(id) + '/' + encodeURIComponent(executionId)
    const finishStatus = watchCreditStatus(async () => (await relayRequest(statusRoute, undefined, 1000)).state)
    let formAtFailure
    try {
      await timed('supplies.credit', () => execute(creditCode, id, trace, executionId))
    } catch (error) {
      trace.failedAt = Date.now()
      formAtFailure = lastForm
      throw error
    } finally {
      const status = finishStatus(trace.failedAt !== null)
      const steps = readCreditSteps(await fs.readFile(journal, 'utf8'), creditSteps)
      const statusSamples = await status
      report.creditTraces.push({ ...trace, steps, statusSamples })
      if (trace.failedAt !== null) {
        report.creditFailure = {
          ...trace,
          lastCompleted: steps.findLast(step => step.completedAt !== null)?.step ?? null,
          attempted: steps.find(step => step.completedAt === null)?.step ?? null,
          form: formAtFailure,
          statusSamples,
        }
      }
    }
    await goto('/frames')
    const box = 'state.p.frameLocator("iframe").frameLocator("iframe").getByRole("checkbox")'
    await timed('frame.check', () => execute('await ' + box + '.check()'))
    assert.match(await execute('return await ' + box + '.isChecked()'), /true/)
    await goto('/oopif')
    await execute(
      'await state.p.frameLocator("iframe[title=CrossOrigin]").getByRole("button",{name:"Cross Ping"}).waitFor()',
    )
    const oopifSnapshot = await timed('oopif.snapshot', () =>
      execute('return await snapshot({page:state.p,showDiffSinceLastCall:false})'),
    )
    assert(
      oopifSnapshot.includes('Cross Ping') || oopifSnapshot.includes('CrossOrigin'),
      'Expected cross-origin frame or button in OOPIF snapshot',
    )
    await timed('oopif.click', () =>
      execute('await state.p.frameLocator("iframe[title=CrossOrigin]").getByRole("button",{name:"Cross Ping"}).click()'),
    )
    assert.match(
      await execute(
        'return await state.p.frameLocator("iframe[title=CrossOrigin]").getByRole("button",{name:"Cross Ping"}).textContent()',
      ),
      /Pong/,
    )
    await goto('/grid')
    await timed('screenshot.labeled', () =>
      execute('await screenshotWithAccessibilityLabels({page:state.p}); return true').then((t) =>
        assert.match(t, /true/),
      ),
    )
    const markdownText = await timed('page.markdown', () =>
      execute('return await getPageMarkdown({page:state.p,showDiffSinceLastCall:false})'),
    )
    assert(markdownText.length > 0, 'Expected non-empty markdown output')
    const cleanHtmlText = await timed('page.cleanHtml', () =>
      execute('return await getCleanHTML({locator:state.p,showDiffSinceLastCall:false})'),
    )
    assert(
      cleanHtmlText.includes('<table') || cleanHtmlText.includes('Record') || cleanHtmlText.length > 50,
      'Expected clean HTML table or content',
    )
    await goto('/data')
    await timed('virtual.select', () =>
      execute('await state.p.getByRole("button",{name:"Select record 1",exact:true}).click()'),
    )
    assert.match(await execute('return await state.p.locator("#record-status").textContent()'), /Opened record 1/)
    await timed('virtual.scroll.select', () =>
      execute(`
      await state.p.locator('#records').evaluate(el => { el.scrollTop = 36000 })
      await state.p.getByRole('button',{name:'Select record 1001',exact:true}).click()
    `),
    )
    assert.match(await execute('return await state.p.locator("#record-status").textContent()'), /Opened record 1001/)
    await execute('await state.p.locator("#records").evaluate(el=>{el.scrollTop=0})')
    await timed('screenshot.png', () =>
      execute('return (await state.p.screenshot()).length > 1000').then((t) => assert.match(t, /true/)),
    )
    await timed('screenshot.concurrent', () =>
      execute(
        'const shots = await Promise.all([state.p.screenshot(), state.p.screenshot()]); return shots.every(b => b.length > 1000)',
      ).then((t) => assert.match(t, /true/)),
    )
    await timed('cli.execute', async () => {
      const { stdout } = await commandMetrics.measure(
        operation,
        'return 42',
        () =>
          promisify(execFile)(process.execPath, [cli, '-s', String(id), '-e', 'return 42'], {
            cwd: temp,
            env,
            timeout: 35000,
          }),
        (r) => r.stdout + r.stderr,
      )
      assert.match(stdout, /42/)
    })
    await timed('mcp.execute', async () => {
      const reply = await commandMetrics.measure(
        operation,
        'return 42',
        () => mcp.callTool({ name: 'execute', arguments: { session: String(id), code: 'return 42' } }),
        (r) =>
          r.content
            .filter((item) => item.type === 'text')
            .map((item) => item.text)
            .join('\n'),
      )
      assert(!reply.isError)
      assert(reply.content.some((item) => item.type === 'text' && item.text.includes('42')))
    })
    await timed('network.burst', () =>
      execute(
        'return await state.p.evaluate(async()=> (await Promise.all(Array.from({length:24},async()=> (await fetch("/payload")).text()))).filter(t=>t==="sample").length)',
      ).then((t) => assert.match(t, /24/)),
    )
    const logfile = path.join(temp, 'rotation-' + i + '.jsonl')
    const logger = createCdpLogger({ logFilePath: logfile, maxEntries: 1000 })
    const entry = {
      timestamp: '2000-01-01',
      direction: 'from-extension',
      message: { method: 'Runtime.consoleAPICalled', params: { text: 'a'.repeat(512) } },
    }
    await timed('log.serialize.flush.rotate', async () => {
      for (let n = 0; n < 1200; n++) logger.log(entry)
      await logger.flush()
    })
    assert.equal((await fs.readFile(logfile, 'utf8')).trim().split('\n').length, 500)
    const capture = await timed('recorder.start', () => request('/recorder/start', { sessionId: id }))
    assert(capture.recordingId)
    await timed('recorder.click', () =>
      execute('await state.p.getByRole("button",{name:"Select record 2",exact:true}).click()'),
    )
    const saved = await timed('recorder.stop', () => request('/recorder/stop', { recordingId: capture.recordingId }))
    assert(saved.eventCount > 0)
    const events = JSON.parse(await fs.readFile(saved.filePath, 'utf8'))
    assert(
      events.some((event) => event.type === 'action'),
      'Expected a recorded input action',
    )
    await timed('video.start', () =>
      execute('state.video = await recording.start({page:state.p,outputPath:"sample.webm",codec:"av1",frameRate:15})'),
    )
    await execute('await state.p.getByRole("button",{name:"Select record 3",exact:true}).click()')
    await timed('video.stop', () =>
      execute('return (await state.video.stop()).size > 0').then((t) => assert.match(t, /true/)),
    )
    const second = (await create()).id
    await timed('sessions.parallel', async () => {
      const results = await Promise.all([execute('return await state.p.title()'), execute('return 42', second)])
      assert.match(results[0], /Data desk/)
      assert.match(results[1], /42/)
    })
    const stormLogs = await timed('cdp.event.storm', () =>
      execute(`
      await state.p.evaluate(() => { for (let k = 0; k < 200; k++) console.log("bench-storm-" + k) })
      return await getLatestLogs({ page: state.p, count: 10 })
    `),
    )
    assert(stormLogs.includes('bench-storm-199'), 'Expected bench-storm-199 in latest logs')
    await timed('execute.error.recover', async () => {
      const failed = await request(
        '/cli/execute',
        {
          sessionId: id,
          cwd: temp,
          code: 'throw new Error("fixture failure")',
          timeout: 3000,
        },
        true,
      )
      assert(failed.isError)
      assert.match(failed.text, /fixture failure/)
      assert.match(await execute('return await state.p.title()'), /Data desk/)
    })
    assert.match(
      await timed('session.isolation', () =>
        execute('return context.pages().some(p=>p.url().endsWith("/data"))', second),
      ),
      /false/,
    )
    const restart = { round: i, thresholdMs: traceThreshold, events: [], complete: false }
    const beforeRestart = await relayMemory()
    const restartStart = performance.now()
    const mark = (phase, tabs) => {
      const ms = Math.round(performance.now() - restartStart)
      const last = restart.events.at(-1)
      if (last?.phase === phase && last.tabs === tabs) {
        last.lastMs = ms
        last.count++
      } else {
        restart.events.push({ phase, tabs, ms, lastMs: ms, count: 1 })
      }
    }
    try {
      await timed('relay.restart.reconnect', async () => {
        mark('stop')
        await stopRelay()
        mark('spawn')
        startRelay()
        await connected(mark)
        mark('check-owner')
        const owner = await execute('return context.pages().some(p=>p.url().endsWith("/data"))')
        restart.ownerSawTab = /true/.test(owner)
        assert.match(owner, /true/)
        mark('check-isolation')
        const other = await execute('return context.pages().some(p=>p.url().endsWith("/data"))', second)
        restart.otherSawTab = /true/.test(other)
        assert.match(other, /false/)
        mark('check-state')
        assert.match(await execute('return typeof state.p'), /undefined/)
        restart.complete = true
      })
    } finally {
      restart.durationMs = Math.round(performance.now() - restartStart)
      if (!restart.complete || restart.durationMs >= traceThreshold) {
        // Read ownership after the measured interval, without retrying the failed command.
        const status = await relayRequest('/cli/sessions?tabs=1', undefined, 1000).catch(() => null)
        const assigned = (sessionId) => status?.sessions?.find((session) => session.id === sessionId)
          ?.tabUrls?.some((url) => url.endsWith('/data')) ?? null
        restart.relayAssignedOwner = assigned(id)
        restart.relayAssignedOther = assigned(second)
        if (!restart.complete) {
          const observation = await inspectRestartFixture()
          restart.fixtureAfterFailure = observation && { ...observation, ms: Math.round(performance.now() - restartStart) }
        }
        report.restartTraces.push(restart)
        const traceDir = path.join(root, 'benchmarks', 'local', 'history', 'traces')
        await fs.mkdir(traceDir, { recursive: true })
        const traceFile = path.join(traceDir, path.basename(output, '.json') + '-' + i + '.json')
        await fs.writeFile(traceFile + '.tmp', JSON.stringify(restart, null, 2))
        await fs.rename(traceFile + '.tmp', traceFile)
      }
    }
    await request('/cli/session/delete', { sessionId: second })
    await timed('session.close', () => request('/cli/session/delete', { sessionId: id, closeCreatedTabs: true }))
    const afterClose = await relayMemory()
    report.relayMemory.push({ round: i, peakRssBytes: Math.max(beforeRestart.peakRssBytes, afterClose.peakRssBytes), afterCloseRssBytes: afterClose.rssBytes })
    if (recording) recordHostLoad(i)
    finishRound(i, true)
    console.log(i ? 'Sample ' + i + ' / ' + rounds : 'Warm-up passed')
  }
  delete report.round
  delete report.lastOperation
  report.cleanRevision &&= clean() && revision === gitOutput(['rev-parse', 'HEAD'])
  report.complete = true
} finally {
  if (roundStart !== undefined) finishRound(report.round, false)
  hostLoad.end = recordHostLoad()
  await mcp.close()
  await browser?.close()
  await stopRelay()
  server.close()
  oopifServer.close()
  reservation.close()
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 })
  await fs.mkdir(reportDir, { recursive: true })
  await fs.writeFile(output + '.tmp', JSON.stringify(report, null, 2))
  await fs.rename(output + '.tmp', output)
  console.log(output)
  if (flags.has('--save-baseline') && report.complete) {
    const historyDir = path.join(root, 'benchmarks', 'local', 'history')
    await fs.mkdir(historyDir, { recursive: true })
    const variant = `${report.driver}-${report.humanInput ? 'human' : 'direct'}`
    for (const filename of ['baseline.json', `baseline-${variant}.json`]) {
      const dest = path.join(historyDir, filename)
      const destTmp = dest + '.' + process.pid + '.tmp'
      await fs.copyFile(output, destTmp)
      await fs.rename(destTmp, dest)
      console.log('Saved baseline:', dest)
    }
  }
  console.log(await writeReport(reportDir))
}
if (report.hostLoad.noisy) {
  console.warn(
    `WARNING: Host load was noisy (maxLoad1=${report.hostLoad.maxLoad1}, cpuCount=${report.hostLoad.cpuCount}). Treat timing deltas with caution.`,
  )
}
for (const [name, values] of Object.entries(samples)) {
  const sorted = [...values].sort((a, b) => a - b)
  console.log(
    name,
    'p50',
    sorted[Math.ceil(sorted.length * 0.5) - 1],
    sorted.length < 20 ? 'max' : 'p95',
    sorted[Math.ceil(sorted.length * 0.95) - 1],
    'ms, n=' + sorted.length,
  )
}
