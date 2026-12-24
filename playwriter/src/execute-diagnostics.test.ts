import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPlayWriterCDPRelayServer } from './cdp-relay.js'
import { createExecutionId, type ExecutionStatus } from './execution-runs.js'
import type { ExecuteResult } from './executor.js'
import { EXTENSION_IDS } from './utils.js'
import {
  bucketRequestedTimeout, createLocalDiagnostics, diagnosticPath, observeToolMethods, readLocalDiagnostics,
  type ExecuteDiagnosticFields,
} from './local-diagnostics.js'

type FixtureSocket = { send: (data: string) => void; close: (code?: number) => void }
type SocketHandlers = {
  onOpen: (event: object, socket: FixtureSocket) => void | Promise<void>
  onMessage: (event: { data: string }, socket: FixtureSocket) => void | Promise<void>
  onClose: (event: { code?: number }, socket: FixtureSocket) => void
}

const fixture = vi.hoisted(() => ({
  fetch: undefined as ((request: Request) => Promise<Response> | Response) | undefined,
  connectOverCDP: vi.fn(),
  executeTransport: vi.fn(),
  sockets: new Map<string, SocketHandlers>(),
}))

// Run the real HTTP handlers in memory, without binding a socket or starting a daemon.
vi.mock('@hono/node-server', () => ({
  createAdaptorServer({ fetch }: { fetch: typeof fixture.fetch }) {
    fixture.fetch = fetch
    const server = new EventEmitter()
    return Object.assign(server, { listen: () => server.emit('listening'), close: () => server.emit('close') })
  },
}))
vi.mock('@hono/node-server/conninfo', () => ({
  getConnInfo: () => ({ remote: { address: '127.0.0.1' } }),
}))
vi.mock('@hono/node-ws', () => ({
  createNodeWebSocket: () => ({
    injectWebSocket: () => {},
    upgradeWebSocket: (handlers: (c: Context) => SocketHandlers) => (c: Context) => {
      fixture.sockets.set(c.req.path, handlers(c))
      return c.text('Fixture socket ready')
    },
  }),
}))
vi.mock('undici', () => ({ fetch: fixture.executeTransport, Agent: class {} }))
vi.mock('./playwright-import.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./playwright-import.js')>(),
  getChromium: async () => ({
    connectOverCDP: fixture.connectOverCDP,
    runWithAbortSignal: (_signal: AbortSignal, run: () => unknown) => run(),
  }),
}))

const port = 39963
const marker = 'private-fixture-marker'
const runFile = promisify(execFile)
let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'execute-diagnostics-'))
  vi.stubEnv('BETTER_PLAYWRITER_DATA_DIR', dir)
  vi.stubEnv('BETTER_PLAYWRITER_EXEC_TIMEOUT', '')
  vi.stubEnv('BETTER_PLAYWRITER_TELEMETRY', '0')
})
afterEach(async () => {
  fixture.fetch = undefined
  fixture.sockets.clear()
  fixture.executeTransport.mockReset()
  fixture.connectOverCDP.mockReset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await fs.rm(dir, { recursive: true, force: true })
})

async function startFixtureRelay(journal: ReturnType<typeof createLocalDiagnostics>, commandTimeout?: number) {
  return startPlayWriterCDPRelayServer({
    port,
    diagnostics: journal.record,
    logger: { log: () => {}, error: () => {} },
    cdpLogger: { log: () => {}, flush: async () => {}, logFilePath: '' },
    extensionTimeouts: { ...(commandTimeout !== undefined && { command: commandTimeout }) },
  })
}

