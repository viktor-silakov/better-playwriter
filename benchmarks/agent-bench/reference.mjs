// Run the scripted positive control and the near misses against a fresh local fixture server.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
const directory = fileURLToPath(new URL('.', import.meta.url))
const output = fileURLToPath(new URL('../../tmp/agent-bench/', import.meta.url))
await fs.mkdir(output, { recursive: true })
const round = await fs.mkdtemp(path.join(output, 'reference-'))
const env = { ...process.env, BENCH_PORT: '0', BENCH_ROUND: round, BENCH_LOG: path.join(round, 'events.jsonl') }
const server = spawn(process.execPath, ['server.mjs'], { cwd: directory, env, stdio: ['ignore', 'ignore', 'pipe'] })
const stopped = once(server, 'exit')
try {
  const messages = createInterface({ input: server.stderr })
  const portLine = await Promise.race([
    once(messages, 'line'),
    stopped.then(() => {
      throw Error('Fixture server exited before startup')
    }),
  ])
  const origin = portLine[0].match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  if (!origin) throw Error('Missing fixture origin')
  for (const args of [['solve.mjs'], ['browser-controls.mjs'], ['controls.mjs', round]]) {
    const child = spawn(process.execPath, args, {
      cwd: directory,
      env: { ...env, BENCH_URL: origin },
      stdio: 'inherit',
    })
    if ((await once(child, 'exit'))[0] !== 0) throw Error('Reference check failed: ' + args[0])
  }
} finally {
  server.kill()
  await stopped
  console.log(round)
}
