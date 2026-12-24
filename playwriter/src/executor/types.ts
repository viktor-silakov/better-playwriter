import type { Frame } from '@xmorse/playwright-core'
import type {
  DiagnosticRecorder,
  DiagnosticOutcome,
  ExecuteTerminalStage,
  BrowserAction,
} from '../local-diagnostics.js'
import type { ExecutionFailureOutcome } from '../execution-runs.js'
import type { TabGroupColor } from '../protocol.js'
import type { SnapshotFormat, SnapshotReference } from '../aria-snapshot.js'

export type { SnapshotFormat }

export class CodeExecutionTimeoutError extends Error {
  constructor(timeout: number) {
    super(
      `Code execution timed out after ${timeout}ms and was aborted: its running and later Playwright calls fail and \`signal\` is aborted. ` +
        `Check the page before retrying. A slow page needs a higher limit: --timeout <ms> on the CLI, the timeout argument in MCP.`,
    )
    this.name = 'CodeExecutionTimeoutError'
  }
}

export class ExecuteCancelledError extends Error {
  constructor() {
    super('Code execution was cancelled. Running and later Playwright calls fail. Check the page before retrying.')
    this.name = 'ExecuteCancelledError'
  }
}

export interface ExecuteScreenshot {
  path: string
  base64: string
  mimeType: 'image/png'
  snapshot: string
  labelCount: number
}

export type ExecutionDiagnostics = {
  record: DiagnosticRecorder
  failed(outcome: DiagnosticOutcome, terminalStage?: ExecuteTerminalStage, action?: BrowserAction): void
}

export interface ExecuteResult {
  text: string
  images: Array<{ data: string; mimeType: string }>
  screenshots: ExecuteScreenshot[]
  isError: boolean
  executionOutcome?: ExecutionFailureOutcome
}

export interface OutputEvent {
  id: number
  type: 'warning' | 'page-error'
  message: string
  /** Arrived while no call was running, so it belongs to a call that already returned. */
  late?: boolean
  /** A page error thrown while its page was still loading: the page's own start-up, not the agent's doing. */
  loading?: boolean
}

export interface OutputScope {
  cursor: number
}

export interface PageSnapshotReferences {
  byRef: Map<string, SnapshotReference>
  byFrame: Map<Frame, { documentId: string; ids: Map<number, string> }>
}

export interface ExecutorLogger {
  log(...args: any[]): void
  error(...args: any[]): void
}

export interface CdpConfig {
  host?: string
  port?: number
  token?: string
  extensionId?: string | null
  /** Direct CDP WebSocket URL — bypasses relay + extension, connects straight to Chrome */
  directCdpUrl?: string
  /** Launch a headless Chrome via chromium.launch() instead of connecting to an existing one.
   *  Uses direct Playwright browser management, no extension or relay CDP routing needed. */
  headless?: boolean
  /** CLI session id — sent as ?session= on the /cdp URL so the relay can map the client to its session */
  sessionId?: string
  /** Tab group title for this session (extension and remote-control modes) */
  tabGroup?: string
  /** Explicit tab group color (extension and remote-control modes) */
  tabGroupColor?: TabGroupColor
}

export interface SessionMetadata {
  extensionId: string | null
  browser: string | null
  profile: { email: string; id: string; label?: string } | null
}

export interface SessionInfo {
  id: string
  idleMs: number
  stateKeys: string[]
  extensionId: string | null
  browser: string | null
  profile: { email: string; id: string; label?: string } | null
  cwd: string | null
  /** Explicit tab group title, null when the mode supplies its default */
  tabGroup: string | null
  /** Explicit tab group color, null when derived from the title hash */
  tabGroupColor: TabGroupColor | null
  /** Connected with Patchright instead of Playwright */
  patchright: boolean
}

export interface ExecutorOptions {
  cdpConfig: CdpConfig
  sessionMetadata?: SessionMetadata
  logger?: ExecutorLogger
  /** Working directory for scoped fs access */
  cwd?: string
  /** Connect with Patchright instead of Playwright. The relay also humanizes this connection's input. */
  patchright?: boolean
}
