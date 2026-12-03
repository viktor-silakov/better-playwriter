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
    runs.push({
      time: Number.parseInt(name, 10),
      revision: r.revision,
      workload: r.workload,
      rounds: r.rounds,
      env: [r.node, r.chrome, r.platform, r.arch, r.cpu, r.driver, r.humanInput],
      complete: r.complete,
      samples: r.samples,
      commandRounds: r.commandRounds,
      round: r.round,
      last: r.lastOperation,
    })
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
