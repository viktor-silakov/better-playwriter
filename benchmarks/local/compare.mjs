import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}
const files = process.argv.slice(2)
assert.equal(files.length, 2, 'Expected baseline and candidate JSON files')
const [base, next] = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, 'utf8'))))
assert(base.complete && next.complete, 'Both runs must have completed')
for (const key of [
  'schema',
  'workload',
  'node',
  'chrome',
  'platform',
  'arch',
  'cpu',
  'driver',
  'humanInput',
  'rounds',
]) {
  assert.equal(base[key], next[key], 'Incompatible ' + key)
}
assert.deepEqual(Object.keys(base.samples).sort(), Object.keys(next.samples).sort())
const rows = Object.entries(base.samples).map(([name, before]) => {
  const after = next.samples[name]
  assert(before.length === base.rounds && after.length === next.rounds)
  return {
    scenario: name,
    baselineMs: percentile(before, 0.5),
    candidateMs: percentile(after, 0.5),
    medianChangePct: +(100 * (percentile(after, 0.5) / percentile(before, 0.5) - 1)).toFixed(1),
    n: before.length,
    [before.length < 20 ? 'baselineMaxMs' : 'baselineP95Ms']: percentile(before, 0.95),
    [after.length < 20 ? 'candidateMaxMs' : 'candidateP95Ms']: percentile(after, 0.95),
  }
})
console.table(rows)
