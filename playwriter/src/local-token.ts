import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dataPath, getRelayPort, readEnv } from './runtime-config.js'
import { parseRelayHost } from './utils.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MIN_TOKEN_LENGTH = 32
const TOKEN_FILE_MODE = 0o600
const TOKEN_DIR_MODE = 0o700

function chmodBestEffort(filePath: string, mode: number): void {
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(filePath, mode)
  } catch {
    // Best-effort on filesystems that reject chmod.
  }
}

export function isLoopbackTargetHost(
  host: string | undefined,
  port: number = getRelayPort(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const effectiveHost = (host || readEnv('HOST', env))?.trim()
  if (!effectiveHost) return true
  try {
    const baseUrl =
      effectiveHost.startsWith('http://') || effectiveHost.startsWith('https://')
        ? effectiveHost
        : parseRelayHost(effectiveHost, port).httpBaseUrl
    const url = new URL(baseUrl)
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) && (url.port === '' || Number(url.port) === port)
  } catch {
    return false
  }
}

export function isLocalAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (readEnv('LOCAL_AUTH', env) === '0') return false
  if (
    ('BETTER_PLAYWRITER_TOKEN' in env && env.BETTER_PLAYWRITER_TOKEN === '') ||
    ('PLAYWRITER_TOKEN' in env && env.PLAYWRITER_TOKEN === '')
  ) {
    return false
  }
  // Keep Vitest suites isolated from ~/.better-playwriter unless testing local auth explicitly.
  if (env.VITEST && readEnv('LOCAL_AUTH', env) !== '1') return false
  return true
}

export function localRelayTokenPath(port: number = getRelayPort(), env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = readEnv('DATA_DIR', env)
  if (dataDir) {
    return path.resolve(dataDir, `relay-token-${port}`)
  }
  return dataPath(`relay-token-${port}`)
}

export function readLocalRelayToken(port: number = getRelayPort(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isLocalAuthEnabled(env)) return undefined
  try {
    const raw = fs.readFileSync(localRelayTokenPath(port, env), 'utf8').trim()
    return raw || undefined
  } catch {
    return undefined
  }
}

export function getOrCreateLocalRelayToken(
  port: number = getRelayPort(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!isLocalAuthEnabled(env)) return undefined

  const tokenPath = localRelayTokenPath(port, env)
  const existing = readLocalRelayToken(port, env)
  if (existing && existing.length >= MIN_TOKEN_LENGTH) {
    chmodBestEffort(tokenPath, TOKEN_FILE_MODE)
    return existing
  }

  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: TOKEN_DIR_MODE })
  const token = crypto.randomBytes(32).toString('base64url')

  try {
    // Exclusive create ensures racing daemons agree on the first winner's token.
    fs.writeFileSync(tokenPath, `${token}\n`, { mode: TOKEN_FILE_MODE, flag: 'wx' })
    chmodBestEffort(tokenPath, TOKEN_FILE_MODE)
    return token
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code !== 'EEXIST') throw error
  }

  try {
    const raced = fs.readFileSync(tokenPath, 'utf8').trim()
    if (raced.length >= MIN_TOKEN_LENGTH) {
      chmodBestEffort(tokenPath, TOKEN_FILE_MODE)
      return raced
    }
  } catch {
    // Fall through to atomic replacement if the existing file disappeared or is unreadable.
  }

  const tmpPath = `${tokenPath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, `${token}\n`, { mode: TOKEN_FILE_MODE })
  chmodBestEffort(tmpPath, TOKEN_FILE_MODE)
  fs.renameSync(tmpPath, tokenPath)
  return readLocalRelayToken(port, env) || token
}

export function resolveDaemonRelayToken({
  port = getRelayPort(),
  host = '127.0.0.1',
  explicitToken,
  env = process.env,
}: {
  port?: number
  host?: string
  explicitToken?: string
  env?: NodeJS.ProcessEnv
} = {}): string | undefined {
  if (explicitToken) return explicitToken
  const envToken = readEnv('TOKEN', env)
  if (envToken) return envToken
  if (isLoopbackTargetHost(host, port, env)) return getOrCreateLocalRelayToken(port, env)
  return undefined
}

export function resolveClientRelayToken({
  token,
  host,
  port = getRelayPort(),
  env = process.env,
}: {
  token?: string
  host?: string
  port?: number
  env?: NodeJS.ProcessEnv
} = {}): string | undefined {
  if (token) return token
  const envToken = readEnv('TOKEN', env)
  if (envToken) return envToken
  // Never send a local token file to a remote host.
  if (isLoopbackTargetHost(host, port, env)) return readLocalRelayToken(port, env)
  return undefined
}