describe('execute timeout journal', () => {
  it('buckets the effective limit with dedicated buckets for 10s and 300s', () => {
    expect([1, 10_000, 10_001, 60_000, 299_999, 300_000, 300_001].map(bucketRequestedTimeout))
      .toEqual(['<10s', '10s', '>10s to <60s', '60s to <300s', '60s to <300s', '300s', '>300s'])
    expect([undefined, null, '300000', -1, 0, NaN, Infinity].map(bucketRequestedTimeout).every(value => value === undefined))
      .toBe(true)
  })

  it('validates new fields on write and read, and counts older timeouts across the window', async () => {
    const journal = createLocalDiagnostics(port)
    const file = diagnosticPath(port)
    const invalid = { requestedTimeoutBucket: marker, terminalStage: marker, action: marker } as unknown as ExecuteDiagnosticFields
    journal.record('execute', 'timeout', 200, undefined, invalid)
    journal.record('execute', 'timeout', 200, undefined, { terminalStage: 'queue' })
    journal.record('execute', 'ok', 200, undefined, { terminalStage: 'action', requestedTimeoutBucket: '10s' })
    journal.record('click', 'timeout', 200, undefined, { terminalStage: 'action', requestedTimeoutBucket: '10s' })
    for (let i = 0; i < 21; i++) {
      journal.record('execute', 'timeout', 200, undefined, { terminalStage: 'action', requestedTimeoutBucket: '300s' })
    }
    await journal.flush()
    const written = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    for (const event of written.slice(0, 4)) {
      expect(event).not.toHaveProperty('terminalStage')
      expect(event).not.toHaveProperty('requestedTimeoutBucket')
    }
    expect(JSON.stringify(written)).not.toContain(marker)

    const legacy = { at: Date.now(), op: 'execute', outcome: 'timeout', ms: 300_000 }
    await fs.writeFile(file + '.1', JSON.stringify(legacy) + '\n')
    await fs.appendFile(file, JSON.stringify({ ...legacy, ...invalid, terminalStage: 'action', action: marker, code: marker }) + '\n')
    const report = readLocalDiagnostics(port, 1)
    expect(report.invalidLines).toBe(0)
    expect(report.recentProblems).toHaveLength(20)
    expect(report.recentProblems[0]).toMatchObject(legacy)
    expect(report.recentProblems[0].terminalStage).toBe('action')
    expect(report.recentProblems[0]).not.toHaveProperty('action')
    expect(report.recentProblems[0].requestedTimeoutBucket).toBeUndefined()
    expect(report.executeTimeouts).toEqual([
      { terminalStage: 'unknown', count: 3 },
      { terminalStage: 'action', requestedTimeoutBucket: '300s', count: 21 },
      { terminalStage: 'action', count: 1 },
    ])
    expect(JSON.stringify(report)).not.toContain(marker)
  })

  it('prints timeout evidence and queued cancellation in both CLI output modes', async () => {
    const journal = createLocalDiagnostics(port)
    journal.record('execute', 'timeout', 300_000, undefined, {
      requestedTimeoutBucket: '300s', terminalStage: 'script_watchdog',
    })
    journal.record('execute', 'timeout', 999)
    journal.record('execute', 'cancelled', 10, undefined, { requestedTimeoutBucket: '10s', terminalStage: 'queue' })
    journal.record('execute', 'timeout', 500, undefined, { terminalStage: 'action', action: 'click' })
    await journal.flush()
    const runCli = (...args: string[]) => runFile(process.execPath, [
      '--import', 'tsx', fileURLToPath(new URL('./cli.ts', import.meta.url)), 'diagnostics', '--hours', '1', ...args,
    ], {
      env: { ...process.env, BETTER_PLAYWRITER_PORT: String(port) },
      timeout: 5_000,
    })
    const [json, plain] = await Promise.all([runCli('--json'), runCli()])
    // Node 26 emits this tsx loader warning before the CLI starts.
    const tsxDeprecation = new RegExp(
      /^\(node:\d+\) \[DEP0205\] DeprecationWarning: `module\.register\(\)` is deprecated\. Use `module\.registerHooks\(\)` instead\.\r?\n/.source +
      /(?:\(Use `node --trace-deprecation \.\.\.` to show where the warning was created\)\r?\n)?/.source,
    )
    for (const { stderr } of [json, plain]) expect(stderr.replace(tsxDeprecation, '')).toBe('')
    expect(JSON.parse(json.stdout)).toMatchObject({
      port, events: 4,
      executeTimeouts: [
        { terminalStage: 'script_watchdog', requestedTimeoutBucket: '300s', count: 1 },
        { terminalStage: 'unknown', count: 1 },
        { terminalStage: 'action', action: 'click', count: 1 },
      ],
      recentProblems: [
        { op: 'execute', outcome: 'timeout', terminalStage: 'action', action: 'click' },
        { op: 'execute', outcome: 'cancelled', terminalStage: 'queue', requestedTimeoutBucket: '10s' },
        { op: 'execute', outcome: 'timeout' },
        { op: 'execute', outcome: 'timeout', terminalStage: 'script_watchdog', requestedTimeoutBucket: '300s' },
      ],
    })
    expect(plain.stdout).toContain('execute timeout  stage=script_watchdog  requestedTimeout=300s  count=1')
    expect(plain.stdout).toContain('execute timeout  stage=unknown  requestedTimeout=unknown  count=1')
    expect(plain.stdout).toContain('execute cancelled stage=queue requestedTimeout=10s')
    expect(plain.stdout).toContain('execute timeout  stage=action  requestedTimeout=unknown  count=1  action=click')
  })
})

