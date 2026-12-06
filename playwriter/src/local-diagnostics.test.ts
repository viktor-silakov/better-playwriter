import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { EXTENSION_IDS } from './utils.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLocalDiagnostics, diagnosticPath, readLocalDiagnostics } from './local-diagnostics.js'

let dir: string
const port = 39961
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-diagnostics-'))
  vi.stubEnv('BETTER_PLAYWRITER_DATA_DIR', dir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await fs.rm(dir, { recursive: true, force: true })
})

it('keeps both generations, only accepts version numbers and reports incomplete lines', async () => {
  const file = diagnosticPath(port)
  const emit = createLocalDiagnostics(port)
  emit.record('snapshot', 'ok', 12, { instance: 'bad-label', version: 'private-sentinel' })
  await emit.flush()
  expect(await fs.readFile(file, 'utf8')).not.toMatch(/bad-label|private-sentinel/)
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
  await fs.appendFile(file, 'x'.repeat(2 * 1024 * 1024) + '\n')
  const next = createLocalDiagnostics(port)
  next.record('snapshot', 'timeout', 54)
  await next.flush()
  const report = readLocalDiagnostics(port, 1)
  expect(report.rows).toMatchObject([{ op: 'snapshot', outcomes: { ok: 1, timeout: 1 }, p50Ms: 12, p95Ms: 54 }])
  expect(report.invalidLines).toBe(1)
  expect(report.recentProblems).toMatchObject([{ op: 'snapshot', outcome: 'timeout' }])
  expect(() => readLocalDiagnostics(port, 0)).toThrow()
})

it('bounds pending writes, counts lost samples, and resumes after a filesystem error', async () => {
  const journal = createLocalDiagnostics(port)
  const conflict = path.dirname(diagnosticPath(port))
  await fs.writeFile(conflict, '')
  journal.record('session.list', 'ok')
  await journal.flush()
  await fs.unlink(conflict)
  for (let i = 0; i < 550; i++) journal.record('click', 'ok', i)
  await Promise.all([journal.flush(), journal.flush()])
  const report = readLocalDiagnostics(port, 24)
  expect(report.dropped).toBe(39)
  expect(report.rows.find((row) => row.op === 'click')?.count).toBe(512)
})

it('records real relay execution, helper timings and extension readiness without payloads', async () => {
  const { setupTestContext, cleanupTestContext } = await import('./test-utils.js')
  const testPort = 20067
  const journal = createLocalDiagnostics(testPort)
  const ctx = await setupTestContext({
    port: testPort,
    tempDirPrefix: 'local-diagnostic-test-',
    toggleExtension: true,
    relayOptions: { diagnostics: journal.record },
  })
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${testPort}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(res.ok).toBe(true)
    return (await res.json()) as { id?: string; isError?: boolean }
  }
  try {
    const { id } = await post('/cli/session/new', { cwd: dir })
    expect(id).toBeTruthy()
    const execute = (code: string) => post('/cli/execute', { sessionId: id, code })
    expect(
      await execute(`
      state.p = await context.newPage()
      await state.p.setContent('<button>private-sentinel</button>')
      await state.p.getByRole('button').click()
      return await snapshot({page: state.p})
    `),
    ).toMatchObject({ isError: false })
    expect((await execute("throw new TypeError('private-sentinel')")).isError).toBe(true)
    const timedOut = await post('/cli/execute', {
      sessionId: id,
      timeout: 100,
      code: 'await new Promise(() => {})',
    })
    expect(timedOut.isError).toBe(true)
    await post('/cli/session/delete', { sessionId: id, closeCreatedTabs: true })
    // One synthetic install reconnects across two capability sets. Neither socket sends inventory.
    for (const capability of ['', 'inventory-ready-v1']) {
      const url = new URL(`ws://127.0.0.1:${testPort}/extension`)
      url.searchParams.set('installId', 'private-sentinel')
      url.searchParams.set('capabilities', capability)
      const socket = new WebSocket(url, { origin: `chrome-extension://${EXTENSION_IDS[0]}` })
      await once(socket, 'open')
      const closed = once(socket, 'close')
      socket.close(1000)
      await closed
    }
  } finally {
    await cleanupTestContext(ctx)
    await journal.flush()
  }
  const report = readLocalDiagnostics(testPort, 1)
  const ops = (op: string) => report.rows.filter((row) => row.op === op)
  const ready = ops('extension.ready')
  expect(ready).toHaveLength(2)
  expect(ready).toContainEqual(expect.objectContaining({ timed: 1, outcomes: { unconfirmed: 1, not_ready: 1 } }))
  const real = ready.find((row) => row.outcomes.ok === 1)
  expect(real?.instance).toMatch(/^[0-9a-f]{12}$/)
  expect(ops('execute')).toEqual([
    expect.objectContaining({
      timed: 3,
      outcomes: { ok: 1, type_error: 1, timeout: 1 },
      instance: real?.instance,
    }),
  ])
  for (const op of ['click', 'snapshot', 'session.new', 'session.delete'])
    expect(ops(op)[0].outcomes).toEqual({ ok: 1 })
  expect(await fs.readFile(diagnosticPath(testPort), 'utf8')).not.toContain('private-sentinel')
})
