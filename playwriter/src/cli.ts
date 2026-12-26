#!/usr/bin/env node

import { COMMAND_NAME } from './brand.js'
import { skillReferenceNames, skillSection } from './skill-references.js'
import { readEnv, dataPath } from './runtime-config.js'
import { resolveClientRelayToken, resolveDaemonRelayToken } from './local-token.js'
import fs from 'node:fs'
import path from 'node:path'
import util from 'node:util'
import { fileURLToPath } from 'node:url'
import { goke, isAgent } from 'goke'
import { createExecutionId, describeExecutionOutcome, getExecutionRelayId, isExecutionId } from './execution-runs.js'
import { z } from 'zod'
import pc from 'picocolors'

// Prevent Buffers from dumping hex bytes in util.inspect output.
Buffer.prototype[util.inspect.custom] = function () {
  return `<Buffer ${this.length} bytes>`
}
import { getListeningPidsForPort } from './kill-port.js'
import { canEmitKittyGraphics, emitKittyImage } from './kitty-graphics.js'
import { VERSION, LOG_FILE_PATH, LOG_CDP_FILE_PATH, parseRelayHost } from './utils.js'
import { TAB_GROUP_ALL_COLORS, normalizeTabGroupColor } from './protocol.js'
import {
  ensureRelayServer,
  getRelayInfo,
  stopRelayServer,
  RELAY_PORT,
  waitForConnectedExtensions,
  getExtensionOutdatedWarning,
  getExtensionStatus,
} from './relay-client.js'
import {
  buildAuthHeaders,
  deleteSession,
  discoverBrowserOptions,
  executeInSession,
  ExtensionNotConnectedError,
  formatBrowserTable,
  getExecutionRelayInstance,
  getExecutionStatus,
  getServerUrl,
  listSessions,
  pruneSessions,
  newSession,
  resetSession,
  updateSession,
} from './relay-sessions.js'
import { printTelemetryNoticeOnce } from './telemetry.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const cli = goke(COMMAND_NAME)

/** --human-input takes true or false; omitted leaves it to the browser. */
function parseHumanInputOption(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined
  }
  const text = String(value).trim().toLowerCase()
  if (text !== 'true' && text !== 'false') {
    console.error('Error: --human-input takes true or false')
    process.exit(1)
  }
  return text === 'true'
}

cli
  .command('doctor', 'Check the local relay, browser profiles, tabs, and optional tools')
  .option('--browser <key>', 'Check a specific browser key or known Chrome profile name')
  .option('--json', 'Print machine-readable diagnostics')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (options) => {
    const { diagnoseLocalRelay } = await import('./doctor.js')
    const report = await diagnoseLocalRelay({ browser: options.browser, token: options.token })
    if (options.json) {
      console.log(JSON.stringify(report))
    } else {
      console.log(`Better Playwriter ${report.cliVersion}`)
      console.log(`Relay on port ${report.relay.port}: ${report.relay.version ?? 'not responding'}`)
      for (const profile of report.profiles) {
        console.log(`${profile.profileName || profile.browser || 'Browser'} (${profile.key}): ${profile.tabs} attached tab(s), extension ${profile.version || 'unknown'}`)
        if (profile.warning) console.log(profile.warning)
      }
      if (process.platform === 'darwin') {
        console.log(`macOS Accessibility: ${report.accessibility === null ? 'unavailable' : report.accessibility ? 'granted' : 'not granted'}`)
      }
      console.log(`Managed Chrome: ${report.managedChrome ?? 'not installed'}`)
      console.log(`ffmpeg (optional): ${report.ffmpeg ? 'available' : 'not found'}`)
      console.log(`Relay log: ${report.logs.relay}\nCDP log: ${report.logs.cdp}`)
      for (const message of report.messages) console.log(message)
    }
    if (!report.ready) process.exitCode = 1
  })

cli
  .command('browser start [binaryPath]', 'Start Chromium or Chrome for Testing with the bundled Better Playwriter extension')
  .hidden()
  .option('--user-data-dir <dir>', 'Persistent browser profile directory used for the managed browser')
  .option('--headless', 'Run the browser in headless mode')
  .option('--headed', 'Force headed mode even on Linux without DISPLAY/WAYLAND_DISPLAY')
  .option('--disable-sandbox', 'Disable the browser sandbox, useful on some VPS setups')
  .action(async (binaryPath, options) => {
      if (options.headless && options.headed) {
        console.error('Error: --headless and --headed cannot be used together.')
        process.exit(1)
      }

      try {
        // Avoid loading playwright-core during generic CLI startup/help. This command
        // is the only path that needs browser discovery and bundled extension launch.
        const [{ getBrowserLaunchArgs, getDefaultBrowserUserDataDir, startBrowserProcess }, { resolveBrowserExecutablePath, shouldUseHeadlessByDefault }, { getBundledExtensionPath }] = await Promise.all([
          import('./browser-launch.js'),
          import('./browser-config.js'),
          import('./package-paths.js'),
        ])

        await ensureRelayServer({ logger: console })

        const browserPath = resolveBrowserExecutablePath({ browserPath: binaryPath })
        const extensionPath = getBundledExtensionPath()
        const userDataDir = path.resolve(options.userDataDir || getDefaultBrowserUserDataDir())
        const headless = options.headed ? false : options.headless ? true : shouldUseHeadlessByDefault()
        const args = getBrowserLaunchArgs({
          extensionPath,
          userDataDir,
          headless,
          noSandbox: options.disableSandbox,
        })

        const { pid } = startBrowserProcess({
          browserPath,
          args,
          userDataDir,
        })

        const connectedExtensions = await waitForConnectedExtensions({
          timeoutMs: 15000,
          pollIntervalMs: 250,
          logger: console,
        })

        console.log(`Browser started (pid ${pid}).`)
        console.log(`  Binary: ${browserPath}`)
        console.log(`  Extension: ${extensionPath}`)
        console.log(`  Profile: ${userDataDir}`)
        console.log(`  Mode: ${headless ? 'headless' : 'headed'}`)

        if (connectedExtensions.length > 0) {
          console.log('Better Playwriter extension connected to the relay server.')
          return
        }

        console.log('Browser started, but the extension has not connected yet.')
        console.log(`Check logs at: ${LOG_FILE_PATH}`)
      } catch (error: any) {
        console.error(`Error: ${error.message}`)
        process.exit(1)
      }
    },
  )