describe('relay execute timeout attribution with a synthetic driver', () => {
  const timeoutError = () => Object.assign(new Error(marker), { name: 'TimeoutError' })
  const click = vi.fn(async () => { throw timeoutError() })
  const page = { click, fill: async () => new Promise(() => {}) }
  observeToolMethods(page)
  const context = {
    on: () => {},
    pages: () => [],
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    fixturePage: page,
    waitForRelease: async () => {},
  }
  let close: (() => void) | undefined
  let journal: ReturnType<typeof createLocalDiagnostics>

  async function request<T>(route: string, body?: object, signal?: AbortSignal): Promise<T> {
    const response = await fixture.fetch!(new Request(`http://fixture.invalid${route}`, body ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    } : undefined))
    expect(response.status).toBe(200)
    return await response.json() as T
  }

  function execute(body: { sessionId: string; code: string; timeout?: number; executionId?: string }, signal?: AbortSignal) {
    return request<ExecuteResult & { execution: ExecutionStatus }>('/cli/execute', body, signal)
  }

  async function newSession() {
    const relay = await startFixtureRelay(journal)
    close = () => relay.close()
    const { id } = await request<{ id: string }>('/cli/session/new', { cdpEndpoint: 'ws://fixture.invalid', cwd: dir })
    return id
  }

  async function recentProblems() {
    await journal.flush()
    expect(await fs.readFile(diagnosticPath(port), 'utf8')).not.toContain(marker)
    return readLocalDiagnostics(port, 1).recentProblems
  }

  beforeEach(() => {
    click.mockClear()
    fixture.connectOverCDP.mockResolvedValue({
      on: () => {},
      contexts: () => [context],
      close: async () => {},
    })
    journal = createLocalDiagnostics(port)
  })
  afterEach(async () => {
    close?.()
    close = undefined
    await journal?.flush()
  })

  it('attributes a connection timeout using the relay default budget', async () => {
    fixture.connectOverCDP.mockRejectedValueOnce(timeoutError())
    const sessionId = await newSession()
    expect(await execute({ sessionId, code: 'return 1' })).toMatchObject({
      isError: true, executionOutcome: 'not_sent', execution: { state: 'failed', executionOutcome: 'not_sent' },
    })
    expect(await recentProblems()).toMatchObject([
      { op: 'execute', outcome: 'timeout', terminalStage: 'connection', requestedTimeoutBucket: '10s' },
    ])
  })

  it('aborts a hanging connectOverCDP on execute timeout without wedging operationTail and closes late abandoned browsers', async () => {
    const abandoned = Promise.withResolvers<{
      on: (event: string, cb: () => void) => void
      contexts: () => Array<typeof context>
      close: () => Promise<void>
    }>()
    let onDisconnected: (() => void) | undefined
    const abandonedClose = vi.fn(async () => {
      onDisconnected?.()
    })
    fixture.connectOverCDP.mockImplementationOnce(() => abandoned.promise)
    const sessionId = await newSession()

    expect(await execute({ sessionId, code: 'return 1', timeout: 50 })).toMatchObject({
      isError: true, executionOutcome: 'not_sent', execution: { state: 'failed', executionOutcome: 'not_sent' },
    })
    expect(await recentProblems()).toMatchObject([
      { op: 'execute', outcome: 'timeout', terminalStage: 'connection', requestedTimeoutBucket: '<10s' },
    ])

    // Subsequent execute runs cleanly through operationTail once connectOverCDP works again.
    expect(await execute({ sessionId, code: 'return 2' })).toMatchObject({
      isError: false,
      text: '[return value] 2',
      execution: { state: 'completed' },
    })

    abandoned.resolve({
      on: (event, cb) => {
        if (event === 'disconnected') onDisconnected = cb
      },
      contexts: () => [context],
      close: abandonedClose,
    })
    await vi.waitFor(() => expect(abandonedClose).toHaveBeenCalledTimes(1))

    // Late close of the abandoned browser must not clear the active session connection.
    expect(await execute({ sessionId, code: 'return 3' })).toMatchObject({
      isError: false,
      text: '[return value] 3',
      execution: { state: 'completed' },
    })
    expect(fixture.connectOverCDP).toHaveBeenCalledTimes(2)
  })

  it('uses the configured default and gives an explicit client budget precedence', async () => {
    vi.stubEnv('BETTER_PLAYWRITER_EXEC_TIMEOUT', '90000')
    fixture.connectOverCDP.mockRejectedValueOnce(timeoutError()).mockRejectedValueOnce(timeoutError())
    const sessionId = await newSession()
    expect((await execute({ sessionId, code: 'return 1' })).isError).toBe(true)
    expect((await execute({ sessionId, code: 'return 1', timeout: 300_000 })).isError).toBe(true)
    expect(await recentProblems()).toMatchObject([
      { op: 'execute', outcome: 'timeout', terminalStage: 'connection', requestedTimeoutBucket: '300s' },
      { op: 'execute', outcome: 'timeout', terminalStage: 'connection', requestedTimeoutBucket: '60s to <300s' },
    ])
  })

  it('attributes only the observed action error that reached the terminal handler', async () => {
    const sessionId = await newSession()
    const run = (code: string) => execute({ sessionId, code, timeout: 300_000 })
    expect((await run(`await context.fixturePage.click('${marker}')`)).isError).toBe(true)
    expect((await run(`
      await context.fixturePage.click('${marker}').catch(() => {});
      throw Object.assign(new Error('${marker}'), { name: 'TimeoutError' });
    `)).isError).toBe(true)
    expect(await recentProblems()).toMatchObject([
      { op: 'execute', outcome: 'timeout', terminalStage: 'unknown', requestedTimeoutBucket: '300s' },
      { op: 'click', outcome: 'timeout' },
      { op: 'execute', outcome: 'timeout', terminalStage: 'action', requestedTimeoutBucket: '300s', action: 'click' },
      { op: 'click', outcome: 'timeout' },
    ])
  })

  it('does not blame an overlapping action for the script watchdog', async () => {
    const sessionId = await newSession()
    const result = await execute({ sessionId, timeout: 35, code: `
      await Promise.all([
        context.fixturePage.click('fixture').catch(() => {}),
        context.fixturePage.fill('fixture'),
      ])
    ` })
    expect(result.isError).toBe(true)
    const problem = (await recentProblems()).find(e => e.op === 'execute')
    expect(problem).toMatchObject({ outcome: 'timeout', terminalStage: 'script_watchdog' })
    expect(problem).not.toHaveProperty('action')
  })

  it.each(['await new Promise(() => {})', 'while (true) {}'])('attributes the script watchdog for %s', async (code) => {
    const sessionId = await newSession()
    expect((await execute({ sessionId, code, timeout: 30 })).isError).toBe(true)
    expect(await recentProblems()).toMatchObject([
      { op: 'execute', outcome: 'timeout', terminalStage: 'script_watchdog', requestedTimeoutBucket: '<10s' },
    ])
  })

  it('keeps a script-thrown timeout code unattributed', async () => {
    const sessionId = await newSession()
    const code = `throw Object.assign(new Error('${marker}'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' })`
    expect((await execute({ sessionId, code })).isError).toBe(true)
    expect(await recentProblems()).toMatchObject([{ op: 'execute', outcome: 'timeout', terminalStage: 'unknown' }])
  })

  it('records cancellation before dispatch without counting the call as a started queue sample', async () => {
    const running = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    context.waitForRelease = () => {
      running.resolve()
      return release.promise
    }
    const sessionId = await newSession()
    const active = execute({ sessionId, code: 'await context.waitForRelease()', timeout: 2_000 })
    const caller = new AbortController()
    const executionId = createExecutionId()
    let queued: ReturnType<typeof execute> | undefined
    try {
      await Promise.race([running.promise, active])
      queued = execute({
        sessionId, executionId, timeout: 300_000, code: `await context.fixturePage.click('${marker}')`,
      }, caller.signal)
      await expect.poll(() => request(`/cli/execute/status/${sessionId}/${executionId}`), { timeout: 1_000 })
        .toMatchObject({ state: 'queued' })
      caller.abort()
    } finally {
      release.resolve()
      await active
      await queued
    }
    expect((await active).execution.state).toBe('completed')
    expect((await queued)?.execution.state).toBe('cancelled')
    expect((await queued)?.executionOutcome).toBe('not_sent')
    expect(click).not.toHaveBeenCalled()
    expect(await recentProblems()).toMatchObject([
      { op: 'execute', outcome: 'cancelled', terminalStage: 'queue', requestedTimeoutBucket: '300s' },
    ])
    expect(readLocalDiagnostics(port, 1).rows.find(row => row.op === 'execute.queue')?.count).toBe(1)
  })

  it('runs the CLI entry point and never replays a submit after the reply is lost', async () => {
    let submits = 0
    const button = { click: vi.fn(async () => { submits++ }) }
    const textbox = { textContent: () => String(submits) }
    Object.assign(page, {
      getByRole: (_role: string, { name }: { name: string }) => {
        if (name !== 'Отправить') throw new Error('Unknown fixture button')
        return button
      },
      getByTestId: () => textbox,
    })
    const sessionId = await newSession()
    const clickCode = "await context.fixturePage.getByRole('button', { name: 'Отправить' }).click()"
    const readCode = "return await context.fixturePage.getByTestId('count').textContent()"
    const { instanceId } = await request<{ instanceId: string }>('/version')
    const executionId = createExecutionId(instanceId)
    const dispatch = async (url: string, init?: RequestInit) => fixture.fetch!(new Request(url, init))
    fixture.executeTransport.mockImplementation(dispatch)
    vi.stubGlobal('fetch', dispatch)

    const cli = async (...args: string[]) => {
      const argv = [...process.argv]
      const exitCode = process.exitCode
      const stdout = vi.spyOn(console, 'log').mockImplementation(() => {})
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        process.argv.splice(0, process.argv.length, process.execPath, 'better-playwriter', ...args, '--host', 'http://fixture.invalid')
        process.exitCode = undefined
        vi.resetModules()
        await import('./cli.js')
        return {
          stdout: stdout.mock.calls.flat().join('\n'),
          stderr: stderr.mock.calls.flat().join('\n'),
          exitCode: process.exitCode,
        }
      } finally {
        process.argv.splice(0, process.argv.length, ...argv)
        process.exitCode = exitCode
        stdout.mockRestore()
        stderr.mockRestore()
      }
    }

    fixture.connectOverCDP.mockRejectedValueOnce(timeoutError())
    const before = await cli('-s', sessionId, '-e', clickCode)
    expect(before).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('executionOutcome=not_sent') })
    expect(button.click).not.toHaveBeenCalled()

    fixture.executeTransport.mockImplementationOnce(async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe('manual')
      await dispatch(url, init)
      throw new Error('Fixture lost the HTTP response after the submit')
    })
    const lost = await cli('-s', sessionId, '-e', clickCode, '--execution-id', executionId)
    expect(lost).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('executionOutcome=unknown') })
    expect(lost.stderr).toContain('First read the page without changing it')
    expect(button.click).toHaveBeenCalledTimes(1)

    const status = await cli('execute', 'status', sessionId, executionId, '--json')
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'completed' })
    const repeatedId = await cli('-s', sessionId, '-e', clickCode, '--execution-id', executionId)
    expect(repeatedId.stdout).toContain('This request did not run again')
    expect(button.click).toHaveBeenCalledTimes(1)
    const read = await cli('-s', sessionId, '-e', readCode)
    expect(read).toEqual({ stdout: '[return value] 1', stderr: '', exitCode: undefined })

    const userError = await cli('-s', sessionId, '-e', `${clickCode}; throw new Error('Fixture exception after clicking')`)
    expect(userError).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('executionOutcome=unknown') })
    expect(userError.stderr).toContain('Fixture exception after clicking')

    button.click.mockImplementationOnce(async () => {
      submits++
      await new Promise(() => {})
    })
    const timedOut = await cli('-s', sessionId, '-e', clickCode, '--timeout', '50')
    expect(timedOut).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('executionOutcome=unknown') })
    expect(timedOut.stderr).toContain('Code execution timed out')
    expect((await cli('-s', sessionId, '-e', readCode)).stdout).toBe('[return value] 3')

    const action = await cli('-s', sessionId, '-e', `${clickCode}; ${readCode}`)
    expect(action).toEqual({ stdout: '[return value] 4', stderr: '', exitCode: undefined })
    expect(button.click).toHaveBeenCalledTimes(4)
  })
})

