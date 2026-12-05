import { reviewRuns, nextSteps } from './iterations.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { constants } from 'node:fs'
import { fileURLToPath } from 'node:url'

const archive = fileURLToPath(new URL('./history/', import.meta.url))
const jsonFiles = async (dir) => (await fs.readdir(dir)).filter((name) => /^\d+\.json$/.test(name)).sort()

export async function writeReport(dir) {
  await fs.mkdir(archive, { recursive: true })
  // Retain raw samples independently of cleanup of the benchmark temp directory.
  let sources
  try {
    sources = await jsonFiles(dir)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    sources = []
  }
  for (const name of sources) {
    try {
      await fs.copyFile(path.join(dir, name), path.join(archive, name), constants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const runs = []
  for (const name of await jsonFiles(archive)) {
    const r = JSON.parse(await fs.readFile(path.join(archive, name), 'utf8'))
    if (r.schema !== 1 || !r.samples) continue
    const verdictFile = path.join(archive, name.replace('.json', '.decision.json'))
    let decision, policy = 2
    try {
      const saved = JSON.parse(await fs.readFile(verdictFile, 'utf8'))
      decision = saved.decision
      policy = saved.policy ?? 1
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    runs.push({
      decision, policy,
      time: Number.parseInt(name, 10),
      revision: r.revision,
      workload: r.workload,
      rounds: r.rounds,
      clean: r.cleanRevision,
      target: r.target,
      tokenizer: r.tokenizer,
      env: [r.node, r.chrome, r.platform, r.arch, r.cpu, r.driver, r.humanInput],
      complete: r.complete,
      samples: r.samples,
      commandRounds: r.commandRounds,
      restartTraces: r.restartTraces,
      relayMemory: r.relayMemory,
      creditFailure: r.creditFailure,
      round: r.round,
      last: r.lastOperation,
    })
  }
  reviewRuns(runs)
  for (const run of runs) {
    run.steps = nextSteps(run)
    // Preserve the decision and the exact Git revision even if acceptance rules later change.
    const destination = path.join(archive, run.time + '.decision.json')
    const record = { run: run.time, revision: run.revision, workload: run.workload, policy: run.policy, decision: run.decision }
    const temp = destination + '.' + process.pid + '.tmp'
    try {
      await fs.access(destination)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await fs.writeFile(temp, JSON.stringify(record, null, 2))
      try {
        await fs.link(temp, destination)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      } finally {
        await fs.unlink(temp)
      }
    }
  }
  const latest = runs.at(-1)
  if (latest) console.log('Версия ' + latest.decision.version + ' · ' + latest.decision.reason)
  if (latest && !latest.decision.accepted) {
    console.log('Следующие шаги')
    latest.steps.forEach((s, i) => console.log(i + 1 + '. ' + s))
  }
  const template = await fs.readFile(new URL('./report.html', import.meta.url), 'utf8')
  const target = path.join(archive, 'report.html')
  const tmp = target + '.' + process.pid + '.tmp'
  await fs.writeFile(
    tmp,
    template.replace('<!--RUN_HISTORY-->', () => JSON.stringify(runs).replaceAll('<', '\\u003c')),
  )
  await fs.rename(tmp, target)
  return target
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await writeReport(fileURLToPath(new URL('../../tmp/local-bench/', import.meta.url))))
}
