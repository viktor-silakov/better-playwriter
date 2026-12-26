import net from 'node:net'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { WebSocket as NodeWebSocket } from 'ws'
import { startPlayWriterCDPRelayServer, type RelayServer } from './cdp-relay.js'
import * as relayState from './relay-state.js'
import { createRelaySessionStore } from './relay/session-store.js'
import { EXTENSION_IDS } from './utils.js'

async function getFreePort(host = '127.0.0.1'): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, host, () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
    srv.on('error', reject)
  })
}

function makeTarget({
  sessionId,
  targetId,
  type = 'page',
  parentSessionId,
  openerId,
}: {
  sessionId: string
  targetId: string
  type?: string
  parentSessionId?: string
  openerId?: string
}): relayState.ConnectedTarget {
  return {
    sessionId,
    targetId,
    targetInfo: {
      targetId,
      type,
      title: targetId,
      url: `https://example.com/${targetId}`,
      attached: true,
      canAccessOpener: false,
      browserContextId: 'default-ctx',
      ...(openerId ? { openerId } : {}),
    },
    frameIds: new Set(),
    ...(parentSessionId ? { parentSessionId } : {}),
  }
}

function makeExtension({
  id = 'ext-1',
  stableKey = 'install:chrome:inst-1',
  targets,
}: {
  id?: string
  stableKey?: string
  targets: relayState.ConnectedTarget[]
}): relayState.ExtensionEntry {
  return {
    id,
    info: { browser: 'chrome', installId: 'inst-1' },
    stableKey,
    connectedTargets: new Map(targets.map((target) => [target.sessionId, target])),
    ws: null,
    pendingRequests: new Map(),
    messageId: 0,
    pingInterval: null,
    capabilities: new Set(),
    inventoryReady: true,
  }
}

function createSessionStoreHarness() {
  const store = relayState.createRelayStore()
  return createRelaySessionStore({
    relayInstanceId: 'relay-r3-test',
    port: 19989,
    store,
    getExtensionConnection: () => null,
    scopedRecorderClients: new Map(),
    sendToPlaywright: vi.fn(),
  })
}

