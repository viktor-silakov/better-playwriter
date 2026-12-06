import assert from 'node:assert/strict'
import test from 'node:test'
import { readCreditSteps, watchCreditStatus } from './credit-trace.mjs'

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

test('a fast successful request needs no status lookup', async () => {
  let calls = 0
  const finish = watchCreditStatus(async () => {
    calls++
    return 'completed'
  })
  assert.deepEqual(await finish(false), [])
  assert.equal(calls, 0)
})

test('a pending sample survives loss of the relay at the error boundary', async () => {
  let sampled
  const started = new Promise(resolve => { sampled = resolve })
  let calls = 0
  const finish = watchCreditStatus(async () => {
    if (++calls === 1) {
      sampled()
      return 'queued'
    }
    throw Error('unavailable')
  }, [0])
  await started
  const samples = await finish(true)
  assert.deepEqual(samples.map(s => [s.phase, s.state]), [['pending', 'queued'], ['after-error', null]])
})
