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
export function reviewRuns(runs) {
  const accepted = new Map()
  for (const run of runs) {
    const key = JSON.stringify([run.env, run.rounds, run.workload, run.tokenizer])
    if (run.decision) {
      if (run.decision.accepted) accepted.set(key, run)
      continue
    }
    const best = accepted.get(key)
    const decision = (run.decision = { base: best?.time, version: best?.decision.version ?? 0, accepted: false })
    if (!run.complete) {
      decision.reason = 'Прогон прерван'
      continue
    }
    if (
      !run.clean ||
      !run.workload ||
      run.rounds < 5 ||
      run.commandRounds?.filter((r) => r.index > 0 && r.complete).length !== run.rounds
    ) {
      decision.reason = 'Справочный прогон: для версии нужны чистая ревизия и минимум пять полных повторов'
      continue
    }
    if (!best) {
      decision.reason = 'Исходная версия'
    } else {
      const a = summary(run),
        b = summary(best)
      const target = run.target || 'round'
      const now = target === 'round' ? a.time : run.samples[target]
      const prev = target === 'round' ? b.time : best.samples[target]
      if (!now || !prev || now.length !== run.rounds || prev.length !== best.rounds) {
        decision.reason = 'Нет сопоставимых измерений выбранной операции'
        continue
      }
      const gain = (1 - median(now) / median(prev)) * 100
      decision.target = target
      decision.gain = gain
      if (run.revision === best.revision) {
        decision.reason = 'Повтор той же ревизии'
        continue
      }
      if (
        a.failed > b.failed ||
        a.tokens > b.tokens * 1.02 ||
        median(a.time) > median(b.time) * 1.05 ||
        a.rate < b.rate * 0.95 ||
        a.commands > b.commands
      ) {
        decision.reason = 'Ухудшился один из защитных показателей'
        continue
      }
      const faster = gain >= 5 && quantile(now, 0.75) < quantile(prev, 0.25)
      if (!faster && !(a.tokens <= b.tokens * 0.97 && a.tokens < b.tokens) && !(a.failed < b.failed)) {
        decision.reason = 'Устойчивого выигрыша пока нет'
        continue
      }
      decision.reason = faster
        ? 'Подтверждено ускорение'
        : a.failed < b.failed
          ? 'Стало меньше ошибок'
          : 'Снизился расход токенов'
    }
    decision.accepted = true
    decision.version++
    accepted.set(key, run)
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