it('aggregates extension command failures while excluding synthetic browser data', async () => {
  const journal = createLocalDiagnostics(port)
  const relay = await startFixtureRelay(journal, 25)
  const privateValues = {
    command: 'Fixture.privateCommand',
    code: 'fixture-private-code',
    path: '/fixture/private-file',
    url: 'https://page.fixture.invalid/private-url',
    token: 'fixture-private-token',
    tabId: 'fixture-tab',
    profileId: 'fixture-profile',
    text: 'fixture private page content',
  }
  const message = Object.values(privateValues).join(' ')
  async function connect(route: string, origin?: string) {
    const url = new URL(route, 'http://fixture.invalid')
    const response = await fixture.fetch!(new Request(url, { headers: origin ? { origin } : {} }))
    expect(response.ok).toBe(true)
    const handlers = fixture.sockets.get(url.pathname)!
    const socket: FixtureSocket = {
      send: vi.fn<(data: string) => void>(),
      close: (code) => handlers.onClose({ code }, socket),
    }
    await handlers.onOpen({}, socket)
    return { socket, message: (data: object) => handlers.onMessage({ data: JSON.stringify(data) }, socket) }
  }
  try {
    const extension = await connect(`/extension?id=${privateValues.profileId}&v=1.2.3`, `chrome-extension://${EXTENSION_IDS[0]}`)
    const driver = await connect('/cdp/fixture')
    let id = 0
    const startCommand = (method: string) => driver.message({
      id: ++id,
      sessionId: privateValues.tabId,
      method,
      params: { expression: message },
    })
    const lastRequest = () => JSON.parse(vi.mocked(extension.socket.send).mock.lastCall![0])
    async function reply(method: string, data: object) {
      const pending = startCommand(method)
      await extension.message({ id: lastRequest().id, ...data })
      await pending
    }
    await reply('Runtime.evaluate', { error: JSON.stringify({ code: -32000, message }) })
    await reply('Runtime.evaluate', { error: { code: -32000, message } })
    await reply(privateValues.command, { error: { code: privateValues.code, message } })
    await reply('Page.navigate', { error: message })
    await reply('Page.enable', { error: 'CDP command timed out after 10000ms: Page.enable (tab may be frozen/hibernated)' })
    await reply('Runtime.evaluate', { result: { value: message } })
    const sent = vi.mocked(extension.socket.send).mock.calls.length
    await startCommand('Input.dispatchMouseEvent')
    expect(extension.socket.send).toHaveBeenCalledTimes(sent + 1)
    await extension.message({ id: lastRequest().id, error: { code: -32603, message } }) // reply arrived after timeout
    const disconnected = startCommand('Page.getFrameTree')
    extension.socket.close(1006)
    await disconnected

    journal.record('extension.command', 'failed', undefined, undefined, privateValues)
    const legacy = { at: Date.now(), op: 'extension.command', outcome: 'timeout', ms: 50 }
    await journal.flush()
    const file = diagnosticPath(port)
    const written = await fs.readFile(file, 'utf8')
    for (const value of Object.values(privateValues)) expect(written).not.toContain(value)
    await fs.writeFile(file + '.1', JSON.stringify(legacy) + '\n')
    await fs.appendFile(file, JSON.stringify({ ...legacy, ...privateValues, outcome: 'failed' }) + '\n')
    const report = readLocalDiagnostics(port, 1)
    expect(report.extensionCommandErrors).toHaveLength(7)
    expect(report.extensionCommandErrors).toEqual(expect.arrayContaining([
      { command: 'unknown', code: 'timeout', outcome: 'timeout', count: 1 },
      { command: 'Runtime.evaluate', code: -32000, outcome: 'failed', count: 2 },
      { command: 'unknown', code: 'unknown', outcome: 'failed', count: 3 },
      { command: 'Page.navigate', code: 'unknown', outcome: 'failed', count: 1 },
      { command: 'Page.enable', code: 'timeout', outcome: 'failed', count: 1 },
      { command: 'Input.dispatchMouseEvent', code: 'timeout', outcome: 'timeout', count: 1 },
      { command: 'Page.getFrameTree', code: 'unknown', outcome: 'disconnected', count: 1 },
    ]))
    expect(report.recentProblems).toContainEqual(expect.objectContaining(legacy))
    const print = (...args: string[]) => runFile(process.execPath, [
      '--import', 'tsx', fileURLToPath(new URL('./cli.ts', import.meta.url)), 'diagnostics', ...args,
    ], { env: { ...process.env, BETTER_PLAYWRITER_PORT: String(port) }, timeout: 5_000 })
    const [plain, json] = await Promise.all([print(), print('--json')])
    expect(plain.stdout).toContain('extension command  command=Runtime.evaluate  code=-32000  outcome=failed  count=2')
    expect(JSON.parse(json.stdout).extensionCommandErrors).toEqual(report.extensionCommandErrors)
    for (const value of Object.values(privateValues)) {
      expect(plain.stdout).not.toContain(value)
      expect(json.stdout).not.toContain(value)
    }
  } finally {
    relay.close()
    await journal.flush()
  }
})