cli
  .command('browser install', 'Download Chrome for Testing for headless browser automation')
  .action(async () => {
    try {
      const { installChrome } = await import('./browser-install.js')
      await installChrome()
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

const DEFAULT_EXEC_TIMEOUT = Number(readEnv('EXEC_TIMEOUT')) || 10000
const BROWSER_LIST_EXTENSION_WAIT_MS = 2000

cli
  .command('', 'Start the MCP server or controls the browser with -e')
  .option('--host <host>', 'Remote relay server host to connect to (or use BETTER_PLAYWRITER_HOST env var)')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('-s, --session <name>', 'Session ID (required for -e, get one with `better-playwriter session new`)')
  .option('-e, --eval <code>', 'Execute JavaScript code and exit, run `better-playwriter skill` for usage')
  .option('-f, --file <path>', 'Execute JavaScript from a file and exit')
  .option('--execution-id <id>', 'Use an ID from execute id so you can check execution status later')
  .option('--timeout [ms]', z.number().default(DEFAULT_EXEC_TIMEOUT).describe('Execution timeout in milliseconds'))
  .action(async (options) => {
    if (options.eval !== undefined && options.file !== undefined) {
      console.error('Error: -e and -f cannot be used together.')
      process.exit(1)
    }

    // If -e or -f flag is provided, execute code via relay server (never fall through to startMcp)
    if (options.eval !== undefined || options.file !== undefined) {
      let code: string
      if (options.eval !== undefined) {
        code = String(options.eval)
        if (!code.trim()) {
          console.error('Error: -e/--eval requires non-empty code.')
          process.exit(1)
        }
      } else {
        const rawFile = String(options.file)
        if (!rawFile.trim()) {
          console.error('Error: -f/--file requires a file path.')
          process.exit(1)
        }
        const filePath = path.resolve(rawFile)
        if (!fs.existsSync(filePath)) {
          console.error(`Error: File not found: ${filePath}`)
          process.exit(1)
        }
        code = fs.readFileSync(filePath, 'utf-8')
        if (!code.trim()) {
          console.error(`Error: File is empty: ${filePath}`)
          process.exit(1)
        }
      }

      await executeCode({
        code,
        timeout: options.timeout || DEFAULT_EXEC_TIMEOUT,
        sessionId: options.session,
        host: options.host,
        token: options.token,
        executionId: options.executionId,
      })
      return
    }

    // Otherwise start the MCP server
    const { startMcp } = await import('./mcp.js')
    await startMcp({
      host: options.host,
      token: options.token,
    })
  })

async function executeCode(options: {
  code: string
  timeout: number
  sessionId?: string
  host?: string
  token?: string
  executionId?: string
}): Promise<void> {
  const { code, timeout, host, token } = options
  const executionId = options.executionId ?? createExecutionId()
  const cwd = process.cwd()
  const sessionId = options.sessionId ? String(options.sessionId) : readEnv('SESSION')

  // Session is required
  if (!sessionId) {
    console.error('Error: -s/--session is required.')
    console.error('Always run `better-playwriter session new` first to get a session ID to use.')
    process.exit(1)
  }
  if (!isExecutionId(executionId) || (options.executionId !== undefined && !getExecutionRelayId(executionId))) {
    console.error('Invalid execution ID. Run better-playwriter execute id to create one.')
    process.exitCode = 1
    return
  }

  // Ensure relay server is running (only for local)
  if (!host && !readEnv('HOST')) {
    const restarted = await ensureRelayServer({ logger: console })
    if (restarted) {
      const connectedExtensions = await waitForConnectedExtensions({
        logger: console,
        timeoutMs: 10000,
        pollIntervalMs: 250,
      })
      if (connectedExtensions.length === 0) {
        console.error('Warning: Extension not connected. Commands may fail.')
      }
    }
  }

  // Warn once if extension is outdated
  const extensionStatus = await getExtensionStatus({
    host: host || readEnv('HOST'),
    token: resolveClientRelayToken({ token, host: host || readEnv('HOST'), port: RELAY_PORT }),
  })
  const outdatedWarning = getExtensionOutdatedWarning(extensionStatus?.playwriterVersion)
  if (outdatedWarning) {
    console.error(outdatedWarning)
  }

  try {
    const result = await executeInSession({
      relay: { host, token },
      sessionId,
      code,
      timeout,
      cwd,
      signal: new AbortController().signal,
      executionId,
      requireExecutionId: options.executionId !== undefined,
    })

    if (result.executionOutcome) console.error(describeExecutionOutcome(result.executionOutcome))
    if (result.status !== 200) {
      console.error(`Error: ${result.text}`)
      if (result.executionOutcome === 'unknown') {
        console.error(`Check the run with: better-playwriter execute status ${sessionId} ${executionId}`)
      }
      process.exitCode = 1
      return
    }

    // Print output
    if (result.text) {
      if (result.isError) {
        console.error(result.text)
      } else {
        console.log(result.text)
      }
    }

    // Emit images via Kitty Graphics Protocol when AGENT_GRAPHICS=kitty.
    // Agents with kitty-graphics-agent intercept these escape sequences and pass
    // the PNG images to the LLM as media parts — no extra tool call needed.
    const kittyEnabled = canEmitKittyGraphics()

    // Track emitted base64 to avoid duplicates (screenshots appear in both
    // result.screenshots and result.images from the same screenshotCollector)
    const emittedImages = new Set<string>()

    if (result.screenshots && result.screenshots.length > 0) {
      for (const s of result.screenshots) {
        if (kittyEnabled && s.base64) {
          emitKittyImage({ base64: s.base64 })
          emittedImages.add(s.base64)
        }
        console.log(`\nScreenshot saved to: ${s.path}`)
        console.log(`Labels shown: ${s.labelCount}\n`)
        console.log(`Accessibility snapshot:\n${s.snapshot}`)
      }
    }

    // Emit resized images from resizeImageForAgent() calls that aren't
    // already emitted as part of labeled screenshots
    if (kittyEnabled && result.images && result.images.length > 0) {
      for (const img of result.images) {
        if (img.data && !emittedImages.has(img.data)) {
          emitKittyImage({ base64: img.data })
          emittedImages.add(img.data)
        }
      }
    }

    if (result.isError) {
      process.exitCode = 1
    }
  } catch (error: any) {
    if (error.cause?.code === 'ECONNREFUSED') {
      console.error('Error: Cannot connect to relay server.')
      console.error('The Better Playwriter relay server should start automatically. Check logs at:')
      console.error(`  ${LOG_FILE_PATH}`)
    } else {
      console.error(`Error: ${error.message}`)
      console.error(`Check the run with: better-playwriter execute status ${sessionId} ${executionId}`)
    }
    process.exitCode = 1
  }
}

cli
  .command('execute id', 'Create an ID for a later execution')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token')
  .action(async (options) => {
    try {
      const instanceId = await getExecutionRelayInstance({
        relay: { host: options.host, token: options.token },
        signal: AbortSignal.timeout(5000),
      })
      console.log(createExecutionId(instanceId))
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  })

cli
  .command('execute status <sessionId> <executionId>', 'Check an execution without running it again')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token')
  .option('--json', 'Print the execution status as JSON')
  .action(async (sessionId, executionId, options) => {
    try {
      const status = await getExecutionStatus({
        relay: { host: options.host, token: options.token },
        sessionId: String(sessionId),
        executionId,
        signal: AbortSignal.timeout(5000),
      })
      console.log(options.json ? JSON.stringify(status) : `Execution ${status.executionId}: ${status.state}`)
      if (status.executionOutcome && !options.json) {
        console.log(describeExecutionOutcome(status.executionOutcome))
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  })

// Session management commands
cli
  .command('session new', 'Create a new session and print the session ID')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('--browser <key>', 'Browser key or local Chrome profile name on macOS. Use "headless" to launch Chrome without an extension.')
  .option('--direct [endpoint]', 'Use direct CDP connection without the extension. Enable debugging first at chrome://inspect/#remote-debugging or launch Chrome with --remote-debugging-port=9222. Auto-discovers instances or accepts an explicit ws:// endpoint')
  .option('--remote <id>', 'Connect to a browser another user shared via the extension `Remote control` button')
  .option('--tab-group <name>', 'Tab group title for this session (default "playwriter", or "remote" with --remote)')
  .option('--tab-group-color <color>', 'Tab group color: grey, blue, red, yellow, green, pink, purple, cyan, orange (default derived from the group name)')
  .option('--patchright', 'Connect with Patchright (@playwriter/patchright-core) instead of Playwright, with human-like mouse, scroll and typing on every page')
  .option('--human-input <enabled>', 'Human-like mouse, scroll and typing: true or false (default: on in a browser with a window and with --patchright, off in a headless one)')
  .action(async (options) => {
    const humanInput = parseHumanInputOption(options.humanInput)
    const tabGroup = options.tabGroup ? String(options.tabGroup).trim() : undefined
    if (options.tabGroup && !tabGroup) {
      console.error('Error: --tab-group must be a non-empty name')
      process.exit(1)
    }
    const tabGroupColor = options.tabGroupColor ? normalizeTabGroupColor(options.tabGroupColor) : undefined
    if (options.tabGroupColor && !tabGroupColor) {
      console.error(`Error: --tab-group-color must be one of: ${TAB_GROUP_ALL_COLORS.join(', ')}`)
      process.exit(1)
    }
    try {
      const result = await newSession({
        relay: { host: options.host, token: options.token },
        cwd: process.cwd(),
        client: 'cli',
        browser: options.browser,
        // goke: bare --direct is '', omitted is undefined
        direct: options.direct,
        remote: options.remote,
        tabGroup,
        tabGroupColor: tabGroupColor || undefined,
        patchright: options.patchright || undefined,
        humanInput,
        logger: console,
      })
      for (const warning of result.warnings) {
        console.error(pc.yellow(`Warning: ${warning}`))
      }
      if (result.kind === 'choose') {
        console.log(`\n${result.message}\n`)
        console.log(formatBrowserTable(result.options))
        console.log('\nRun again with --browser <key>.')
        process.exit(1)
      }
      const { session } = result
      const label = session.label ? ` (${session.label})` : ''
      console.log(`Session ${session.id} created${label}. Use with: better-playwriter -s ${session.id} -e "..."`)
      console.error('Run better-playwriter skill for usage instructions.')
      for (const note of session.notes) {
        console.log(pc.dim(note))
      }
    } catch (error) {
      if (error instanceof ExtensionNotConnectedError) {
        console.error(`ERROR code=${error.code}`)
        console.error(error.message)
        console.error(pc.dim('Tip: Use --direct to connect via Chrome DevTools Protocol instead.'))
        process.exit(1)
      }
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  })


cli
  .command('session list', 'List all active sessions')
  .option('--tabs', 'Include URLs for tabs owned by each session')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (options) => {
    if (!options.host && !readEnv('HOST')) {
      await ensureRelayServer({ logger: console })
    }

    const sessions = await listSessions({ host: options.host, token: options.token }, { includeTabs: options.tabs }).catch((error: Error) => {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    })

    if (sessions.length === 0) {
      console.log('No active sessions')
      return
    }

    const idWidth = Math.max(2, ...sessions.map((session) => String(session.id).length))
    const browserWidth = Math.max(7, ...sessions.map((session) => (session.browser || 'Chrome').length))
    const profileWidth = Math.max(7, ...sessions.map((session) => (session.profileName || session.profile?.email || '').length || 1))
    const extensionWidth = Math.max(2, ...sessions.map((session) => (session.extensionId || '').length || 1))
    const groupWidth = Math.max(5, ...sessions.map((session) => (session.tabGroup || '').length || 1))
    const cwdWidth = Math.max(3, ...sessions.map((session) => (session.cwd || '').length || 1))
    const stateWidth = Math.max(10, ...sessions.map((session) => session.stateKeys.join(', ').length || 1))

    console.log(
      'ID'.padEnd(idWidth) +
        '  ' +
        'BROWSER'.padEnd(browserWidth) +
        '  ' +
        'PROFILE'.padEnd(profileWidth) +
        '  ' +
        'EXT'.padEnd(extensionWidth) +
        '  ' +
        'GROUP'.padEnd(groupWidth) +
        '  ' +
        'CWD'.padEnd(cwdWidth) +
        '  ' +
        'IDLE'.padEnd(9) + '  ' + 'TABS' + '  ' + 'STATE KEYS',
    )
    console.log(
      '-'.repeat(idWidth + browserWidth + profileWidth + extensionWidth + groupWidth + cwdWidth + stateWidth + 29),
    )

    for (const session of sessions) {
      const stateStr = session.stateKeys.length > 0 ? session.stateKeys.join(', ') : '-'
      const profileName = session.profileName || session.profile?.email || '-'
      const cwdLabel = session.cwd || '-'
      console.log(
        String(session.id).padEnd(idWidth) +
          '  ' +
          (session.browser || 'Chrome').padEnd(browserWidth) +
          '  ' +
          profileName.padEnd(profileWidth) +
          '  ' +
          (session.extensionId || '-').padEnd(extensionWidth) +
          '  ' +
          (session.tabGroup || '-').padEnd(groupWidth) +
          '  ' +
          cwdLabel.padEnd(cwdWidth) +
          '  ' +
        (session.idleMs === undefined ? '-' : `${Math.floor(session.idleMs / 60000)}m`).padEnd(9) +
          '  ' + String(session.tabs ?? '-').padEnd(4) + '  ' + stateStr,
      )
      for (const url of session.tabUrls ?? []) console.log('  ' + JSON.stringify(url))
    }
  })

cli
  .command('session prune', 'End idle local extension sessions')
  .option('--idle <minutes>', z.number().positive().describe('Minimum idle time in minutes'))
  .option('--close-created-tabs', 'Close tabs created by the deleted sessions')
  .option('--release-created-tabs', 'Ungroup and detach created tabs, keeping them open')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (options) => {
    if (typeof options.idle !== 'number') throw new Error('Pass --idle <minutes>.')
    if (!options.host && !readEnv('HOST')) await ensureRelayServer({ logger: console })
    const deleted = await pruneSessions({
      relay: { host: options.host, token: options.token },
      idleMs: Math.round(options.idle * 60_000),
      closeCreatedTabs: options.closeCreatedTabs,
      releaseCreatedTabs: options.releaseCreatedTabs,
    })
    console.log(deleted.length ? `Deleted sessions: ${deleted.map(({ sessionId }) => sessionId).join(', ')}` : 'No idle sessions matched.')
    for (const result of deleted) if (result.warning) console.warn(`Session ${result.sessionId}: ${result.warning}`)
  })

cli
  .command('session delete <sessionId>', 'Delete a session and clear its state')
  .option('--close-created-tabs', 'Close tabs created by this session and remove their empty groups')
  .option('--release-created-tabs', 'Ungroup and detach tabs created by this session, keeping them open')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (sessionId, options) => {
    if (!options.host && !readEnv('HOST')) {
      await ensureRelayServer({ logger: console })
    }

    try {
      if (options.closeCreatedTabs && options.releaseCreatedTabs) throw new Error('Choose only one tab cleanup option')
      const result = await deleteSession({ relay: { host: options.host, token: options.token }, sessionId: String(sessionId), closeCreatedTabs: Boolean(options.closeCreatedTabs), releaseCreatedTabs: Boolean(options.releaseCreatedTabs) })
      if (result.warning) console.warn(result.warning)
      const closed = result.closedTabs === undefined ? '' : ` Closed ${result.closedTabs} ${result.closedTabs === 1 ? 'tab' : 'tabs'}.`
      console.log(`Session ${sessionId} deleted.${closed}`)
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

cli
  .command('session update <sessionId>', 'Switch a session to Patchright and back, or change its tab group (rename moves its tabs, and/or color)')
  .option('--patchright [enabled]', 'Reconnect with Patchright and human-like input; --patchright false switches back to Playwright. Tabs stay open, state is cleared')
  .option('--human-input <enabled>', 'Human-like mouse, scroll and typing on (true) or off (false), from the next action')
  .option('--tab-group <name>', 'New tab group title for the session')
  .option('--tab-group-color <color>', 'New tab group color: grey, blue, red, yellow, green, pink, purple, cyan, orange')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (sessionId, options) => {
    const tabGroup = options.tabGroup ? String(options.tabGroup).trim() : ''
    const tabGroupColor = (() => {
      if (!options.tabGroupColor) {
        return undefined
      }
      const normalized = normalizeTabGroupColor(options.tabGroupColor)
      if (!normalized) {
        console.error(`Error: --tab-group-color must be one of: ${TAB_GROUP_ALL_COLORS.join(', ')}`)
        process.exit(1)
      }
      return normalized
    })()
    // A bare --patchright parses to '', --patchright false to 'false'
    const patchright: boolean | undefined = (() => {
      if (options.patchright === undefined) {
        return undefined
      }
      const value = String(options.patchright).trim().toLowerCase()
      if (value !== '' && value !== 'true' && value !== 'false') {
        console.error('Error: --patchright takes true or false')
        process.exit(1)
      }
      return value !== 'false'
    })()
    const humanInput = parseHumanInputOption(options.humanInput)
    if (!tabGroup && !tabGroupColor && patchright === undefined && humanInput === undefined) {
      console.error('Error: pass --patchright [true|false], --human-input <true|false>, --tab-group <name> and/or --tab-group-color <color>')
      process.exit(1)
    }

    if (!options.host && !readEnv('HOST')) {
      await ensureRelayServer({ logger: console })
    }

    try {
      const result = await updateSession({
        relay: { host: options.host, token: options.token },
        sessionId: String(sessionId),
        tabGroup: tabGroup || undefined,
        tabGroupColor: tabGroupColor || undefined,
        patchright,
        humanInput,
      })
      if (result.warning) {
        console.error(pc.yellow(`Warning: ${result.warning}`))
      }
      if (result.patchright !== undefined) {
        const driver = result.patchright ? 'Patchright' : 'Playwright'
        const reconnect = result.reconnected
          ? ' Reconnected: tabs stay open, state was cleared, get pages again from context.pages().'
          : ''
        console.log(`Session ${sessionId} now uses ${driver}.${reconnect}`)
      }
      if (result.humanInput !== undefined) {
        console.log(`Session ${sessionId} now uses ${result.humanInput ? 'human-like' : 'direct'} input.`)
      }
      if (result.tabGroup) {
        const colorLabel = result.tabGroupColor ? `, color ${result.tabGroupColor}` : ''
        console.log(
          `Session ${sessionId} now uses tab group "${result.tabGroup}"${colorLabel} (${result.movedTabs ?? 0} tab(s) updated).`,
        )
      }
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

cli
  .command('session reset <sessionId>', 'Reset the browser connection for a session')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (sessionId, options) => {
    if (!options.host && !readEnv('HOST')) {
      await ensureRelayServer({ logger: console })
    }

    try {
      const result = await resetSession({
        relay: { host: options.host, token: options.token },
        sessionId: String(sessionId),
        cwd: process.cwd(),
      })
      console.log(`Connection reset successfully. ${result.pagesCount} page(s) available.`)
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

// ============================================================================
// Live RTMP streaming commands. These are sugar over the executor `stream`
// global (same execute path as -e), which streams the session's state.page.
// The executor and ffmpeg run in the relay process, so the stream keeps running
// after the CLI exits. It ends when the page closes or the session is reset.
// ============================================================================

cli
  .command('stream start', 'Stream the session tab live to RTMP destinations (X Live, Twitch, ...) via ffmpeg. Streams state.page - set it first with -e "state.page = await context.newPage(); await state.page.goto(...)"')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('-s, --session <id>', 'Session ID (get one with `better-playwriter session new`)')
  .option('--rtmp <url>', z.union([z.string(), z.array(z.string())]).describe('RTMP destination URL with stream key (repeatable for simultaneous multi-streaming)'))
  .option('--resolution <WxH>', z.string().default('1920x1080').describe('Output resolution (default is X Live recommended)'))
  .option('--fps <n>', z.number().default(30).describe('Output frame rate'))
  .option('--video-bitrate <kbps>', z.number().default(9000).describe('Video bitrate in kbps (default is X Live recommended; Twitch max 6000)'))
  .option('--audio-bitrate <kbps>', z.number().default(128).describe('Audio bitrate in kbps'))
  .option('--keyframe-interval <seconds>', z.number().default(3).describe('Keyframe interval in seconds (3 = X Live recommended, 2 = Twitch)'))
  .option('--no-audio', 'Do not capture page audio (a silent track is sent, required by X Live)')
  .option('--preset <name>', z.string().default('veryfast').describe('x264 preset (only applies to libx264)'))
  .option('--codec <name>', 'Video codec for ffmpeg (default: auto-detect hardware encoder, falls back to libx264)')
  .action(async (options) => {
    const rtmpUrls: string[] = (() => {
      if (!options.rtmp) {
        return []
      }
      return Array.isArray(options.rtmp) ? options.rtmp : [options.rtmp]
    })()
    if (rtmpUrls.length === 0) {
      console.error('Error: at least one --rtmp destination is required.')
      console.error('Example: better-playwriter stream start -s 1 --rtmp rtmp://va.pscp.tv:80/x/<stream-key>')
      process.exit(1)
    }
    if (!/^\d+x\d+$/.test(options.resolution)) {
      console.error(`Error: invalid --resolution "${options.resolution}", expected WxH like 1920x1080`)
      process.exit(1)
    }

    const streamParams = {
      rtmpUrls,
      resolution: options.resolution,
      fps: options.fps,
      videoBitrateKbps: options.videoBitrate,
      audioBitrateKbps: options.audioBitrate,
      keyframeSeconds: options.keyframeInterval,
      audio: !options.noAudio,
      preset: options.preset,
      codec: options.codec,
    }

    const code = [
      `if (!state.page || state.page.isClosed()) throw new Error('Set state.page first, e.g. better-playwriter -s <session> -e "state.page = await context.newPage(); await state.page.goto(url)"')`,
      `const result = await stream.start({ page: state.page, ...${JSON.stringify(streamParams)} })`,
      `console.log('Streaming to: ' + result.destinations.join(', '))`,
      `console.log('The stream runs until you call: better-playwriter stream stop -s <session>')`,
    ].join('\n')

    await executeCode({
      code,
      timeout: 60000,
      sessionId: options.session,
      host: options.host,
      token: options.token,
    })
  })

cli
  .command('stream stop', 'Stop the active stream for a session')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('-s, --session <id>', 'Session ID')
  .action(async (options) => {
    const code = [
      `const target = state.page && !state.page.isClosed() ? { page: state.page } : undefined`,
      `const result = await stream.stop(target)`,
      `console.log('Stream stopped after ' + Math.round(result.duration / 1000) + 's (' + result.frames + ' frames)')`,
    ].join('\n')

    await executeCode({
      code,
      timeout: 60000,
      sessionId: options.session,
      host: options.host,
      token: options.token,
    })
  })

cli
  .command('stream status', 'Show stream health: uptime, encoder fps, bitrate, dropped frames')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('-s, --session <id>', 'Session ID')
  .action(async (options) => {
    const code = [
      `const target = state.page && !state.page.isClosed() ? { page: state.page } : undefined`,
      `const status = await stream.status(target)`,
      `if (!status.streaming) {`,
      `  console.log('Not streaming' + (status.error ? '. Last stream error: ' + status.error : ''))`,
      `} else {`,
      `  const uptime = Math.round((Date.now() - status.startedAt) / 1000)`,
      `  console.log('Streaming to: ' + status.destinations.join(', '))`,
      `  console.log('Uptime: ' + uptime + 's, frames: ' + status.stats.videoFrames + ' sent, ' + status.stats.capturedFrames + ' captured, audio chunks: ' + status.stats.audioChunks)`,
      `  if (status.stats.ffmpegFps !== undefined) {`,
      `    console.log('Encoder: ' + status.stats.ffmpegFps + ' fps, ' + (status.stats.ffmpegBitrateKbps || '?') + ' kbps, dropped: ' + (status.stats.droppedFrames ?? 0))`,
      `  }`,
      `}`,
    ].join('\n')

    await executeCode({
      code,
      timeout: 15000,
      sessionId: options.session,
      host: options.host,
      token: options.token,
    })
  })

// ============================================================================
// Action recording commands. Recording runs inside the relay daemon (survives
// CLI exit) and writes user interactions as a JSON array to ~/.better-playwriter/recordings/.
// The printed prompt (src/recorder-prompt.md) instructs the agent how to turn a
// recording into a SKILL.md plus a utils script that automates the same flow.
// ============================================================================

cli
  .command('recorder start', 'Record user actions in the browser as events for skill generation')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('-s, --session <id>', 'Session ID (defaults to the single active session, or creates a new one)')
  .example('better-playwriter recorder start')
  .example('better-playwriter recorder start -s 1')
  .action(async (options) => {
    if (!options.host && !readEnv('HOST')) {
      await ensureRelayServer({ logger: console })
    }
    const serverUrl = await getServerUrl(options.host)
    const headers = buildAuthHeaders({ token: options.token, host: options.host, json: true })

    try {
      const sessionId: string = await (async () => {
        const explicit = options.session ? String(options.session) : readEnv('SESSION')
        if (explicit) {
          return explicit
        }
        const listResponse = await fetch(`${serverUrl}/cli/sessions`, {
          headers: buildAuthHeaders({ token: options.token, host: options.host }),
          signal: AbortSignal.timeout(5000),
        })
        const { sessions } = (await listResponse.json()) as { sessions: Array<{ id: string }> }
        if (sessions.length === 1) {
          return sessions[0].id
        }
        if (sessions.length > 1) {
          console.error(`Multiple sessions active (${sessions.map((s) => s.id).join(', ')}). Pass -s <id>.`)
          process.exit(1)
        }
        // No sessions: create a default extension-mode session
        const newResponse = await fetch(`${serverUrl}/cli/session/new`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ cwd: process.cwd() }),
        })
        const newResult = (await newResponse.json()) as { id?: string; error?: string }
        if (!newResponse.ok || !newResult.id) {
          console.error(`Error creating session: ${newResult.error || newResponse.status}`)
          console.error(`Run 'better-playwriter session new' first, then retry with -s <id>.`)
          process.exit(1)
        }
        return newResult.id
      })()

      const response = await fetch(`${serverUrl}/recorder/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId }),
        signal: AbortSignal.timeout(30_000),
      })
      const result = (await response.json()) as { recordingId?: string; file?: string; error?: string }
      if (!response.ok || !result.recordingId) {
        console.error(`Error: ${result.error || response.status}`)
        process.exit(1)
      }

      console.log(`Recording ${result.recordingId} started on session ${sessionId}.`)
      console.log(`Events file: ${result.file}`)
      console.log('')
      const promptPath = path.join(__dirname, '..', 'src', 'recorder-prompt.md')
      console.log(fs.readFileSync(promptPath, 'utf-8'))
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

cli
  .command('recorder stop [recordingId]', 'Stop an active recording and print where the events are')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .example('better-playwriter recorder stop')
  .action(async (recordingId, options) => {
    const serverUrl = await getServerUrl(options.host)
    try {
      const response = await fetch(`${serverUrl}/recorder/stop`, {
        method: 'POST',
        headers: buildAuthHeaders({ token: options.token, host: options.host, json: true }),
        body: JSON.stringify(recordingId ? { recordingId } : {}),
      })
      const result = (await response.json()) as {
        recordingId?: string
        eventCount?: number
        filePath?: string
        error?: string
      }
      if (!response.ok || !result.recordingId) {
        console.error(`Error: ${result.error || response.status}`)
        process.exit(1)
      }
      console.log(`Recording ${result.recordingId} stopped. ${result.eventCount} events captured.`)
      console.log(`Events file: ${result.filePath}`)
      console.log('')
      console.log('Next steps (full instructions were printed by `recorder start`):')
      console.log('  1. better-playwriter skill')
      console.log(`  2. better-playwriter recorder events -r ${result.recordingId}`)
      console.log('  3. Write SKILL.md + a named helper (submit.js, sdk.js) with better-playwriter -e examples from the events')
      console.log('     or a standalone typed sdk.ts via connectViaExtension')
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

cli
  .command(
    'recorder events [...eventIds]',
    'Print recorded events as jsonl. Uses the latest recording unless `--recording` is passed. Default output is a thin timeline view. Pass event ids to print sanitized network details.',
  )
  .option('-r, --recording <id>', 'Recording ID (defaults to the latest recording)')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('--type <type>', 'Only print events of this type (e.g. action, network, toast, page-error)')
  .option('--errors', 'Only print failed requests (status >= 400 or network failure), console errors, page errors and toasts')
  .option('--exclude <regex>', 'Drop network events whose url matches this regex (e.g. "analytics|StylesService")')
  .option('--full', 'Print full events for the whole timeline instead of the thin view')
  .example('better-playwriter recorder events        # latest recording, thin timeline')
  .example(`better-playwriter recorder events | jq -r '[.id, .t, .type, (.code // .url // .text // empty)] | @tsv'`)
  .example('better-playwriter recorder events 4 7    # full details of events 4 and 7')
  .example('better-playwriter recorder events -r 2 --type action   # actions of recording 2')
  .example('better-playwriter recorder events --errors              # why steps failed')
  .action(async (eventIds, options) => {
    const recordingId = options.recording
    // When defaulting to the latest recording while several recordings are
    // active concurrently, "latest" is ambiguous: warn on stderr (stdout must
    // stay clean jsonl). Best-effort: relay may not be reachable.
    if (!recordingId) {
      const active = await (async () => {
        try {
          const serverUrl = await getServerUrl(options.host)
          const response = await fetch(`${serverUrl}/recorder/status`, {
            headers: buildAuthHeaders({ token: options.token, host: options.host }),
            signal: AbortSignal.timeout(2000),
          })
          const { recordings } = (await response.json()) as { recordings: Array<{ recordingId: string }> }
          return recordings
        } catch {
          return []
        }
      })()
      if (active.length > 1) {
        console.error(
          `Warning: ${active.length} recordings are active (ids ${active.map((r) => r.recordingId).join(', ')}). Showing the latest one; pass a recording id to choose.`,
        )
      }
    }
    const content: string = await (async () => {
      // Local relay: read the jsonl straight from disk. Remote relay: the file
      // lives on the relay's machine, fetch it over HTTP.
      if (!options.host && !readEnv('HOST')) {
        const { recordingFilePath, latestRecordingId } = await import('./action-recorder.js')
        // No id → latest recording, mirroring `recorder stop` defaulting
        const resolvedId = recordingId ? String(recordingId) : latestRecordingId()
        if (!resolvedId) {
          console.error(`No recordings found. Start one with 'better-playwriter recorder start'.`)
          process.exit(1)
        }
        const filePath = recordingFilePath(resolvedId)
        if (!fs.existsSync(filePath)) {
          console.error(`Recording ${resolvedId} not found at ${filePath}`)
          process.exit(1)
        }
        return fs.readFileSync(filePath, 'utf-8')
      }
      const serverUrl = await getServerUrl(options.host)
      const response = await fetch(`${serverUrl}/recorder/events/${recordingId ?? 'latest'}`, {
        headers: buildAuthHeaders({ token: options.token, host: options.host }),
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) {
        console.error(`Error: ${response.status} ${await response.text()}`)
        process.exit(1)
      }
      return await response.text()
    })()
    const { projectThinEvent, parseRecording, isProblemEvent, collapseRepeatedNetwork } = await import('./action-recorder.js')
    const invalidIds = (eventIds || []).filter((id) => !/^\d+$/.test(String(id)))
    if (invalidIds.length > 0) {
      console.error(`Invalid event ids: ${invalidIds.join(', ')}. Event ids are the numeric 'id' field from the timeline.`)
      process.exit(1)
    }
    const exclude = (() => {
      if (!options.exclude) {
        return null
      }
      try {
        return new RegExp(String(options.exclude), 'i')
      } catch (error: any) {
        console.error(`Invalid --exclude regex: ${error.message}`)
        process.exit(1)
      }
    })()
    const requestedIds = new Set((eventIds || []).map((id) => Number(id)))
    const events = parseRecording(content)
    if (requestedIds.size > 0) {
      for (const event of events) {
        if (event.id !== undefined && requestedIds.has(Number(event.id))) {
          console.log(JSON.stringify(event))
        }
      }
      return
    }
    const selected = events.filter((event) => {
      if (options.type && event.type !== options.type) {
        return false
      }
      if (options.errors && !isProblemEvent(event)) {
        return false
      }
      return !(exclude && event.type === 'network' && exclude.test(String(event.url)))
    })
    if (options.full) {
      for (const event of selected) {
        console.log(JSON.stringify(event))
      }
      return
    }
    for (const event of collapseRepeatedNetwork(selected)) {
      console.log(JSON.stringify(projectThinEvent(event)))
    }
  })

cli
  .command(
    'recorder frame <eventId>',
    'Print the path of the screencast frame closest to an event, to see the screen at that moment. Local relay only.',
  )
  .option('-r, --recording <id>', 'Recording ID (defaults to the latest recording)')
  .option('--offset <ms>', z.number().default(0).describe('Milliseconds after the event. Use 1000 to see the result of a click'))
  .example('better-playwriter recorder frame 42              # screen when event 42 happened')
  .example('better-playwriter recorder frame 42 --offset 1500 # screen 1.5s later')
  .action(async (eventId, options) => {
    const { recordingFilePath, latestRecordingId, parseRecording, closestFrameFile } = await import('./action-recorder.js')
    const resolvedId = options.recording ? String(options.recording) : latestRecordingId()
    if (!resolvedId) {
      console.error(`No recordings found. Start one with 'better-playwriter recorder start'.`)
      process.exit(1)
    }
    const filePath = recordingFilePath(resolvedId)
    if (!fs.existsSync(filePath)) {
      console.error(`Recording ${resolvedId} not found at ${filePath}`)
      process.exit(1)
    }
    const events = parseRecording(fs.readFileSync(filePath, 'utf-8'))
    const event = events.find((item) => Number(item.id) === Number(eventId))
    if (!event || typeof event.ms !== 'number') {
      console.error(`Event ${eventId} not found in recording ${resolvedId}`)
      process.exit(1)
    }
    const framesDir = events.find((item) => item.type === 'recording-started')?.framesDir
    if (typeof framesDir !== 'string' || !fs.existsSync(framesDir)) {
      console.error(`Recording ${resolvedId} has no frames folder`)
      process.exit(1)
    }
    const frame = closestFrameFile({ frameFiles: fs.readdirSync(framesDir), ms: event.ms + Number(options.offset) })
    if (!frame) {
      console.error(`Recording ${resolvedId} has no frames`)
      process.exit(1)
    }
    console.log(path.join(framesDir, frame))
  })

cli
  .command('recorder status', 'List active recordings')
  .option('--host <host>', 'Remote relay server host')
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (options) => {
    const serverUrl = await getServerUrl(options.host)
    try {
      const response = await fetch(`${serverUrl}/recorder/status`, {
        headers: buildAuthHeaders({ token: options.token, host: options.host }),
        signal: AbortSignal.timeout(5000),
      })
      const { recordings } = (await response.json()) as {
        recordings: Array<{
          recordingId: string
          sessionId: string
          startedAt: number
          eventCount: number
          filePath: string
          pageUrls?: string[]
          lastUrl?: string
        }>
      }
      if (recordings.length === 0) {
        console.log('No active recordings')
        return
      }
      for (const recording of recordings) {
        const uptime = Math.round((Date.now() - recording.startedAt) / 1000)
        const urls = recording.pageUrls?.length ? recording.pageUrls.join(', ') : recording.lastUrl || '(no pages)'
        console.log(`Recording ${recording.recordingId} (session ${recording.sessionId}): ${recording.eventCount} events, running ${uptime}s`)
        console.log(`  ${urls}`)
        console.log(`  ${recording.filePath}`)
      }
    } catch (error: any) {
      console.error(`Error: ${error.message}`)
      process.exit(1)
    }
  })

cli
  .command(
    'serve',
    `Start the relay server on this machine (must be the same host where Chrome is running). Remote clients (Docker, other machines) connect via BETTER_PLAYWRITER_HOST and BETTER_PLAYWRITER_TOKEN. Use --host 0.0.0.0 for Docker, LAN, or internet access (requires --token).`,
  )
  .option('--host [host]', z.string().default('0.0.0.0').describe('Host to bind to (use "0.0.0.0" for Docker or remote access)'))
  .option('--token <token>', 'Authentication token, required unless --host is a loopback address like 127.0.0.1 (or use BETTER_PLAYWRITER_TOKEN env var)')
  .option('--replace', 'Kill existing server if running')
  .action(async (options) => {
    const token = resolveDaemonRelayToken({ port: RELAY_PORT, host: options.host, explicitToken: options.token })
    // Any non-loopback bind is reachable from the network, and non-browser clients
    // can send `Host: localhost`, so only the token protects it.
    const isLoopbackHost = options.host === 'localhost' || options.host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(options.host)
    if (!isLoopbackHost && !token) {
      console.error(`Error: Authentication token is required when binding to a non-loopback host (${options.host}).`)
      console.error('Provide --token <token> or set BETTER_PLAYWRITER_TOKEN environment variable.')
      process.exit(1)
    }

    // Expose the token to in-process callers (screen-recording.ts, etc.) so
    // they can attach Authorization: Bearer ... when calling the relay's own
    // privileged endpoints. Required because we no longer bypass auth for
    // loopback — see commit history for the tunnel-agent threat model.
    if (token) {
      process.env.BETTER_PLAYWRITER_TOKEN = token
    }

    // Check if a server is already running on the port (covers IPv4, IPv6 ::1, and non-relay holders)
    const listeningPids = await getListeningPidsForPort({ port: RELAY_PORT }).catch(() => [] as number[])
    const isPortInUse = listeningPids.length > 0 || (await getRelayInfo(RELAY_PORT)) !== null

    if (isPortInUse) {
      if (!options.replace) {
        console.log(`Better Playwriter server is already running on port ${RELAY_PORT}`)
        console.log('Tip: Use --replace to replace the existing server and start a new one.')
        process.exit(0)
      }

      console.log(`Stopping existing server on port ${RELAY_PORT}...`)
      await stopRelayServer({ port: RELAY_PORT, logger: console })
    }

    // Lazy-load heavy dependencies only when serve command is used
    const { createFileLogger } = await import('./create-logger.js')
    const { startPlayWriterCDPRelayServer, defaultSessionCounterPath } = await import('./cdp-relay.js')
    const { installProcessGuard } = await import('./process-guard.js')

    const logger = createFileLogger()

    process.title = 'better-playwriter-serve'

    const { daemonDiagnostics } = await import('./local-diagnostics.js')
    const diagnostics = daemonDiagnostics(RELAY_PORT)
    installProcessGuard({ logger, onFault: () => diagnostics?.record('relay.fault', 'failed') })

    const SHUTDOWN_TIMEOUT_MS = 5000
    let shuttingDown = false
    let server: Awaited<ReturnType<typeof startPlayWriterCDPRelayServer>> | undefined

    const shutdown = async (message: string) => {
      if (shuttingDown) {
        return
      }
      shuttingDown = true
      console.log(message)
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled([server?.close(), diagnostics?.flush(), logger.flush()]),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)
            timeout.unref()
          }),
        ])
      } finally {
        if (timeout) {
          clearTimeout(timeout)
        }
      }
      process.exit(0)
    }

    server = await startPlayWriterCDPRelayServer({
      port: RELAY_PORT,
      host: options.host,
      token,
      logger,
      diagnostics: diagnostics?.record,
      sessionCounterFile: defaultSessionCounterPath(RELAY_PORT),
      onDrained: () => shutdown('\nA newer Better Playwriter CLI replaced this relay. Shutting down...'),
    })

    console.log('Better Playwriter CDP relay server started')
    console.log(`  Host: ${options.host}`)
    console.log(`  Port: ${RELAY_PORT}`)
    console.log(`  Token: ${token ? '(configured)' : '(none)'}`)
    console.log(`  Logs: ${logger.logFilePath}`)
    console.log(`  CDP Logs: ${LOG_CDP_FILE_PATH}`)
    console.log('')
    console.log(`CDP endpoint: http://${options.host}:${RELAY_PORT}${token ? '?token=<token>' : ''}`)
    console.log('')
    console.log('Press Ctrl+C to stop.')

    process.on('SIGINT', () => {
      void shutdown('\nShutting down...')
    })

    process.on('SIGTERM', () => {
      void shutdown('\nShutting down...')
    })
  })

cli
  .command('browser open [url]', 'Open or activate a tab in a verified macOS Chrome profile')
  .option('--profile <name>', z.string().describe('Exact name shown in Chrome'))
  .action(async (url, options) => {
    try {
      const { openLocalChromeProfile } = await import('./profile-identify.js')
      const result = await openLocalChromeProfile({ profile: options.profile ?? '', url })
      console.log(result === 'reused' ? 'Existing tab activated.' : 'Tab opened.')
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Could not open the Chrome tab.')
      process.exitCode = 1
    }
  })

cli
  .command('browser identify [key]', 'Identify local Chrome profiles using macOS Accessibility')
  .action(async (key) => {
    if (process.platform !== 'darwin') throw new Error('Automatic profile identification requires macOS. Use a browser key from browser list.')
    const { options } = await discoverBrowserOptions({ relay: {}, extensionWaitMs: BROWSER_LIST_EXTENSION_WAIT_MS, logger: console, identifyProfiles: false })
    const candidates = options.filter((option) => option.type === 'extension' && option.key.startsWith('install:Chrome:') && (!key || option.key === key))
    if (!candidates.length) throw new Error('No matching local Chrome extension is connected.')
    const { identifyLocalChromeProfile } = await import('./profile-identify.js')
    for (const option of candidates) {
      try {
        const name = await identifyLocalChromeProfile(option.key)
        console.log(`${option.key}: ${name || 'unknown (window or Accessibility unavailable)'}`)
      } catch (error) {
        console.error(`${option.key}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  })

cli
  .command('browser list', 'List all available browsers: extension-connected and direct CDP on port 9222')
  .option('--host <host>', z.string().describe('Remote relay server host'))
  .option('--token <token>', 'Authentication token (or use BETTER_PLAYWRITER_TOKEN env var)')
  .action(async (options) => {
    const { options: allOptions, warnings } = await discoverBrowserOptions({
      relay: { host: options.host, token: options.token },
      extensionWaitMs: BROWSER_LIST_EXTENSION_WAIT_MS,
      logger: console,
    })
    for (const warning of warnings) {
      console.error(pc.dim(warning))
    }

    if (allOptions.length === 0) {
      console.log('No browsers detected.\n')
      console.log('  Extension: click the Better Playwriter icon on a tab to connect')
      console.log('  Direct:    open chrome://inspect/#remote-debugging in Chrome')
      console.log('  Headless:  run `better-playwriter browser install` then `--browser headless`')
      return
    }

    console.log(formatBrowserTable(allOptions))
    console.log('')

    const hasDirectInstances = allOptions.some((opt) => {
      return opt.type === 'direct'
    })
    if (hasDirectInstances) {
      console.log(pc.dim('Connect with: better-playwriter session new --direct'))
      console.log(pc.dim('Chrome may ask to approve the debugging connection.'))
    } else {
      console.log(pc.dim('Use with: better-playwriter session new [--browser <key-or-name>]'))
    }
  })

cli
  .command('serve restart', 'Restart the local relay daemon. Refuses while agents run executes')
  .hidden()
  .option('--force', 'Restart even while executes run. They are aborted')
  .action(async (options) => {
    const relay = await getRelayInfo()
    if (relay?.activeExecutes && !options.force) {
      console.error(
        `The relay is running ${relay.activeExecutes} execute(s) for agents. Run again when they finish, or pass --force to abort them.`,
      )
      process.exit(1)
    }
    try {
      await stopRelayServer({ logger: console, drainTimeoutMs: options.force ? 0 : undefined })
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
    await ensureRelayServer({ logger: console })
  })

cli
  .command('diagnostics', 'Summarize recent local tool timings, extension connections and errors')
  .option('--hours <hours>', 'Look back this many hours (default 24)')
  .option('--json', 'Print the report as JSON')
  .action(async (options) => {
    const { readLocalDiagnostics } = await import('./local-diagnostics.js')
    const report = readLocalDiagnostics(RELAY_PORT, Number(options.hours ?? 24))
    if (options.json) { console.log(JSON.stringify(report)); return }
    console.log(`Local relay ${report.port}, last ${report.hours}h: ${report.events} events, ${report.dropped} dropped, ${report.invalidLines} unreadable lines`)
    for (const row of report.rows) {
      const source = [row.instance, row.version].filter(Boolean).join(' ')
      const outcomes = Object.entries(row.outcomes).map(([name, count]) => `${name}=${count}`).join(' ')
      const timing = row.timed ? `p50=${row.p50Ms}ms p95=${row.p95Ms}ms max=${row.maxMs}ms` : ''
      console.log([row.op, source, outcomes, timing].filter(Boolean).join('  '))
    }
    for (const group of report.executeTimeouts) {
      const requestedTimeout = group.requestedTimeoutBucket ?? 'unknown'
      const action = group.action ? `  action=${group.action}` : ''
      console.log(`execute timeout  stage=${group.terminalStage}  requestedTimeout=${requestedTimeout}  count=${group.count}${action}`)
    }
    for (const group of report.extensionCommandErrors) {
      console.log(`extension command  command=${group.command}  code=${group.code}  outcome=${group.outcome}  count=${group.count}`)
    }
    for (const event of report.recentProblems) {
      console.log([
        new Date(event.at).toISOString(), event.op, event.outcome, event.instance,
        event.terminalStage && `stage=${event.terminalStage}`,
        event.requestedTimeoutBucket && `requestedTimeout=${event.requestedTimeoutBucket}`,
        event.action && `action=${event.action}`,
        event.command && `command=${event.command}`,
        event.code !== undefined && `code=${event.code}`,
      ].filter(Boolean).join(' '))
    }
  })

cli.command('logfile', 'Print the path to the relay server log file').action(() => {
  console.log(`relay: ${LOG_FILE_PATH}`)
  console.log(`relay (previous run): ${LOG_FILE_PATH}.1`)
  console.log(`cdp: ${LOG_CDP_FILE_PATH}`)
})

cli
  .command('skill', 'Print core agent instructions or a topic reference')
  .option('--ref <topic>', z.enum(skillReferenceNames).optional().describe(`Print one topic: ${skillReferenceNames.join(', ')}`))
  .option('--section <words>', z.string().optional().describe('With --ref, print only the part whose title contains these words'))
  .action(({ ref, section }) => {
    const sourceDir = path.join(__dirname, '..', 'src')
    const skillPath = ref ? path.join(sourceDir, 'skill-references', `${ref}.md`) : path.join(sourceDir, 'skill.md')
    const text = fs.readFileSync(skillPath, 'utf-8')
    if (!section) {
      process.stdout.write(text)
      return
    }
    const part = skillSection(text, section)
    process.stdout.write(part.text)
    if (!part.found) process.exitCode = 1
  })

cli.help()
cli.completions()
cli.version(VERSION)
cli.on('command:*', () => {
  process.stderr.write('Run "better-playwriter --help" for usage information.\n')
})

if (process.argv.length === 3 && ['-v', '--version'].includes(process.argv[2])) {
  console.log(`${COMMAND_NAME}/${VERSION}`)
} else {
  printTelemetryNoticeOnce()
  await cli.parse()
}
