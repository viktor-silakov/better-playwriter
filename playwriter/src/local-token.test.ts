import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { startPlayWriterCDPRelayServer } from './cdp-relay.js'
import {
  getOrCreateLocalRelayToken,
  localRelayTokenPath,
  readLocalRelayToken,
  resolveClientRelayToken,
  resolveDaemonRelayToken,
} from './local-token.js'
import { getExtensionsStatus } from './relay-client.js'
import { buildAuthHeaders } from './relay-sessions.js'

const createdTempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-local-token-'))
  createdTempDirs.push(dir)
  return dir
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((closeErr) => {
        if (closeErr) reject(closeErr)
        else resolve(port)
      })
    })
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('local relay token authentication', () => {
  test('creates 0600 per-port token, reuses atomically, and scopes client lookup to loopback', () => {
    const tempDir = makeTempDir()
    const env: NodeJS.ProcessEnv = {
      BETTER_PLAYWRITER_DATA_DIR: tempDir,
      BETTER_PLAYWRITER_LOCAL_AUTH: '1',
    }
    const port = 19999

    const token = getOrCreateLocalRelayToken(port, env)
    expect(token).toBeTruthy()
    expect(token!.length).toBeGreaterThanOrEqual(32)

    const tokenFile = localRelayTokenPath(port, env)
    expect(tokenFile).toBe(path.join(tempDir, `relay-token-${port}`))
    expect(fs.readFileSync(tokenFile, 'utf8').trim()).toBe(token)

    if (process.platform !== 'win32') {
      const mode = fs.statSync(tokenFile).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Subsequent calls and racing daemon resolution return the exact same token.
    expect(getOrCreateLocalRelayToken(port, env)).toBe(token)
    expect(resolveDaemonRelayToken({ port, host: '127.0.0.1', env })).toBe(token)

    // Loopback hosts receive the local file token; remote hosts or mismatched ports never do.
    expect(resolveClientRelayToken({ port, env })).toBe(token)
    expect(resolveClientRelayToken({ port, host: '127.0.0.1', env })).toBe(token)
    expect(resolveClientRelayToken({ port, host: `http://localhost:${port}`, env })).toBe(token)
    expect(resolveClientRelayToken({ port, host: 'example.com', env })).toBeUndefined()
    expect(resolveClientRelayToken({ port, host: 'https://relay.example.com', env })).toBeUndefined()
    expect(resolveClientRelayToken({ port, host: 'http://127.0.0.1:29999', env })).toBeUndefined()
  })

  test('disables local token creation and reading when explicitly opted out', () => {
    const tempDir = makeTempDir()
    const enabledEnv: NodeJS.ProcessEnv = {
      BETTER_PLAYWRITER_DATA_DIR: tempDir,
      BETTER_PLAYWRITER_LOCAL_AUTH: '1',
    }
    const port = 19998
    const created = getOrCreateLocalRelayToken(port, enabledEnv)
    expect(created).toBeTruthy()

    const emptyTokenEnv: NodeJS.ProcessEnv = {
      BETTER_PLAYWRITER_DATA_DIR: tempDir,
      BETTER_PLAYWRITER_LOCAL_AUTH: '1',
      BETTER_PLAYWRITER_TOKEN: '',
    }
    expect(getOrCreateLocalRelayToken(port, emptyTokenEnv)).toBeUndefined()
    expect(readLocalRelayToken(port, emptyTokenEnv)).toBeUndefined()
    expect(resolveClientRelayToken({ port, env: emptyTokenEnv })).toBeUndefined()

    const disabledAuthEnv: NodeJS.ProcessEnv = {
      BETTER_PLAYWRITER_DATA_DIR: tempDir,
      BETTER_PLAYWRITER_LOCAL_AUTH: '0',
    }
    expect(getOrCreateLocalRelayToken(port, disabledAuthEnv)).toBeUndefined()
    expect(readLocalRelayToken(port, disabledAuthEnv)).toBeUndefined()
    expect(resolveClientRelayToken({ port, env: disabledAuthEnv })).toBeUndefined()
  })

  test('relay server enforces local token on /cli/* and /extensions/status while keeping /extension/slot public', async () => {
    const tempDir = makeTempDir()
    const port = await getFreePort()
    vi.stubEnv('BETTER_PLAYWRITER_DATA_DIR', tempDir)
    vi.stubEnv('BETTER_PLAYWRITER_LOCAL_AUTH', '1')

    const token = resolveDaemonRelayToken({ port, host: '127.0.0.1' })
    expect(token).toBeTruthy()

    const server = await startPlayWriterCDPRelayServer({ port, token })
    try {
      const unauthSessions = await fetch(`http://127.0.0.1:${port}/cli/sessions`)
      expect(unauthSessions.status).toBe(401)

      const unauthExtensions = await fetch(`http://127.0.0.1:${port}/extensions/status`)
      expect(unauthExtensions.status).toBe(401)

      const authSessions = await fetch(`http://127.0.0.1:${port}/cli/sessions`, {
        headers: buildAuthHeaders({ port }),
      })
      expect(authSessions.status).toBe(200)
      expect(await authSessions.json()).toEqual({ sessions: [] })

      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      const extensions = await getExtensionsStatus(port)
      expect(extensions).toEqual([])
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:${port}/extensions/status`,
        expect.objectContaining({
          headers: { Authorization: `Bearer ${token}` },
        }),
      )

      const slotResponse = await fetch(`http://127.0.0.1:${port}/extension/slot`)
      expect(slotResponse.status).toBe(200)
      expect(await slotResponse.json()).toEqual({ connected: false })
    } finally {
      server.close()
    }
  })
})