it.each(['ordered', 'no response', 'early fallback'])('characterizes the Runtime context replay barrier: %s', async (scenario) => {
  const journal = createLocalDiagnostics(port)
  const relay = await startFixtureRelay(journal, 250)
  async function connect(route: string, origin?: string) {
    const url = new URL(route, 'http://fixture.invalid')
    expect((await fixture.fetch!(new Request(url, { headers: origin ? { origin } : {} }))).ok).toBe(true)
    const handlers = fixture.sockets.get(url.pathname)!
    const socket: FixtureSocket = { send: vi.fn(), close: (code) => handlers.onClose({ code }, socket) }
    await handlers.onOpen({}, socket)
    const send = (data: object) => handlers.onMessage({ data: JSON.stringify(data) }, socket)
    const messages = () => vi.mocked(socket.send).mock.calls.map(([value]) => JSON.parse(value))
    return { send, messages }
  }
  try {
    const sessionId = 'fixture-target'
    const extension = await connect('/extension?id=fixture-extension&v=1.2.3', `chrome-extension://${EXTENSION_IDS[0]}`)
    const first = await connect('/cdp/fixture-first')
    const second = await connect('/cdp/fixture-second')
    const command = (id: number, method: string) => ({ id, method, sessionId, params: {} })
    const forwarded = (method: string) => extension.messages().find(m => m.params?.method === method)
    const initial = first.send(command(1, 'Runtime.enable'))
    await vi.waitFor(() => expect(forwarded('Runtime.enable')).toBeDefined(), { interval: 2, timeout: 100 })
    await extension.send({ method: 'forwardCDPEvent', params: { sessionId, method: 'Runtime.executionContextCreated',
      params: { context: { id: 1, name: 'fixture', origin: '', auxData: { isDefault: true } } } } })
    await extension.send({ id: forwarded('Runtime.enable').id, result: {} })
    await initial
    const before = second.messages().length
    const frame = second.send(command(2, 'Page.getFrameTree'))
    const enable = second.send(command(3, 'Runtime.enable'))
    await vi.waitFor(() => expect(forwarded('Runtime.getIsolateId')).toBeDefined(), { interval: 2, timeout: 100 })
    const probe = forwarded('Runtime.getIsolateId')
    const frames = forwarded('Page.getFrameTree')
    const order = () => second.messages().slice(before).flatMap(m =>
      m.method === 'Runtime.executionContextCreated' ? ['context'] : m.id === 2 ? ['frames'] : m.id === 3 ? ['enable'] : [])
    expect(order()).toEqual([])
    if (scenario === 'ordered') {
      await extension.send({ id: frames.id, result: {} })
      await frame
      expect(order()).toEqual(['frames'])
      await extension.send({ id: probe.id, result: {} })
      await enable
      await frame
      expect(order()).toEqual(['frames', 'context', 'enable'])
    } else if (scenario === 'early fallback') {
      // A definitive response normally orders with the frame response. Independently ending
      // the probe wait does not: an immediate synthetic rejection models that missing fence.
      await extension.send({ id: probe.id, error: { code: -32000, message: 'fixture rejection' } })
      await enable
      expect(order()).toEqual(['context', 'enable'])
      await extension.send({ id: frames.id, result: {} })
      await frame
      expect(order()).toEqual(['context', 'enable', 'frames'])
    } else {
      // The relay's fallback cannot infer a frame response from a missing probe response.
      await frame
      await enable
      expect(order()).toEqual(['frames', 'context', 'enable'])
      expect(second.messages().find(m => m.id === 2)?.error).toBeDefined()
      await extension.send({ id: probe.id, result: {} })
      expect(order()).toEqual(['frames', 'context', 'enable'])
      await journal.flush()
      expect(readLocalDiagnostics(port, 1).extensionCommandErrors).toContainEqual({
        command: 'Runtime.getIsolateId', code: 'timeout', outcome: 'timeout', count: 1,
      })
    }
  } finally {
    relay.close()
    await journal.flush()
  }
})
