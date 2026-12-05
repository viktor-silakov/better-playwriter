import assert from 'node:assert/strict'
import test from 'node:test'
import { readCreditSteps } from './credit-trace.mjs'

const steps = [['submit'], ['verify']]

test('a lost reply preserves the last recorded boundary and an unfinished step', () => {
  assert.deepEqual(readCreditSteps('0 100\n1 120\n2 1', steps), [
    { step: 'submit', startedAt: 100, completedAt: 120 },
    { step: 'verify', startedAt: 120, completedAt: null },
  ])
  assert.deepEqual(readCreditSteps('', steps), [])
})

test('the final mark confirms the last assertion even when its reply is unavailable', () => {
  assert.deepEqual(readCreditSteps('0 100\n1 120\n2 145\n', steps).at(-1), {
    step: 'verify', startedAt: 120, completedAt: 145,
  })
})
