import type { TabGroupColor } from '../protocol.js'
import type { CdpConfig, ExecutorLogger, ExecutorOptions, SessionInfo, SessionMetadata } from './types.js'

export interface ManagedExecutor {
  isHeadlessMode(): boolean
  idleMs(): number
  dispose(): Promise<void>
  getSessionInfo({ id }: { id: string }): SessionInfo
}

export interface GetExecutorOptions {
  sessionId: string
  cwd?: string
  sessionMetadata?: SessionMetadata
  /** Override cdpConfig for this session (e.g. direct CDP connection) */
  cdpConfig?: CdpConfig
  /** Tab group title new tabs of this session join (extension mode only) */
  tabGroup?: string
  /** Explicit tab group color (extension mode only) */
  tabGroupColor?: TabGroupColor
  /** Connect with Patchright instead of Playwright */
  patchright?: boolean
}

/**
 * Session manager for multiple executors, keyed by session ID.
 * Parameterized by createExecutor so this module stays decoupled from PlaywrightExecutor.
 */
export class BaseExecutorManager<T extends ManagedExecutor> {
  private executors = new Map<string, T>()
  private cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig)
  private logger: ExecutorLogger
  private createExecutor: (options: ExecutorOptions) => T

  constructor(options: {
    cdpConfig: CdpConfig | ((sessionId: string) => CdpConfig)
    logger?: ExecutorLogger
    createExecutor: (options: ExecutorOptions) => T
  }) {
    this.cdpConfig = options.cdpConfig
    this.logger = options.logger || { log: console.log, error: console.error }
    this.createExecutor = options.createExecutor
  }

  getExecutor(options: GetExecutorOptions): T {
    const { sessionId, cwd, sessionMetadata } = options
    let executor = this.executors.get(sessionId)
    if (!executor) {
      const cdpConfig = (() => {
        // Per-session override takes priority (used for direct CDP sessions)
        if (options.cdpConfig) {
          return options.cdpConfig
        }
        const baseConfig: CdpConfig = {
          ...(typeof this.cdpConfig === 'function' ? this.cdpConfig(sessionId) : this.cdpConfig),
          sessionId,
          tabGroup: options.tabGroup || undefined,
          tabGroupColor: options.tabGroupColor || undefined,
        }
        if (sessionMetadata?.extensionId) {
          return { ...baseConfig, extensionId: sessionMetadata.extensionId }
        }
        return baseConfig
      })()
      executor = this.createExecutor({
        cdpConfig,
        sessionMetadata,
        logger: this.logger,
        cwd,
        patchright: options.patchright,
      })
      this.executors.set(sessionId, executor)
    }
    return executor
  }

  async deleteExecutor(sessionId: string): Promise<boolean> {
    const executor = this.executors.get(sessionId)
    if (!executor) {
      return false
    }
    this.executors.delete(sessionId)
    await executor.dispose()
    return true
  }

  /** Delete headless sessions idle longer than idleTimeoutMs. The shared headless
   *  Chrome closes with the last headless session. Returns the deleted session IDs. */
  async deleteIdleHeadlessSessions({ idleTimeoutMs }: { idleTimeoutMs: number }): Promise<string[]> {
    const deleted: string[] = []
    for (const [sessionId, executor] of [...this.executors]) {
      // Re-check per session: deleting earlier ones awaits, and new executes may start meanwhile
      if (!executor.isHeadlessMode() || executor.idleMs() <= idleTimeoutMs) {
        continue
      }
      if (await this.deleteExecutor(sessionId)) {
        deleted.push(sessionId)
      }
    }
    return deleted
  }

  async disposeAll(): Promise<void> {
    const executors = [...this.executors.values()]
    this.executors.clear()
    await Promise.all(
      executors.map((executor) => {
        return executor.dispose()
      }),
    )
  }

  getSession(sessionId: string): T | null {
    return this.executors.get(sessionId) || null
  }

  listSessions(): SessionInfo[] {
    return [...this.executors.entries()].map(([id, executor]) => {
      return executor.getSessionInfo({ id })
    })
  }
}
