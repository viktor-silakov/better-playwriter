// All timings are in milliseconds. Compare independent full runs against the last accepted revision.
const quantile = (xs, q) => [...xs].sort((a, b) => a - b)[Math.ceil(q * xs.length) - 1]
const median = (xs) => quantile(xs, 0.5)
function summary(run) {
  const rounds = run.commandRounds.filter((r) => r.index > 0)
  const totals = rounds.map((r) =>
    Object.values(r.groups).reduce(
      (t, g) => ({
        tokens: t.tokens + g.input + g.output,
        commands: t.commands + g.commands,
        failed: t.failed + g.failed,
      }),
      { tokens: 0, commands: 0, failed: 0 },
    ),
  )
  const time = rounds.map((r) => r.durationMs)
  return {
    time,
    tokens: median(totals.map((t) => t.tokens)),
    commands: median(totals.map((t) => t.commands)),
    failed: totals.reduce((n, t) => n + t.failed, 0),
    rate: median(totals.map((t, i) => ((t.commands - t.failed) * 1000) / time[i])),
  }
}
function targetValues(run, target, totals) {
  if (target === 'round') return totals.time
  if (target === 'tokens') return [totals.tokens]
  return run.samples[target]
}

function comparison(base, candidate, target, noise) {
  const a = summary(base),
    b = summary(candidate)
  const before = targetValues(base, target, a),
    after = targetValues(candidate, target, b)
  if (!before?.length || !after?.length || before.length !== after.length) return null
  const gain = median(before) - median(after)
  const safe =
    b.failed <= a.failed &&
    b.tokens <= a.tokens * 1.02 &&
    median(b.time) <= median(a.time) * 1.05 &&
    b.rate >= a.rate * 0.95 &&
    b.commands <= a.commands
  const minimum = median(before) * (target === 'tokens' ? 0.03 : 0.05)
  const separated = target === 'tokens' || quantile(after, 0.75) < quantile(before, 0.25)
  return {
    win: safe && separated && gain > noise && gain >= minimum,
    gain,
    percent: median(before) ? (gain * 100) / median(before) : 0,
  }
}

export function reviewRuns(runs) {
  const series = new Map()
  for (const run of runs) {
    if (run.policy !== undefined && run.policy !== 2) continue // Keep old verdicts visible under the policy that issued them.
    const target = run.target || 'round'
    const key = JSON.stringify([run.env, run.rounds, run.workload, run.tokenizer, target])
    if (!series.has(key)) series.set(key, { history: [], incumbent: null })
    const state = series.get(key)
    const previous = state.incumbent
    const decision = { version: previous?.decision.version ?? 0, accepted: false, base: previous?.time, target }
    const valid =
      run.complete &&
      run.clean &&
      run.workload &&
      run.rounds >= 5 &&
      run.commandRounds?.filter((r) => r.index > 0 && r.complete).length === run.rounds &&
      (['round', 'tokens'].includes(target) || run.samples[target]?.length === run.rounds)
    if (!valid) {
      decision.reason = 'Неполный или справочный прогон'
      state.history.length = 0
    } else if (!previous) {
      decision.reason = 'Исходная версия'
      decision.accepted = true
    } else {
      // Non-overlapping pairs, with a same-revision calibration immediately before them: A A B A B.
      const [a0, a1, b1, a2] = state.history.slice(-4)
      const paired =
        a0 &&
        a1 &&
        b1 &&
        a2 &&
        run.revision !== previous.revision &&
        [a0, a1, a2].every((r) => r.revision === previous.revision) &&
        b1.revision === run.revision
      decision.reason = 'Ожидается серия A A B A B по выбранной метрике'
      if (paired) {
        const noise = Math.abs(comparison(a0, a1, target, 0).gain)
        const first = comparison(a1, b1, target, noise)
        const second = comparison(a2, run, target, noise)
        decision.accepted = first.win && second.win
        decision.reason = decision.accepted
          ? 'Выигрыш подтверждён в двух парах'
          : 'Две пары не подтвердили выигрыш сверх разброса A/A'
        decision.gain = Math.min(first.percent, second.percent)
        decision.evidence = [a0.time, a1.time, b1.time, a2.time, run.time]
      }
    }
    if (decision.accepted) decision.version++
    run.decision ??= decision
    if (valid) {
      state.history.push(run)
      if (state.history.length > 4) state.history.shift()
    }
    if (run.decision.accepted) state.incumbent = run
  }
}

export function nextSteps(run) {
  if (!run.complete) return ['Воспроизвести прерванную операцию и исправить причину, затем повторить полный прогон.']
  const rows = Object.entries(run.samples)
  const largest = (prefix) =>
    rows.filter(([k, v]) => k.startsWith(prefix) && v.length).sort((a, b) => median(b[1]) - median(a[1]))[0]?.[0]
  const steps = []
  if (run.samples['log.serialize.flush.rotate'])
    steps.push('Профилировать сериализацию и ротацию журнала CDP. Проверить маскирование и сохранность записей.')
  const snapshot = largest('snapshot.')
  if (snapshot) steps.push('Уменьшить время ' + snapshot + ' и сверить дерево доступности на независимых страницах.')
  const feedback = largest('clickFeedback.')
  if (feedback) steps.push('Разобрать задержку ' + feedback + ' и сохранить диагностику отложенных изменений страницы.')
  const costs = new Map()
  for (const round of run.commandRounds || [])
    if (round.index > 0)
      for (const [k, v] of Object.entries(round.groups)) {
        if (k !== 'round.other') costs.set(k, (costs.get(k) || 0) + v.output)
      }
  const costly = [...costs].sort((a, b) => b[1] - a[1])[0]
  if (costly)
    steps.push('Сократить повторяющийся текст ответа ' + costly[0] + ' и проверить сохранность полезной информации.')
  return steps
}
