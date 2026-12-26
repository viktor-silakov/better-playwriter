import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const playwriterDir = path.join(__dirname, '..')
const repoRoot = path.join(playwriterDir, '..')
const extensionDir = path.join(repoRoot, 'extension')
const extensionOutDirName = 'dist-packaged'
const extensionOutDir = path.join(extensionDir, extensionOutDirName)
const bundledExtensionDir = path.join(playwriterDir, 'dist', 'extension')

export function buildExtensionChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase()
    if (
      upper === 'TESTING' ||
      upper === 'PRODUCTION' ||
      upper.startsWith('PLAYWRITER_') ||
      upper.startsWith('BETTER_PLAYWRITER_')
    ) {
      continue
    }
    env[key] = value
  }
  env.PLAYWRITER_EXTENSION_DIST = extensionOutDirName
  env.BETTER_PLAYWRITER_EXTENSION_DIST = extensionOutDirName
  env.PLAYWRITER_OPEN_WELCOME_PAGE = '0'
  env.BETTER_PLAYWRITER_OPEN_WELCOME_PAGE = '0'
  return env
}

export function resolvePnpmBuildCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): { command: string; args: string[]; shell: boolean } {
  const npmExecPath = env.npm_execpath
  if (npmExecPath) {
    const isBun = path.basename(execPath).toLowerCase().replace(/\.exe$/, '') === 'bun'
    return {
      command: isBun ? 'node' : execPath,
      args: [npmExecPath, 'build'],
      shell: false,
    }
  }
  return {
    command: 'pnpm',
    args: ['build'],
    shell: platform === 'win32',
  }
}

function runCommand({
  command,
  args,
  cwd,
  env,
  shell,
}: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  shell?: boolean
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      stdio: 'inherit',
    })

    child.on('error', (error) => {
      reject(error)
    })

    child.on('exit', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(`Command failed with exit code ${code}: ${command} ${args.join(' ')}`))
    })
  })
}

async function main(): Promise<void> {
  const { command, args, shell } = resolvePnpmBuildCommand()

  await runCommand({
    command,
    args,
    cwd: extensionDir,
    env: buildExtensionChildEnv(),
    shell,
  })

  fs.rmSync(bundledExtensionDir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(bundledExtensionDir), { recursive: true })
  fs.cpSync(extensionOutDir, bundledExtensionDir, { recursive: true })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
