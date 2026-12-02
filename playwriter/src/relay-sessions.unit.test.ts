import { afterEach, expect, test, vi } from 'vitest'
import { isLocalRelay } from './relay-sessions.js'
import { RELAY_PORT } from './relay-client.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

test('a loopback host on the relay port counts as the local relay', () => {
  vi.stubEnv('BETTER_PLAYWRITER_HOST', '')
  vi.stubEnv('PLAYWRITER_HOST', '')
  expect({
    none: isLocalRelay({}),
    ipv4: isLocalRelay({ host: '127.0.0.1' }),
    name: isLocalRelay({ host: 'LocalHost' }),
    ipv6: isLocalRelay({ host: '::1' }),
    url: isLocalRelay({ host: 'http://127.0.0.1' }),
    urlSamePort: isLocalRelay({ host: `http://localhost:${RELAY_PORT}` }),
    urlOtherPort: isLocalRelay({ host: `http://127.0.0.1:${RELAY_PORT + 1}` }),
    lan: isLocalRelay({ host: '192.168.1.20' }),
    remote: isLocalRelay({ host: 'https://relay.example.com' }),
  }).toEqual({
    none: true,
    ipv4: true,
    name: true,
    ipv6: true,
    url: true,
    urlSamePort: true,
    urlOtherPort: false,
    lan: false,
    remote: false,
  })
})
