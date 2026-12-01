#!/usr/bin/env node
// node score.mjs <events.jsonl> [app] [since-ms] [until-ms]: pass or fail of each task, from the page events.
import fs from 'node:fs'
import { apps, formerHoldout, holdout, score } from './tasks.mjs'

const [file, only, since = '0', until = String(Number.MAX_SAFE_INTEGER)] = process.argv.slice(2)
const events = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.t >= Number(since) && e.t <= Number(until)) : []
const result = {}
const present = new Set(events.map((e) => e.app))
for (const app of only ? [only] : [...Object.keys(apps), ...[...Object.keys(holdout), ...Object.keys(formerHoldout)].filter((name) => present.has(name))]) result[app] = score(app, events)
console.log(JSON.stringify(result))
