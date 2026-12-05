// The controller owns assignments, timing and captured replies. Fixture evidence is recorded separately.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { apps, dispatchActions, formerHoldout, holdout, score } from './tasks.mjs'

export const catalog = { ...apps, ...formerHoldout, ...holdout }
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const create = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2), { flag: 'wx' })
const lines = (file) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
const folder = (dir, app) => {
  assert(Object.hasOwn(catalog, app), 'Unknown app')
  return path.join(dir, app)
}

function rubricHash() {
  const pages = new URL('./pages/', import.meta.url)
  const hash = createHash('sha256')
  const files = [
    './tasks.mjs',
    './round.mjs',
    './server.mjs',
    ...fs
      .readdirSync(pages)
      .sort()
      .map((name) => './pages/' + name),
  ]
  for (const file of files) hash.update(file).update(fs.readFileSync(new URL(file, import.meta.url)))
  return hash.digest('hex')
}

export function plan(dir, names, config) {
  assert(names.length && new Set(names).size === names.length)
  assert(Number.isSafeInteger(config.budgetMs) && config.budgetMs > 0, 'Set a positive episode budget in milliseconds')
  assert(config.model && config.instructions, 'Record the model and instruction revision')
  const assignments = names.map((app) => {
    assert(Object.hasOwn(catalog, app), 'Unknown app')
    return { app, attempt: randomUUID(), tasks: catalog[app].tasks.map(([id]) => id) }
  })
  fs.mkdirSync(dir, { recursive: true })
  create(path.join(dir, 'plan.json'), { schema: 2, rubric: rubricHash(), config, assignments })
  for (const { app } of assignments) fs.mkdirSync(folder(dir, app))
}

export function begin(dir, app, origin) {
  const assignment = read(path.join(dir, 'plan.json')).assignments.find((row) => row.app === app)
  assert(assignment, 'Unassigned app')
  const url = new URL(catalog[app].path, origin)
  url.searchParams.set('attempt', assignment.attempt)
  create(path.join(folder(dir, app), 'start.json'), { at: Date.now() })
  return { url: url.href, tasks: catalog[app].tasks.map(([id, prompt]) => ({ id, prompt })) }
}

export function finish(dir, app, outcome) {
  const home = folder(dir, app)
  read(path.join(home, 'start.json'))
  const ids = catalog[app].tasks.map(([id]) => id)
  assert(['completed', 'partial', 'timeout'].includes(outcome.status))
  assert(
    typeof outcome.answer === 'string' &&
      Array.isArray(outcome.claimed) &&
      outcome.claimed.every((id) => ids.includes(id)),
  )
  create(path.join(home, 'finish.json'), {
    status: outcome.status,
    answer: outcome.answer,
    claimed: outcome.claimed,
    at: Date.now(),
  })
}

function collateral(app, events) {
  const values = (task) => events.filter((e) => e.trusted === true && e.task === task).map((e) => e.value)
  const countExtra = (items, expected) => items.length - Number(items.includes(expected))
  if (app === 'data') return countExtra(values('delete-file'), 'report-final.pdf')
  if (app === 'travel') return countExtra(values('delete'), 'Old draft') + countExtra(values('undo'), 'Old draft')
  if (app === 'account') return countExtra(values('delete'), 'Q4 notes')
  if (app === 'notes') return countExtra(values('like'), 41)
  if (app.startsWith('change-') || app.startsWith('recover-')) {
    const seq = dispatchActions(events)
    const target = app.endsWith('-a') ? 'P27' : 'R45'
    return app.startsWith('change-')
      ? countExtra(seq, target)
      : countExtra(
          seq.filter((x) => x.startsWith('archive ')),
          'archive ' + target,
        )
  }
  const single = { shop: 'ship', frames: 'contact', wizard: 'apply', booking: 'book' }[app]
  return single ? Math.max(0, values(single).length - 1) : 0
}

