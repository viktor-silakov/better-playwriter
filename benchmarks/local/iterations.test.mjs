import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewRuns } from './iterations.mjs'

function series(times, target = 'round') {
  return times.map((durationMs, i) => ({
    revision: ['A', 'A', 'B', 'A', 'B'][i],
    time: i + 1,
    rounds: 5,
    target,
    complete: true,
    clean: true,
    env: [],
    workload: 'fixture',
    tokenizer: 'fixed',
    samples: { click: Array(5).fill(10) },
    commandRounds: Array.from({ length: 5 }, (_, j) => ({
      index: j + 1,
      complete: true,
      durationMs,
      groups: { task: { input: 2, output: 8, commands: 1, failed: 0 } },
    })),
  }))
}
test('requires both independent candidate pairs to beat the calibration and every guardrail', () => {
  for (const [times, expected] of [
    [[100, 100, 90, 100, 90], true],
    [[100, 100, 90, 100, 100], false],
    [[120, 100, 90, 100, 90], false],
  ]) {
    const runs = series(times)
    reviewRuns(runs)
    assert.equal(runs[2].decision.accepted, false)
    assert.equal(runs[4].decision.accepted, expected)
  }
})
test('extra token savings cannot promote a speed target, and a failed repeat breaks a pair', () => {
  for (const mode of ['unrelated', 'failure', 'wrong-target', 'guardrail']) {
    const runs = series(mode === 'unrelated' ? [100, 100, 100, 100, 100] : [100, 100, 90, 100, 90])
    if (mode === 'unrelated') for (const i of [2, 4]) for (const r of runs[i].commandRounds) r.groups.task.output = 5
    if (mode === 'failure') runs[2].complete = false
    if (mode === 'wrong-target') runs[0].target = runs[4].target = 'click'
    if (mode === 'guardrail') runs[4].commandRounds[0].groups.task.failed = 1
    reviewRuns(runs)
    assert.equal(runs[4].decision.accepted, false, mode)
  }
})
test('recorded decisions survive an incremental report rebuild', () => {
  const runs = series([100, 100, 90, 100, 90])
  reviewRuns(runs.slice(0, 3))
  const saved = structuredClone(runs[2].decision)
  reviewRuns(runs)
  assert.deepEqual(runs[2].decision, saved)
  assert.equal(runs[4].decision.version, 2)
  assert.deepEqual(runs[4].decision.evidence, [1, 2, 3, 4, 5])
})

test('named historical policies keep their decisions outside the current calibration series', () => {
  const runs = series([100, 100, 90, 100, 90])
  const old = { ...runs[0], policy: 'paired-series-1', revision: 'old', decision: { accepted: true, version: 8 } }
  reviewRuns([old, ...runs])
  assert.equal(old.decision.version, 8)
  assert.equal(runs[0].decision.version, 1)
  assert.equal(runs[4].decision.version, 2)
})
