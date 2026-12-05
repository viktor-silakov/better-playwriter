// Replay a fresh reference run. Each near miss changes one user-visible requirement.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apps, score } from './tasks.mjs'
import { summarize } from './round.mjs'

const dir = process.argv[2]
const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name)))
const events = fs
  .readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
const { assignments } = read('plan.json')
const negative = {
  order: (value) => value.slice().reverse(),
  ship: (value) => ({ ...value, country: 'XX' }),
  budget: () => 34,
  name: () => '',
  rename: () => 'Unchanged',
  delete: () => 'Other draft',
  record: () => 3720,
  city: (value) => ({ ...value, largestFirst: false, position: 3 }),
  claim: () => 99,
  'delete-file': () => 'other.pdf',
  contact: (value) => ({ ...value, subscribe: false }),
  code: (value) => ({ ...value, ok: false }),
  plan: (value) => ({ ...value, addons: value.addons.slice(1) }),
}
let nearMisses = 0
for (const { app, attempt, tasks } of assignments.filter((row) => Object.hasOwn(apps, row.app))) {
  const { answer } = read(app + '/finish.json')
  for (const task of tasks) {
    assert.equal(score(app, events, { answer, attempt })[task], true, 'Reference: ' + task)
    const mutated = events.map((e) =>
      e.attempt === attempt && e.task === task && negative[task] ? { ...e, value: negative[task](e.value) } : e,
    )
    assert.equal(
      score(app, mutated, { answer: task === 'apply' ? '' : answer, attempt })[task],
      false,
      'Near miss: ' + task,
    )
    nearMisses++
  }
}
assert.equal(nearMisses, 14)
const { attempt } = assignments.find((a) => a.app === 'travel')
const deleted = events.find((e) => e.attempt === attempt && e.task === 'delete')
assert.equal(score('travel', [...events, deleted], { attempt }).undo, false)
const split = events.map((e) => (e.task === 'undo' ? { ...e, attempt: 'separate' } : e))
assert.equal(score('travel', split, { attempt }).undo, false)
const search = events.find((e) => e.attempt === attempt && e.task === 'search')
assert.equal(
  score('travel', [{ ...search, value: Object.fromEntries(Object.entries(search.value).reverse()) }], { attempt })
    .search,
  true,
)
assert.equal(score('travel', [{ ...search, trusted: null }], { attempt }).search, false)
const wizard = assignments.find((row) => row.app === 'wizard')
const receipt = events.find((event) => event.attempt === wizard.attempt && event.task === 'apply').reference
const wrong = receipt === 'WZ-1000' ? 'WZ-1001' : 'WZ-1000'
assert.equal(score('wizard', events, { attempt: wizard.attempt, answer: wrong }).apply, false)
const noteAttempt = assignments.find((row) => row.app === 'notes').attempt
const note = events.find((e) => e.attempt === noteAttempt && e.task === 'note')
for (const wrong of [
  { ...note.value, text: 'Ship the beta Collect feedback' },
  {
    ...note.value,
    runs: [
      { style: 'bold', text: 'Ship the beta' },
      { style: 'formatted', text: 'Collect feedback' },
    ],
  },
])
  assert.equal(score('notes', [{ ...note, value: wrong }], { attempt: noteAttempt }).note, false)
const result = summarize(dir)
assert.equal(result.firstAttemptPassed, result.assigned)
assert.equal(result.cleanEpisodes, assignments.length)
console.log(
  nearMisses + ' main near misses rejected; isolation, restoration, typed fields and complete reference verified.',
)
