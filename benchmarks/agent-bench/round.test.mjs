import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { plan, begin, compareRounds, finish, summarize } from './round.mjs'

test('every assignment is counted, including timeout, unstarted and an incorrect completion claim', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-round-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  plan(dir, ['find-a', 'find-b', 'change-a'], { model: 'fixture', instructions: 'v1', budgetMs: 10000 })
  const attempt = new URL(begin(dir, 'find-a', 'http://localhost').url).searchParams.get('attempt')
  const event = {
    app: 'find-a',
    attempt,
    t: Date.now(),
    trusted: true,
    task: 'dispatch',
    value: { sequence: ['P27'], rows: ['P14', 'P27', 'P36'] },
  }
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(event) + '\n')
  finish(dir, 'find-a', { status: 'completed', claimed: ['dispatch'], answer: 'Selected.' })
  begin(dir, 'find-b', 'http://localhost')
  assert.equal(summarize(dir, Date.now() + 20000).timedOutEpisodes, 1)
  finish(dir, 'find-b', { status: 'partial', claimed: ['dispatch'], answer: 'Selected.' })
  let summary = summarize(dir)
  assert.equal(summary.assigned, 3)
  assert.equal(summary.firstAttemptPassed, 1)
  assert.equal(summary.falseDone, 1)
  assert.equal(summary.episodeMsPerPassedTask, null)
  begin(dir, 'change-a', 'http://localhost')
  finish(dir, 'change-a', { status: 'timeout', claimed: [], answer: '' })
  for (const app of ['find-a', 'find-b', 'change-a'])
    fs.writeFileSync(path.join(dir, app, 'calls.jsonl'), '{"inputTokens":2,"outputTokens":5}\n')
  summary = summarize(dir)
  assert.equal(summary.toolTokensPerPassedTask, 21)
  assert.equal(summary.timedOutEpisodes, 1)
  assert.throws(() => begin(dir, 'find-a', 'http://localhost'), /EEXIST/)
})

test('early tasks survive episode timeout, late actions are labeled, actual failed costs are charged', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-deadline-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  plan(dir, ['data', 'find-a', 'shop'], {
    model: 'fixture',
    instructions: 'v1',
    budgetMs: 10000,
    build: 'A',
    driver: 'fixture',
    inputMode: 'off',
  })
  const cases = [
    ['data', 'record', 3721, 1000, 14000],
    ['find-a', 'dispatch', { action: 'P27', rows: ['P14', 'P27', 'P36'] }, 7000, 8000],
    ['shop', 'budget', 35, 11000, 12000],
  ]
  for (const [app, task, value, actionMs, replyMs] of cases) {
    const attempt = new URL(begin(dir, app, 'http://localhost').url).searchParams.get('attempt')
    const start = JSON.parse(fs.readFileSync(path.join(dir, app, 'start.json'))).at
    fs.appendFileSync(
      path.join(dir, 'events.jsonl'),
      JSON.stringify({ app, task, value, attempt, t: start + actionMs, trusted: true }) + '\n',
    )
    fs.writeFileSync(
      path.join(dir, app, 'finish.json'),
      JSON.stringify({ at: start + replyMs, status: 'partial', answer: 'Done', claimed: [task] }),
    )
    fs.writeFileSync(path.join(dir, app, 'calls.jsonl'), '{"inputTokens":200,"outputTokens":300}\n')
  }
  const result = summarize(dir)
  assert.equal(result.firstAttemptPassed, 2)
  assert.equal(result.assigned, 8)
  assert.equal(result.lateClaims, 1)
  assert.equal(result.falseDone, 0)
  assert.equal(result.episodeMsPerPassedTask, 17000)
  assert.equal(result.toolTokensPerPassedTask, 750)
  assert.equal(result.comparisonReady, true)
  assert.deepEqual(compareRounds(result, structuredClone(result)).lost, [])
  const unmatched = structuredClone(result)
  unmatched.config.instructions = 'different'
  assert.throws(() => compareRounds(result, unmatched), /Different instructions/)
  assert.throws(() => compareRounds(result, { ...result, comparisonReady: false }), /pinned rubrics/)
})
