#!/usr/bin/env node
// node score.mjs <events.jsonl> [app] [since-ms] [until-ms]: pass or fail of each task, from the page events.
import fs from 'node:fs'
import { apps, formerHoldout, holdout, score } from './tasks.mjs'

if (['--round', '--summary'].includes(process.argv[2])) {
  const { summarize } = await import('./round.mjs')
  const result = summarize(process.argv[3])
  if (process.argv[2] === '--round') {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log('First-attempt tasks: %d/%d. Clean episodes: %d/%d.', result.firstAttemptPassed, result.assigned, result.cleanEpisodes, result.assignedEpisodes)
    console.log('False completion claims: %d. Late claims: %d. Observed side effects: %d. Timed-out episodes: %d.',
      result.falseDone, result.lateClaims, result.observedSideEffects, result.timedOutEpisodes)
    console.table(result.sets)
    console.log('Seconds spent per passed task:', result.episodeMsPerPassedTask === null ? 'unavailable' : (result.episodeMsPerPassedTask / 1000).toFixed(2))
    console.log('Script and tool-output tokens per passed task:', result.toolTokensPerPassedTask?.toFixed(1) ?? 'unavailable')
    for (const episode of result.episodes.filter(e => e.passed.length !== e.tasks.length)) {
      console.log(episode.app, episode.status, 'unpassed:', episode.tasks.filter(id => !episode.passed.includes(id)).join(', '))
    }
  }
  process.exit(0)
}
const [file, only, since = '0', until = String(Number.MAX_SAFE_INTEGER)] = process.argv.slice(2)
const events = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.t >= Number(since) && e.t <= Number(until)) : []
const result = {}
const present = new Set(events.map((e) => e.app))
for (const app of only ? [only] : [...Object.keys(apps), ...[...Object.keys(holdout), ...Object.keys(formerHoldout)].filter((name) => present.has(name))]) result[app] = score(app, events, { attempt: process.env.BENCH_ATTEMPT, answer: process.env.BENCH_ANSWER || '' })
console.log(JSON.stringify(result))