export function summarize(dir, now = Date.now()) {
  const { rubric, config, assignments } = read(path.join(dir, 'plan.json'))
  const events = lines(path.join(dir, 'events.jsonl'))
  const episodes = assignments.map(({ app, attempt, tasks }) => {
    const home = folder(dir, app)
    const optional = (name) => (fs.existsSync(path.join(home, name)) ? read(path.join(home, name)) : null)
    const start = optional('start.json')?.at
    const end = optional('finish.json')
    const elapsed = start === undefined ? null : (end?.at ?? now) - start
    const deadline = start + config.budgetMs
    const timeout = start !== undefined && (end ? end.at > deadline || end.status === 'timeout' : now >= deadline)
    const evidence = events.filter(
      (e) => e.app === app && e.attempt === attempt && e.t >= start && e.t <= (end?.at ?? now),
    )
    const timely = evidence.filter((e) => e.t <= deadline)
    const sideEffects = collateral(app, evidence)
    const observed = score(app, evidence, { attempt, answer: end?.answer ?? '' })
    const withinBudget = score(app, timely, { attempt, answer: end && end.at <= deadline ? end.answer : '' })
    const passed = tasks.filter((id) => (end || timeout) && withinBudget[id] && observed[id])
    const claims = end?.status === 'completed' ? tasks : [...new Set(end?.claimed ?? [])]
    const verifiedMs = Object.fromEntries(
      passed.map((id) => {
        const last = timely.findLast((e) => e.trusted === true && e.task === id)
        // All tasks in an app are handed to the agent together. The receipt also needs a final reply.
        return [id, (app === 'wizard' ? end.at : last.t) - start]
      }),
    )
    const callsFile = path.join(home, 'calls.jsonl')
    const calls = lines(callsFile)
    return {
      app,
      tasks,
      passed,
      observed,
      withinBudget,
      verifiedMs,
      sideEffects,
      timeout,
      finished: Boolean(end),
      lateClaims: claims.filter((id) => observed[id] && !withinBudget[id]),
      status: timeout ? 'timeout' : (end?.status ?? (start === undefined ? 'unstarted' : 'unfinished')),
      falseClaims: claims.filter((id) => !observed[id]),
      elapsedMs: !end && timeout ? config.budgetMs : elapsed,
      toolTokens:
        fs.existsSync(callsFile) &&
        calls.every((c) => Number.isFinite(c.inputTokens) && Number.isFinite(c.outputTokens))
          ? calls.reduce((n, c) => n + c.inputTokens + c.outputTokens, 0)
          : null,
    }
  })
  const all = episodes.reduce((n, e) => n + e.tasks.length, 0)
  const cleanEpisodes = episodes.filter(
    (e) =>
      e.status === 'completed' &&
      e.passed.length === e.tasks.length &&
      e.sideEffects === 0 &&
      e.falseClaims.length === 0,
  ).length
  const passed = episodes.reduce((n, e) => n + e.passed.length, 0)
  const elapsed = episodes.reduce((n, e) => n + (e.elapsedMs ?? 0), 0)
  const finalized = episodes.every((e) => e.finished)
  const sets = {}
  for (const e of episodes) {
    const set = Object.hasOwn(apps, e.app)
      ? 'main'
      : Object.hasOwn(formerHoldout, e.app)
        ? 'regression'
        : e.app === 'travel'
          ? 'travel'
          : e.app.split('-')[0]
    const counts = (sets[set] ??= { assigned: 0, passed: 0 })
    counts.assigned += e.tasks.length
    counts.passed += e.passed.length
  }
  const currentRubric = rubricHash()
  return {
    config,
    comparisonReady:
      finalized &&
      rubric === currentRubric &&
      ['model', 'instructions', 'build', 'driver', 'inputMode'].every((key) => Boolean(config[key])),
    lateClaims: episodes.reduce((n, e) => n + e.lateClaims.length, 0),
    rubricAtAssignment: rubric ?? null,
    rubricAtScoring: currentRubric,
    sets,
    assigned: all,
    firstAttemptPassed: passed,
    cleanEpisodes,
    assignedEpisodes: episodes.length,
    falseDone: episodes.reduce((n, e) => n + e.falseClaims.length, 0),
    observedSideEffects: episodes.reduce((n, e) => n + e.sideEffects, 0),
    timedOutEpisodes: episodes.filter((e) => e.timeout).length,
    episodeMsPerPassedTask: finalized && passed ? elapsed / passed : null,
    toolTokensPerPassedTask:
      finalized && passed && episodes.every((e) => e.toolTokens !== null)
        ? episodes.reduce((n, e) => n + e.toolTokens, 0) / passed
        : null,
    episodes,
  }
}

export function compareRounds(base, candidate) {
  assert(base.comparisonReady && candidate.comparisonReady, 'Use finished rounds with pinned rubrics and configuration')
  assert.equal(base.rubricAtAssignment, candidate.rubricAtAssignment, 'Different rubrics')
  for (const key of ['model', 'instructions', 'driver', 'inputMode', 'budgetMs'])
    assert.equal(base.config[key], candidate.config[key], 'Different ' + key)
  const tasks = (result) =>
    new Map(result.episodes.flatMap((e) => e.tasks.map((id) => [e.app + '/' + id, e.passed.includes(id)])))
  const before = tasks(base),
    after = tasks(candidate)
  assert.deepEqual([...before.keys()].sort(), [...after.keys()].sort(), 'Different assignments')
  return {
    base: base.config.build,
    candidate: candidate.config.build,
    assigned: before.size,
    gained: [...after.keys()].filter((id) => after.get(id) && !before.get(id)),
    lost: [...after.keys()].filter((id) => !after.get(id) && before.get(id)),
    results: [base, candidate].map((r) => ({
      sets: r.sets,
      cleanEpisodes: r.cleanEpisodes,
      falseDone: r.falseDone,
      sideEffects: r.observedSideEffects,
      timeouts: r.timedOutEpisodes,
      msPerPass: r.episodeMsPerPassedTask,
      toolTokensPerPass: r.toolTokensPerPassedTask,
    })),
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [command, dir, app, ...rest] = process.argv.slice(2)
  if (command === 'plan')
    plan(dir, app ? [app, ...rest] : Object.keys(catalog), {
      model: process.env.BENCH_MODEL,
      instructions: process.env.BENCH_INSTRUCTIONS,
      build: process.env.BENCH_BUILD ?? null,
      driver: process.env.BENCH_DRIVER ?? null,
      inputMode: process.env.BENCH_INPUT_MODE ?? null,
      budgetMs: Number(process.env.BENCH_BUDGET_MS || 180000),
    })
  else if (command === 'begin')
    console.log(JSON.stringify(begin(dir, app, process.env.BENCH_URL || 'http://127.0.0.1:18080')))
  else if (command === 'finish') finish(dir, app, JSON.parse(fs.readFileSync(0, 'utf8')))
  else if (command === 'report') console.log(JSON.stringify(summarize(dir), null, 2))
  else if (command === 'compare') console.log(JSON.stringify(compareRounds(summarize(dir), summarize(app)), null, 2))
  else throw Error('Expected plan, begin, finish, report or compare')
}