describe('Round 3 Stage 2 fixes', () => {
  const servers: RelayServer[] = []
  const sockets: NodeWebSocket[] = []

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.terminate()
      } catch {}
    }
    for (const server of servers.splice(0)) {
      await server.close()
    }
  })

  // -------------------------------------------------------------------------
  // R3-S2-P1-1: Cycle guards in assignedTabSession and canClientSeeTarget +
  //             remote extension short-circuit in assignedTabSession
  // -------------------------------------------------------------------------
  describe('R3-S2-P1-1: assignedTabSession cycle guard and remote extension short-circuit', () => {
    test('terminates on multi-hop openerId cycles (t1 <-> t2 and 3-hop) without looping', () => {
      const sessionStore = createSessionStoreHarness()
      const stableKey = 'install:chrome:inst-1'
      // Ensure assignedTabs is non-empty so assignedTabSession walks ancestors.
      sessionStore.assignedTabs.set(`${stableKey}\0other-tab`, 'session-99')

      const t1 = makeTarget({ sessionId: 's1', targetId: 't1', openerId: 't2' })
      const t2 = makeTarget({ sessionId: 's2', targetId: 't2', openerId: 't1' })
      const ext2Hop = makeExtension({ stableKey, targets: [t1, t2] })

      expect(sessionStore.assignedTabSession(ext2Hop, t1)).toBeUndefined()
      expect(sessionStore.assignedTabSession(ext2Hop, t2)).toBeUndefined()

      // 3-hop openerId cycle: a -> b -> c -> a
      const a = makeTarget({ sessionId: 'sa', targetId: 'ta', openerId: 'tb' })
      const b = makeTarget({ sessionId: 'sb', targetId: 'tb', openerId: 'tc' })
      const c = makeTarget({ sessionId: 'sc', targetId: 'tc', openerId: 'ta' })
      const ext3Hop = makeExtension({ stableKey, targets: [a, b, c] })

      expect(sessionStore.assignedTabSession(ext3Hop, a)).toBeUndefined()

      // Non-cyclic opener chain still resolves to the assigned opener.
      sessionStore.assignedTabs.set(`${stableKey}\0tc`, 'session-42')
      expect(sessionStore.assignedTabSession(ext3Hop, a)).toBe('session-42')
    })

    test('terminates on multi-hop parentSessionId cycles (f1 <-> f2) and mixed parentSessionId/openerId cycles', () => {
      const sessionStore = createSessionStoreHarness()
      const stableKey = 'install:chrome:inst-1'
      sessionStore.assignedTabs.set(`${stableKey}\0other-tab`, 'session-99')

      const f1 = makeTarget({ sessionId: 'f1', targetId: 'tf1', type: 'iframe', parentSessionId: 'f2' })
      const f2 = makeTarget({ sessionId: 'f2', targetId: 'tf2', type: 'iframe', parentSessionId: 'f1' })
      const extParentCycle = makeExtension({ stableKey, targets: [f1, f2] })

      expect(sessionStore.assignedTabSession(extParentCycle, f1)).toBeUndefined()
      expect(sessionStore.assignedTabSession(extParentCycle, f2)).toBeUndefined()

      // Mixed cycle: f3 --parentSessionId--> p1 --openerId--> tf3
      const f3 = makeTarget({ sessionId: 'f3', targetId: 'tf3', type: 'iframe', parentSessionId: 'p1' })
      const p1 = makeTarget({ sessionId: 'p1', targetId: 'tp1', type: 'page', openerId: 'tf3' })
      const extMixed = makeExtension({ stableKey, targets: [f3, p1] })

      expect(sessionStore.assignedTabSession(extMixed, f3)).toBeUndefined()
    })

    test('short-circuits remote extensions immediately without inspecting assignedTabs or walking targets', () => {
      const sessionStore = createSessionStoreHarness()
      const remoteKey = 'remote:tunnel-1'
      const t1 = makeTarget({ sessionId: 's1', targetId: 't1', openerId: 't2' })
      const t2 = makeTarget({ sessionId: 's2', targetId: 't2', openerId: 't1' })
      const remoteExt = makeExtension({ id: 'ext-remote', stableKey: remoteKey, targets: [t1, t2] })

      // Even if an entry exists for this remote key and targetId, remote extensions must return undefined immediately.
      sessionStore.assignedTabs.set(`${remoteKey}\0t1`, 'session-remote')
      const getSpy = vi.spyOn(remoteExt.connectedTargets, 'get')
      const valuesSpy = vi.spyOn(remoteExt.connectedTargets, 'values')

      expect(sessionStore.assignedTabSession(remoteExt, t1)).toBeUndefined()
      expect(getSpy).not.toHaveBeenCalled()
      expect(valuesSpy).not.toHaveBeenCalled()
    })
  })

  describe('R3-S2-P1-1: canClientSeeTarget parentSessionId cycle guard in cdp-relay', () => {
    test('does not hang when a scoped recorder client evaluates targets with a multi-hop parentSessionId cycle (f1 <-> f2)', async () => {
      const port = await getFreePort()
      const relay = await startPlayWriterCDPRelayServer({ port })
      servers.push(relay)

      const seenCommands: string[] = []
      relay.on('cdp:command', ({ command }) => {
        seenCommands.push(command.method)
      })

      const extWs = new NodeWebSocket(
        `ws://127.0.0.1:${port}/extension?installId=inst-cycle&browser=chrome`,
        { headers: { Origin: `chrome-extension://${EXTENSION_IDS[0]}` } },
      )
      sockets.push(extWs)

      await new Promise<void>((resolve, reject) => {
        extWs.once('open', () => resolve())
        extWs.once('error', reject)
      })

      let extensionCommandHandled = false
      extWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id?: number; method?: string }
        if (typeof msg.id === 'number' && msg.method === 'forwardCDPCommand') {
          if (!extensionCommandHandled) {
            extensionCommandHandled = true
            // Emit events targeting the cyclic iframe sessions while the scoped recorder client is live
            // so sendToPlaywright -> canClientSeeTarget also walks the f1 <-> f2 cycle directly.
            extWs.send(
              JSON.stringify({
                method: 'forwardCDPEvent',
                params: {
                  sessionId: 'f1',
                  method: 'Runtime.consoleAPICalled',
                  params: { type: 'log', args: [], executionContextId: 1, timestamp: 1 },
                },
              }),
            )
            extWs.send(
              JSON.stringify({
                method: 'forwardCDPEvent',
                params: {
                  sessionId: 'f2',
                  method: 'Runtime.consoleAPICalled',
                  params: { type: 'log', args: [], executionContextId: 1, timestamp: 2 },
                },
              }),
            )
          }
          // Abort connectOverCDP cleanly before recordingManager.start() touches disk.
          extWs.send(JSON.stringify({ id: msg.id, error: 'abort-after-cycle-check' }))
        }
      })

      const sendAttach = (outerSessionId: string | undefined, target: relayState.ConnectedTarget) => {
        extWs.send(
          JSON.stringify({
            method: 'forwardCDPEvent',
            params: {
              ...(outerSessionId ? { sessionId: outerSessionId } : {}),
              method: 'Target.attachedToTarget',
              params: {
                sessionId: target.sessionId,
                targetInfo: target.targetInfo,
                waitingForDebugger: false,
              },
            },
          }),
        )
      }

      // Attach a valid page tab, a valid child iframe under it, and a 2-hop cyclic iframe pair (f1 <-> f2).
      sendAttach(undefined, makeTarget({ sessionId: 's0', targetId: 'page-0', type: 'page' }))
      sendAttach('s0', makeTarget({ sessionId: 'f3', targetId: 'frame-3', type: 'iframe' }))
      sendAttach('f2', makeTarget({ sessionId: 'f1', targetId: 'frame-1', type: 'iframe' }))
      sendAttach('f1', makeTarget({ sessionId: 'f2', targetId: 'frame-2', type: 'iframe' }))

      // Wait until the relay has registered all 4 targets in the extension connection.
      await new Promise((resolve) => setTimeout(resolve, 50))

      // Starting a tab recorder creates a scopedRecorderClients entry for page-0 and connects over CDP;
      // Target.getTargetInfo -> visibleTargets() -> canClientSeeTarget() walks every connected target
      // including the f1 <-> f2 parentSessionId cycle.
      const res = await fetch(`http://127.0.0.1:${port}/recorder/tab/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installId: 'inst-cycle', targetId: 'page-0' }),
      })

      // Request must finish promptly (no infinite loop) and have exercised both Target.getTargetInfo
      // and live cyclic-iframe event routing while the scoped recorder client was connected.
      expect(res.status).toBe(500)
      expect(extensionCommandHandled).toBe(true)
      expect(seenCommands).toContain('Target.getTargetInfo')
    })
  })
})
