// Apply the downstream CDP lifetime fix while the pinned forks build. Only their build outputs persist.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const patch = path.join(root, 'patches', 'borrowed-cdp-lifetime.patch')
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })
const driver = process.argv[2]

if (driver === 'playwright') {
  const source = path.join(root, 'playwright')
  // esbuild labels bundled modules relative to its working directory. Keep dependency paths inside the checkout.
  const builds = path.join(root, 'tmp')
  mkdirSync(builds, { recursive: true })
  const temp = mkdtempSync(path.join(builds, 'driver-build-'))
  const core = 'packages/playwright-core'
  try {
    // Build from the working sources, including local edits, without patching the user's checkout.
    for (const name of ['packages', 'utils', 'tsconfig.json', 'package.json']) {
      cpSync(path.join(source, name), path.join(temp, name), {
        recursive: true,
        filter: (file) => path.basename(file) !== 'node_modules'
          && !/^packages[/\\][^/\\]+[/\\]lib$/.test(path.relative(source, file)),
      })
    }
    symlinkSync(path.join(source, core, 'node_modules'), path.join(temp, core, 'node_modules'), 'junction')
    run('git', ['init', '--quiet'], temp)
    run('git', ['apply', patch], temp)
    run(process.execPath, [path.join(core, 'build.mjs')], temp)
    // Match the stock build, which removes obsolete entries from the compiled package.
    rmSync(path.join(source, core, 'lib'), { recursive: true, force: true })
    for (const name of [core + '/lib', core + '/src/generated', 'packages/injected/lib']) {
      cpSync(path.join(temp, name), path.join(source, name), { recursive: true })
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
} else if (driver === 'patchright') {
  // The fork rebuilds its generated source tree and applies playwriter.patch from scratch.
  // Supply the extra patch to that same git apply without editing the fork's files.
  const cwd = path.join(root, 'patchright-playwriter')
  const temp = mkdtempSync(path.join(tmpdir(), 'driver-build-'))
  try {
    const combined = path.join(temp, 'driver.patch')
    writeFileSync(combined, Buffer.concat([readFileSync(path.join(cwd, 'playwriter.patch')), Buffer.from('\n'), readFileSync(patch)]))
    const upstream = readFileSync(path.join(cwd, 'utils', 'rebuild_local_package.sh'), 'utf8')
    const apply = 'git apply ../playwriter.patch'
    if (upstream.split(apply).length !== 2) throw new Error('Review the updated fork patch step before building')
    execFileSync('bash', ['-s', '--', combined.replaceAll('\\', '/')], {
      cwd,
      input: upstream.replace(apply, 'git apply "$1"'),
      stdio: ['pipe', 'inherit', 'inherit'],
    })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
} else {
  throw new Error('Expected playwright or patchright')
}
