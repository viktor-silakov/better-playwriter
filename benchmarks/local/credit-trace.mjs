// This observer runs only in the synthetic fixture owned by the local benchmark.
export function observeCreditForm(origin) {
  if (location.origin !== origin || location.pathname !== '/supplies' || window !== top) return
  addEventListener('DOMContentLoaded', () => {
    const balance = document.querySelector('#balance')
    const activity = document.querySelector('#activity')
    if (!balance || !activity) return
    const record = () => {
      void window.recordBenchmarkCreditForm({
        balance: Number(balance.value),
        entries: activity.children.length,
        hasAmount: Boolean(document.querySelector('#panel input')),
        declined: document.querySelector('#result').textContent === 'Insufficient credit',
      }).catch(() => {})
    }
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true })
    record()
  }, { once: true })
}

// A mark precedes each step. The final mark confirms that the last assertion returned.
export function readCreditSteps(contents, steps) {
  const marks = []
  for (const line of contents.split('\n').slice(0, -1)) {
    const match = /^(\d+) (\d+)$/.exec(line)
    if (!match || Number(match[1]) !== marks.length || marks.length > steps.length) break
    marks.push(Number(match[2]))
  }
  return marks.slice(0, steps.length).map((startedAt, index) => ({
    step: steps[index][0],
    startedAt,
    completedAt: marks[index + 1] ?? null,
  }))
}

// Only slow calls and failures need a read-only status lookup. Bound each lookup in the caller.
export function watchCreditStatus(readStatus, delays = [10000, 30000]) {
  const samples = []
  const sample = async (phase) => {
    const requestedAt = Date.now()
    const state = (await readStatus().catch(() => null)) ?? null
    return { phase, requestedAt, observedAt: Date.now(), state }
  }
  const timers = delays.map(ms => setTimeout(() => samples.push(sample('pending')), ms))
  return async (failed) => {
    for (const timer of timers) clearTimeout(timer)
    if (failed) samples.push(sample('after-error'))
    return Promise.all(samples)
  }
}
