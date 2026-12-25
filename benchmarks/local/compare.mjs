import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const COMPATIBILITY_KEYS = [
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
]

const BYTES_PER_MB = 1024 * 1024
const HISTORY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'history')

function roundTo(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function pctDelta(before, after) {
  if (before === null || after === null || before === undefined || after === undefined) return null
  if (before === 0) return after === 0 ? 0 : null
  return roundTo(100 * (after / before - 1), 1)
}

function diffDelta(before, after) {
  if (before === null || after === null || before === undefined || after === undefined) return null
  return roundTo(after - before, 1)
}

export function percentile(values, fraction) {
  assert(Array.isArray(values) && values.length > 0, 'Expected non-empty numeric array')
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return sorted[index]
}

export function summarizeReport(report) {
  const measuredRounds = (report?.commandRounds ?? []).filter((round) => round.index > 0)
  const roundDurations = measuredRounds.map((round) => round.durationMs).filter((value) => Number.isFinite(value))
  const throughputs = []
  const totalTokens = []
  const inputTokens = []
  const outputTokens = []

  for (const round of measuredRounds) {
    let commands = 0
    let failed = 0
    let input = 0
    let output = 0
    for (const group of Object.values(round.groups ?? {})) {
      commands += group.commands ?? 0
      failed += group.failed ?? 0
      input += group.input ?? 0
      output += group.output ?? 0
    }
    if (Number.isFinite(round.durationMs) && round.durationMs > 0) {
      throughputs.push((commands - failed) / (round.durationMs / 1000))
    }
    inputTokens.push(input)
    outputTokens.push(output)
    totalTokens.push(input + output)
  }

  const peakValues = (report?.relayMemory ?? [])
    .map((sample) => sample.peakRssBytes)
    .filter((value) => Number.isFinite(value) && value > 0)
  const afterCloseValues = (report?.relayMemory ?? [])
    .map((sample) => sample.afterCloseRssBytes)
    .filter((value) => Number.isFinite(value) && value > 0)

  const topBottlenecks = Object.entries(report?.samples ?? {})
    .filter(([, values]) => Array.isArray(values) && values.length > 0)
    .map(([scenario, values]) => ({
      scenario,
      medianMs: roundTo(percentile(values, 0.5), 2),
      tailMs: roundTo(percentile(values, 0.95), 2),
    }))
    .sort((a, b) => b.medianMs - a.medianMs || a.scenario.localeCompare(b.scenario))
    .slice(0, 5)

  const hostLoad = report?.hostLoad
    ? {
        maxLoad1: report.hostLoad.maxLoad1 ?? null,
        cpuCount: report.hostLoad.cpuCount ?? null,
        noisy: Boolean(report.hostLoad.noisy),
      }
    : null

  return {
    roundMedianMs: roundDurations.length ? roundTo(percentile(roundDurations, 0.5), 2) : null,
    roundP95Ms: roundDurations.length ? roundTo(percentile(roundDurations, 0.95), 2) : null,
    throughputCmdPerSec: throughputs.length ? roundTo(percentile(throughputs, 0.5), 2) : null,
    tokensPerRound: totalTokens.length ? Math.round(percentile(totalTokens, 0.5)) : null,
    inputTokens: inputTokens.length ? Math.round(percentile(inputTokens, 0.5)) : null,
    outputTokens: outputTokens.length ? Math.round(percentile(outputTokens, 0.5)) : null,
    peakRssMb: peakValues.length ? roundTo(Math.max(...peakValues) / BYTES_PER_MB, 1) : null,
    afterCloseRssMb: afterCloseValues.length ? roundTo(percentile(afterCloseValues, 0.5) / BYTES_PER_MB, 1) : null,
    topBottlenecks,
    hostLoad,
  }
}

export function compareReports(base, candidate, options = {}) {
  const { allowIncompatible = false, regressionPct = 10, minRegressionMs = 5 } = options
  assert(base?.complete && candidate?.complete, 'Both runs must have completed')

  if (!allowIncompatible) {
    for (const key of COMPATIBILITY_KEYS) {
      assert.equal(base[key], candidate[key], 'Incompatible ' + key)
    }
    assert.deepEqual(
      Object.keys(base.samples ?? {}).sort(),
      Object.keys(candidate.samples ?? {}).sort(),
      'Incompatible scenarios',
    )
  }

  const baseSamples = base.samples ?? {}
  const candidateSamples = candidate.samples ?? {}
  const scenarioNames = allowIncompatible
    ? Object.keys(baseSamples).filter((name) => name in candidateSamples)
    : Object.keys(baseSamples)

  const rows = scenarioNames
    .map((scenario) => {
      const before = baseSamples[scenario]
      const after = candidateSamples[scenario]
      if (!allowIncompatible) {
        assert(before.length === base.rounds && after.length === candidate.rounds, 'Unexpected sample count for ' + scenario)
      }
      const baselineMs = roundTo(percentile(before, 0.5), 2)
      const candidateMs = roundTo(percentile(after, 0.5), 2)
      const medianChangePct = pctDelta(baselineMs, candidateMs) ?? 0
      const baselineTailMs = roundTo(percentile(before, 0.95), 2)
      const candidateTailMs = roundTo(percentile(after, 0.95), 2)
      const status = medianChangePct <= -5 ? 'FASTER' : medianChangePct >= 5 ? 'SLOWER' : '~'
      return {
        '#': 0,
        scenario,
        baselineMs,
        candidateMs,
        medianChangePct,
        baselineTailMs,
        candidateTailMs,
        status,
      }
    })
    .sort((a, b) => b.baselineMs - a.baselineMs || a.scenario.localeCompare(b.scenario))
    .map((row, index) => ({ ...row, '#': index + 1 }))

  const baseSummary = summarizeReport(base)
  const candidateSummary = summarizeReport(candidate)

  const macro = {
    roundMedianPct: pctDelta(baseSummary.roundMedianMs, candidateSummary.roundMedianMs),
    throughputPct: pctDelta(baseSummary.throughputCmdPerSec, candidateSummary.throughputCmdPerSec),
    tokensPct: pctDelta(baseSummary.tokensPerRound, candidateSummary.tokensPerRound),
    peakRssDeltaMb: diffDelta(baseSummary.peakRssMb, candidateSummary.peakRssMb),
    afterCloseRssDeltaMb: diffDelta(baseSummary.afterCloseRssMb, candidateSummary.afterCloseRssMb),
  }

  const regressions = []
  if (macro.roundMedianPct !== null && macro.roundMedianPct >= regressionPct) {
    regressions.push({
      type: 'round',
      scenario: 'round.median',
      baselineMs: baseSummary.roundMedianMs,
      candidateMs: candidateSummary.roundMedianMs,
      changePct: macro.roundMedianPct,
      deltaMs: roundTo(candidateSummary.roundMedianMs - baseSummary.roundMedianMs, 2),
    })
  }
  for (const row of rows) {
    const deltaMs = roundTo(row.candidateMs - row.baselineMs, 2)
    if (row.medianChangePct >= regressionPct && deltaMs >= minRegressionMs) {
      regressions.push({
        type: 'scenario',
        scenario: row.scenario,
        baselineMs: row.baselineMs,
        candidateMs: row.candidateMs,
        changePct: row.medianChangePct,
        deltaMs,
      })
    }
  }

  const warnings = []
  if (baseSummary.hostLoad?.noisy) {
    warnings.push(
      `Baseline run had noisy host load (maxLoad1=${baseSummary.hostLoad.maxLoad1}, cpus=${baseSummary.hostLoad.cpuCount}).`,
    )
  }
  if (candidateSummary.hostLoad?.noisy) {
    warnings.push(
      `Candidate run had noisy host load (maxLoad1=${candidateSummary.hostLoad.maxLoad1}, cpus=${candidateSummary.hostLoad.cpuCount}).`,
    )
  }
  if (base.cleanRevision === false) {
    warnings.push('Baseline run came from a dirty git working tree.')
  }
  if (candidate.cleanRevision === false) {
    warnings.push('Candidate run came from a dirty git working tree.')
  }

  return { rows, baseSummary, candidateSummary, macro, regressions, warnings }
}

function parseArgs(argv) {
  let latest = false
  let baselinePath = path.join(HISTORY_DIR, 'baseline.json')
  let failOnRegression = false
  let regressionPct = 10
  let allowIncompatible = false
  const positional = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--latest') {
      latest = true
    } else if (arg === '--baseline') {
      baselinePath = argv[++i]
      assert(baselinePath, 'Missing path after --baseline')
    } else if (arg === '--fail-on-regression') {
      failOnRegression = true
      const next = argv[i + 1]
      if (next && /^\d+(\.\d+)?$/.test(next)) {
        regressionPct = Number(next)
        i++
      }
    } else if (arg === '--allow-incompatible') {
      allowIncompatible = true
    } else if (arg.startsWith('--')) {
      throw new Error('Unknown option: ' + arg)
    } else {
      positional.push(arg)
    }
  }

  return { latest, baselinePath, failOnRegression, regressionPct, allowIncompatible, positional }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

