import assert from 'node:assert/strict'
import test from 'node:test'
import { compareReports, summarizeReport } from './compare.mjs'

const MB = 1024 * 1024

function makeReport(overrides = {}) {
  return {
    schema: 2,
    workload: 'abc123',
    node: 'v22.0.0',
    chrome: '153.0.0.0',
    platform: 'darwin',
    arch: 'arm64',
    cpu: 'Sample CPU',
    driver: 'playwright',
    humanInput: false,
    rounds: 3,
    revision: '11111111aaaaaaaa',
    cleanRevision: true,
    complete: true,
    samples: {
      'fast.noop': [5, 5, 5],
      'slow.render': [200, 210, 220],
      'mid.click': [40, 40, 40],
      'extra.a': [10, 10, 10],
      'extra.b': [20, 20, 20],
      'extra.c': [30, 30, 30],
    },
    commandRounds: [
      {
        index: 0,
        complete: true,
        durationMs: 9999,
        groups: { warmup: { commands: 100, failed: 0, input: 5000, output: 5000 } },
      },
      {
        index: 1,
        complete: true,
        durationMs: 1000,
        groups: { a: { commands: 10, failed: 0, input: 100, output: 200 } },
      },
      {
        index: 2,
        complete: true,
        durationMs: 2000,
        groups: { a: { commands: 22, failed: 2, input: 120, output: 240 } },
      },
      {
        index: 3,
        complete: true,
        durationMs: 1000,
        groups: { a: { commands: 12, failed: 0, input: 110, output: 210 } },
      },
    ],
    relayMemory: [
      { round: 0, peakRssBytes: 90 * MB, afterCloseRssBytes: 40 * MB },
      { round: 1, peakRssBytes: 100 * MB, afterCloseRssBytes: 50 * MB },
      { round: 2, peakRssBytes: 120.5 * MB, afterCloseRssBytes: 55 * MB },
      { round: 3, peakRssBytes: 110 * MB, afterCloseRssBytes: 60 * MB },
    ],
    hostLoad: {
      cpuCount: 8,
      start: { load1: 1.0, load5: 1.0 },
      end: { load1: 2.0, load5: 1.5 },
      rounds: [{ round: 1, load1: 1.5, load5: 1.2 }],
      maxLoad1: 2.0,
      noisy: false,
    },
    ...overrides,
  }
}

test('summarizeReport calculates round median, throughput, tokens, RSS MB, and top-5 bottlenecks', () => {
  const summary = summarizeReport(makeReport())

  assert.equal(summary.roundMedianMs, 1000)
  assert.equal(summary.roundP95Ms, 2000)
  // Round 1: 10/1=10, Round 2: (22-2)/2=10, Round 3: 12/1=12 -> median 10
  assert.equal(summary.throughputCmdPerSec, 10)
  // Input medians: [100, 110, 120] -> 110; Output: [200, 210, 240] -> 210; Total: [300, 320, 360] -> 320
  assert.equal(summary.inputTokens, 110)
  assert.equal(summary.outputTokens, 210)
  assert.equal(summary.tokensPerRound, 320)
  assert.equal(summary.peakRssMb, 120.5)
  // afterClose includes round 0..3 sorted: [40, 50, 55, 60] -> index ceil(4*0.5)-1 = 1 -> 50
  assert.equal(summary.afterCloseRssMb, 50)
  assert.deepEqual(
    summary.topBottlenecks.map((b) => b.scenario),
    ['slow.render', 'mid.click', 'extra.c', 'extra.b', 'extra.a'],
  )
  assert.deepEqual(summary.hostLoad, { maxLoad1: 2.0, cpuCount: 8, noisy: false })
})

test('compareReports flags genuine regressions, ignores sub-5ms jitter, marks FASTER, and warns on noise/dirty', () => {
  const base = makeReport()
  const candidate = makeReport({
    revision: '22222222bbbbbbbb',
    cleanRevision: false,
    samples: {
      'fast.noop': [6, 6, 6], // +20%, but only +1ms -> ignored
      'slow.render': [240, 250, 260], // 210 -> 250 (+19%, +40ms) -> regression
      'mid.click': [30, 30, 30], // -25% -> FASTER
      'extra.a': [10, 10, 10],
      'extra.b': [20, 20, 20],
      'extra.c': [30, 30, 30],
    },
    hostLoad: {
      cpuCount: 8,
      start: { load1: 9.0, load5: 7.0 },
      end: { load1: 10.0, load5: 8.0 },
      rounds: [],
      maxLoad1: 10.0,
      noisy: true,
    },
  })

  const result = compareReports(base, candidate)

  assert.equal(result.rows[0].scenario, 'slow.render')
  assert.equal(result.rows[0]['#'], 1)
  assert.equal(result.rows[0].status, 'SLOWER')

  const mid = result.rows.find((row) => row.scenario === 'mid.click')
  assert.equal(mid.status, 'FASTER')

  assert.deepEqual(
    result.regressions.map((r) => r.scenario),
    ['slow.render'],
  )
  assert.equal(result.warnings.length, 2)
  assert.match(result.warnings[0], /noisy host load/i)
  assert.match(result.warnings[1], /dirty git working tree/i)
})

test('compareReports throws on mismatched workload or chrome version', () => {
  const base = makeReport()
  assert.throws(() => compareReports(base, makeReport({ workload: 'different' })), /Incompatible workload/)
  assert.throws(() => compareReports(base, makeReport({ chrome: '154.0.0.0' })), /Incompatible chrome/)
})