async function findLatestCandidate(baseReport, baseFilePath) {
  let entries
  try {
    entries = await readdir(HISTORY_DIR)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('No benchmark history directory found: ' + HISTORY_DIR)
    }
    throw error
  }
  const candidates = entries.filter((name) => /^\d+\.json$/.test(name)).sort().reverse()
  const resolvedBase = path.resolve(baseFilePath)
  for (const name of candidates) {
    const filePath = path.join(HISTORY_DIR, name)
    if (path.resolve(filePath) === resolvedBase) continue
    let report
    try {
      report = await readJson(filePath)
    } catch {
      continue
    }
    if (report?.complete && report.workload === baseReport.workload) {
      return { filePath, report }
    }
  }
  throw new Error(
    `No complete matching candidate found in ${HISTORY_DIR} for workload ${baseReport.workload ?? 'unknown'}`,
  )
}

function formatMetric(value, suffix = '') {
  return value === null || value === undefined ? '-' : `${value}${suffix}`
}

function formatSigned(value, suffix = '') {
  if (value === null || value === undefined) return '-'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value}${suffix}`
}

function printComparison({ baseFile, candidateFile, base, candidate, result, regressionPct }) {
  const shortRev = (rev) => (typeof rev === 'string' ? rev.slice(0, 8) : 'unknown')
  console.log(`Baseline : ${baseFile} (${shortRev(base.revision)})`)
  console.log(`Candidate: ${candidateFile} (${shortRev(candidate.revision)})`)
  console.log(
    `Env      : Chrome ${candidate.chrome ?? '?'} | Node ${candidate.node ?? '?'} | ${candidate.driver ?? 'playwright'} | humanInput=${Boolean(candidate.humanInput)} | rounds=${candidate.rounds ?? '?'}`,
  )
  if (result.warnings.length > 0) {
    console.log('\nWarnings:')
    for (const warning of result.warnings) {
      console.log(`  - ${warning}`)
    }
  }

  console.log('\nMacro KPIs:')
  const macroRows = [
    {
      '#': 1,
      metric: 'Round median (ms)',
      baseline: formatMetric(result.baseSummary.roundMedianMs),
      candidate: formatMetric(result.candidateSummary.roundMedianMs),
      delta: formatSigned(result.macro.roundMedianPct, '%'),
    },
    {
      '#': 2,
      metric: 'Throughput (cmd/s)',
      baseline: formatMetric(result.baseSummary.throughputCmdPerSec),
      candidate: formatMetric(result.candidateSummary.throughputCmdPerSec),
      delta: formatSigned(result.macro.throughputPct, '%'),
    },
    {
      '#': 3,
      metric: 'Tokens / round',
      baseline: formatMetric(result.baseSummary.tokensPerRound),
      candidate: formatMetric(result.candidateSummary.tokensPerRound),
      delta: formatSigned(result.macro.tokensPct, '%'),
    },
    {
      '#': 4,
      metric: 'Relay peak RSS (MB)',
      baseline: formatMetric(result.baseSummary.peakRssMb),
      candidate: formatMetric(result.candidateSummary.peakRssMb),
      delta: formatSigned(result.macro.peakRssDeltaMb, ' MB'),
    },
    {
      '#': 5,
      metric: 'Post-close RSS (MB)',
      baseline: formatMetric(result.baseSummary.afterCloseRssMb),
      candidate: formatMetric(result.candidateSummary.afterCloseRssMb),
      delta: formatSigned(result.macro.afterCloseRssDeltaMb, ' MB'),
    },
  ]
  console.table(macroRows)

  console.log('\nTop-5 candidate bottlenecks:')
  console.table(
    result.candidateSummary.topBottlenecks.map((item, index) => ({
      '#': index + 1,
      scenario: item.scenario,
      medianMs: item.medianMs,
      tailMs: item.tailMs,
    })),
  )

  console.log('\nPer-scenario comparison (sorted by baselineMs desc):')
  console.table(result.rows)

  if (result.regressions.length > 0) {
    console.log(`\nREGRESSION DETECTED (threshold >= +${regressionPct}%, scenarios >= +5 ms):`)
    for (const reg of result.regressions) {
      console.log(
        `  - ${reg.scenario}: ${reg.baselineMs} ms -> ${reg.candidateMs} ms (${formatSigned(reg.changePct, '%')}, ${formatSigned(reg.deltaMs, ' ms')})`,
      )
    }
  } else {
    console.log(`\nPASS (no regressions >= +${regressionPct}% with >= +5 ms delta)`)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  let baseFile
  let candidateFile
  let base
  let candidate

  if (args.latest) {
    baseFile = args.baselinePath
    base = await readJson(baseFile)
    const found = await findLatestCandidate(base, baseFile)
    candidateFile = found.filePath
    candidate = found.report
  } else {
    assert.equal(args.positional.length, 2, 'Expected <base.json> <candidate.json> or --latest')
    ;[baseFile, candidateFile] = args.positional
    ;[base, candidate] = await Promise.all([readJson(baseFile), readJson(candidateFile)])
  }

  const result = compareReports(base, candidate, {
    allowIncompatible: args.allowIncompatible,
    regressionPct: args.regressionPct,
  })
  printComparison({
    baseFile,
    candidateFile,
    base,
    candidate,
    result,
    regressionPct: args.regressionPct,
  })

  if (args.failOnRegression && result.regressions.length > 0) {
    process.exitCode = 1
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (isMain) {
  main().catch((error) => {
    console.error(error.message || error)
    process.exitCode = 1
  })
}
