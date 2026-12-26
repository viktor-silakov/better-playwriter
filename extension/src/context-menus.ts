import dedent from 'string-dedent'
const js = dedent
import type { CancelExecutionMessage } from 'better-playwriter/src/execution-protocol'
import type { TabAssignmentChoice } from 'better-playwriter/src/protocol'
import { buildRemoteControlPrompt } from 'better-playwriter/src/remote-control'
// Bippy: React fiber introspection library, used for "Copy React Source Path" context menu.
// Built by playwriter/scripts/build-client-bundles.ts, exposes globalThis.__bippy
import bippyBundleCode from '../../playwriter/dist/bippy.js?raw'
import { getExecutionBadge } from './icons'
import { copyTextInOffscreenDocument } from './offscreen-client'
import { logger, store } from './runtime-state'

export type ContextMenusDeps = {
  isRemoteActive: () => boolean
  getRemoteTunnelInfo: () => { url: string; tunnelId: string } | null
  isLocalRelayOpen: () => boolean
  sendToLocalRelay: (message: any) => void
  connectTab: (tabId: number) => Promise<void>
  stopRemoteControl: () => boolean
}

let deps: ContextMenusDeps = {
  isRemoteActive: () => false,
  getRemoteTunnelInfo: () => null,
  isLocalRelayOpen: () => false,
  sendToLocalRelay: () => {},
  connectTab: async () => {},
  stopRemoteControl: () => false,
}

export function configureContextMenus(nextDeps: ContextMenusDeps): void {
  deps = nextDeps
}

// ============================================================================
// Menus. Record skill and Share browser start only from the in-page toolbar
// (toolbar/toolbar.ts); the menus add element actions and sharing shortcuts:
//
//   page right-click (Better Playwriter submenu)
//   ├─ Copy Better Playwriter Locator for this element
//   ├─ Copy React Component Source Path (file:line)   (only on connected tabs)
//   ├─ ───────────                 ┐
//   │                              │   icon right-click (contexts: ['action'])
//   ├─ Copy remote agent prompt …  │ only while sharing ──> same items
//   ├─ Copy remote id …            │
//   └─ Stop sharing …              ┘
//
// Sounds play in the offscreen document (service workers have no Web Audio):
// `success` after every clipboard copy.
//
// The action menu allows at most 6 top-level items
// (chrome.contextMenus.ACTION_MENU_TOP_LEVEL_LIMIT).
// Chrome has no per-item menu icons (Firefox menus.create has `icons`).
// Chrome only shows the extension icon next to the Better Playwriter submenu.
// ============================================================================

export const MENU = {
  pinElement: 'playwriter-pin-element',
  copyReactSource: 'playwriter-copy-react-source',
  separator: 'playwriter-separator',
  copyRemotePrompt: 'playwriter-copy-remote-prompt',
  copyRemoteId: 'playwriter-copy-remote-id',
  stopSharing: 'playwriter-stop-sharing',
  stopAgent: 'playwriter-stop-agent',
  assignTab: 'playwriter-assign-tab',
  releaseTab: 'playwriter-release-tab',
} as const

export const ASSIGN_TAB_ITEM_PREFIX = 'playwriter-assign-tab:'
export let tabAssignments = new Map<string, string>()
export const pendingTabAssignments = new Set<string>()
let resetAssignmentRequestsOnSnapshot = false
export let assignmentChoices: TabAssignmentChoice[] = []
let currentAssignmentMenuIds: string[] = []
let assignmentMenuUpdate = Promise.resolve()

export function getTabAssignments(): Map<string, string> {
  return tabAssignments
}

export function setTabAssignments(next: Map<string, string>): void {
  tabAssignments = next
}

export function requestAssignmentResetOnSnapshot(): void {
  resetAssignmentRequestsOnSnapshot = true
}

export function applyTabAssignmentSnapshot({
  choices,
  assignments,
}: {
  choices: TabAssignmentChoice[]
  assignments: Array<{ targetId: string; sessionId: string }>
}): void {
  tabAssignments = new Map(assignments.map(({ targetId, sessionId }) => [targetId, sessionId]))
  if (resetAssignmentRequestsOnSnapshot) {
    pendingTabAssignments.clear()
    resetAssignmentRequestsOnSnapshot = false
  }
  setTabAssignmentChoices(choices)
}

const PAGE_MENU_CONTEXTS: chrome.contextMenus.CreateProperties['contexts'] = [
  'page',
  'frame',
  'selection',
  'link',
  'editable',
  'image',
  'video',
  'audio',
]

// Icon menu items also show on page right-click, so they are easier to find.
const SHARED_MENU_CONTEXTS: chrome.contextMenus.CreateProperties['contexts'] = ['action', ...PAGE_MENU_CONTEXTS]

// Menus survive service-worker restarts, so recreate them from scratch.
// Updates wait for this, or they fail with "Cannot find menu item".
export const menusReady: Promise<void> = chrome.contextMenus.removeAll().then(() => {
  chrome.contextMenus.create({
    id: MENU.pinElement,
    title: 'Copy Better Playwriter Locator for this element',
    contexts: PAGE_MENU_CONTEXTS,
  })
  chrome.contextMenus.create({
    id: MENU.copyReactSource,
    title: 'Copy React Component Source Path (file:line)',
    contexts: PAGE_MENU_CONTEXTS,
    visible: false,
  })
  // Page-only separator, so it does not count toward the action menu limit.
  chrome.contextMenus.create({
    id: MENU.separator,
    type: 'separator',
    contexts: PAGE_MENU_CONTEXTS,
    visible: false,
  })
  chrome.contextMenus.create({
    id: MENU.copyRemotePrompt,
    title: 'Copy remote agent prompt (paste it in your agent)',
    contexts: SHARED_MENU_CONTEXTS,
    visible: false,
  })
  chrome.contextMenus.create({
    id: MENU.copyRemoteId,
    title: 'Copy remote id (secret, gives full browser access)',
    contexts: SHARED_MENU_CONTEXTS,
    visible: false,
  })
  chrome.contextMenus.create({
    id: MENU.stopSharing,
    title: 'Stop sharing and revoke remote agent access',
    contexts: SHARED_MENU_CONTEXTS,
    visible: false,
  })
  chrome.contextMenus.create({
    id: MENU.stopAgent,
    title: 'Stop agent: cancel the current run',
    contexts: ['action'],
    visible: false,
  })
  chrome.contextMenus.create({
    id: MENU.assignTab,
    title: 'Assign tab to session',
    contexts: ['action'],
    visible: false,
  })
  chrome.contextMenus.create({
    id: MENU.releaseTab,
    parentId: MENU.assignTab,
    title: 'Release to all local sessions',
    contexts: ['action'],
  })
})

export function setTabAssignmentChoices(choices: TabAssignmentChoice[]): void {
  assignmentChoices = choices
  assignmentMenuUpdate = assignmentMenuUpdate.then(async () => {
    await menusReady
    await Promise.all(currentAssignmentMenuIds.map((id) => chrome.contextMenus.remove(id).catch(() => {})))
    currentAssignmentMenuIds = assignmentChoices.map(({ sessionId, label }) => {
      const id = ASSIGN_TAB_ITEM_PREFIX + sessionId
      chrome.contextMenus.create({ id, parentId: MENU.assignTab, title: label, contexts: ['action'] })
      return id
    })
    updateContextMenuVisibility()
  }).catch((error) => logger.debug('Could not update tab assignment menu:', error))
}

export function updateMenus(updates: Array<[string, Omit<chrome.contextMenus.CreateProperties, 'id'>]>): Promise<boolean> {
  return menusReady
    .then(async () => {
      await Promise.all(
        updates.map(([id, properties]) => {
          return chrome.contextMenus.update(id, properties)
        }),
      )
      return true
    })
    .catch((error: Error) => {
      logger.debug('Could not update menus:', error.message)
      return false
    })
}

let lastMenuVisibility = ''

export function updateContextMenuVisibility(): void {
  const { currentTabId, tabs } = store.getState()
  const activeTab = currentTabId === undefined ? undefined : tabs.get(currentTabId)
  const isConnected = activeTab?.state === 'connected'
  const updates: Parameters<typeof updateMenus>[0] = [
    [MENU.copyReactSource, { visible: isConnected }],
    [MENU.stopAgent, { visible: currentTabId !== undefined && Boolean(getExecutionBadge(currentTabId)) }],
    [MENU.assignTab, { visible: isConnected && !activeTab?.groupKey && !deps.isRemoteActive() &&
      deps.isLocalRelayOpen() && assignmentChoices.length > 0 }],
    [MENU.releaseTab, { enabled: Boolean(activeTab?.targetId && tabAssignments.has(activeTab.targetId)) }],
  ]
  // Called on every store change. Skip the four Chrome calls when nothing visible changed.
  const serialized = JSON.stringify(updates)
  if (serialized === lastMenuVisibility) {
    return
  }
  lastMenuVisibility = serialized
  void updateMenus(updates).then((applied) => {
    if (!applied && lastMenuVisibility === serialized) lastMenuVisibility = ''
  })
}

export function updateSharingMenus(): void {
  const sharing = deps.isRemoteActive()
  void updateMenus([
    [MENU.separator, { visible: sharing }],
    [MENU.copyRemotePrompt, { visible: sharing }],
    [MENU.copyRemoteId, { visible: sharing }],
    [MENU.stopSharing, { visible: sharing }],
  ])
  updateContextMenuVisibility()
}

// Toast in the tab's isolated world: the toolbar toast on attached tabs, else the
// content-script.ts toast. Best-effort: restricted pages (chrome://, Web Store)
// cannot run scripts.
export async function toastTab(tabId: number, message: string): Promise<void> {
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content-script.js'] })
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: (text: string) => {
        ;(window.__playwriterToolbarShowToast ?? window.__playwriterShowToast)?.(text)
      },
      args: [message],
    })
  } catch (error) {
    logger.debug('Could not show toast in tab:', tabId, (error as Error).message)
  }
}

// Tags the element under the last right-click with a random marker attribute, so
// MAIN-world code can find it. Returns null when the content script missed the
// right-click (page loaded before the extension was installed or updated).
export async function markContextMenuTarget(tabId: number): Promise<string | null> {
  const markerBytes = new Uint8Array(16)
  crypto.getRandomValues(markerBytes)
  const marker = Array.from(markerBytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: 'ISOLATED',
    func: (value: string) => {
      const target = window.__playwriterContextTarget
      if (!target?.isConnected) {
        return false
      }
      target.setAttribute('data-playwriter-pin-target', value)
      return true
    },
    args: [marker],
  })
  return result?.result ? marker : null
}

// Assigns the marked element to globalThis.playwriterPinnedElemN in the MAIN world.
// No debugger needed, so this works on tabs that are not attached yet.
// The toolbar draws its own outlines (persistent on shift-click), so it passes flash: false.
export async function pinMarkedElement(options: { tabId: number; marker: string; flash: boolean }): Promise<number | null> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: options.tabId, frameIds: [0] },
    world: 'MAIN',
    func: (marker: string, flash: boolean) => {
      const selector = `[data-playwriter-pin-target="${marker}"]`
      const find = (root: Document | ShadowRoot): Element | null => {
        const hit = root.querySelector(selector)
        if (hit) {
          return hit
        }
        for (const element of root.querySelectorAll('*')) {
          const inner = element.shadowRoot ? find(element.shadowRoot) : null
          if (inner) {
            return inner
          }
        }
        return null
      }
      const target = find(document)
      if (!target) {
        return null
      }
      target.removeAttribute('data-playwriter-pin-target')
      const rawPrev = window.__playwriterPinCount
      const prev =
        typeof rawPrev === 'number' &&
        Number.isSafeInteger(rawPrev) &&
        rawPrev >= 0 &&
        rawPrev < Number.MAX_SAFE_INTEGER
          ? rawPrev
          : 0
      const pinNumber = prev + 1
      window.__playwriterPinCount = pinNumber
      window[`playwriterPinnedElem${pinNumber}`] = target
      const style = (target as HTMLElement).style
      if (flash && style) {
        const prevOutline = style.outline
        const prevOffset = style.outlineOffset
        style.outline = '2px solid #22c55e'
        style.outlineOffset = '2px'
        setTimeout(() => {
          style.outline = prevOutline
          style.outlineOffset = prevOffset
        }, 350)
      }
      return pinNumber
    },
    args: [options.marker, options.flash],
  })
  const pin = result?.result
  return typeof pin === 'number' && Number.isSafeInteger(pin) && pin > 0 ? pin : null
}

// Right-click "Copy Better Playwriter Locator" works on any tab: pin the element, copy
// the inspect command, and attach the tab so the agent can run that command.
export async function copyElementLocator(options: { info: chrome.contextMenus.OnClickData; tab: chrome.tabs.Tab }): Promise<void> {
  const { info, tab } = options
  if (!tab.id) {
    return
  }
  const tabId = tab.id
  // inspectPinnedElement reads globals of the top frame only.
  if (info.frameId) {
    await toastTab(tabId, 'Iframes are not supported')
    return
  }
  const marker = await markContextMenuTarget(tabId)
  if (!marker) {
    await toastTab(tabId, 'Reload the page and try again')
    return
  }
  const pinNumber = await pinMarkedElement({ tabId, marker, flash: true })
  if (!pinNumber) {
    await toastTab(tabId, 'Could not pin element')
    return
  }
  const tabState = store.getState().tabs.get(tabId)?.state
  if (tabState !== 'connected' && tabState !== 'connecting') {
    // Not awaited: without a running relay the tab waits in 'connecting'.
    void deps.connectTab(tabId)
  }
  const code = buildPinnedElementInspectionCode({ pinName: `playwriterPinnedElem${pinNumber}`, url: tab.url || '' })
  await copyTextInOffscreenDocument("better-playwriter -e '" + code + "'")
  await toastTab(tabId, 'Copied locator')
}

export async function copyRemoteText(options: { tabId: number; kind: 'prompt' | 'id' }): Promise<void> {
  const runtime = deps.getRemoteTunnelInfo()
  if (!runtime) {
    await toastTab(options.tabId, 'Remote control is not active')
    return
  }
  const text = options.kind === 'prompt' ? buildRemoteControlPrompt({ id: runtime.url }) : runtime.tunnelId
  try {
    await copyTextInOffscreenDocument(text)
    await toastTab(options.tabId, options.kind === 'prompt' ? 'Copied prompt' : 'Copied id')
  } catch (error) {
    logger.error('Remote control copy failed:', error)
    await toastTab(options.tabId, `Copy failed: ${(error as Error).message}`)
  }
}

export function buildPinnedElementInspectionCode(options: { pinName: string; url: string }): string {
  const match = /^playwriterPinnedElem([1-9]\d*)$/.exec(options.pinName)
  const pinNumber = match ? Number(match[1]) : Number.NaN
  if (!Number.isSafeInteger(pinNumber) || pinNumber <= 0) {
    throw new Error(`Invalid pinned element name: ${options.pinName}`)
  }
  const URL_LIT = JSON.stringify(options.url).replace(/'/g, '\\u0027')
  return `inspectPinnedElement(${URL_LIT},"globalThis.playwriterPinnedElem${pinNumber}")`
}

export async function runMenuAction(info: chrome.contextMenus.OnClickData, tab: chrome.tabs.Tab): Promise<void> {
  if (!tab.id) {
    return
  }
  const tabId = tab.id
  try {
    const item = String(info.menuItemId)
    if (item === MENU.releaseTab || item.startsWith(ASSIGN_TAB_ITEM_PREFIX)) {
      const target = store.getState().tabs.get(tabId)
      if (deps.isRemoteActive() || !target?.targetId || target.groupKey || !deps.isLocalRelayOpen()) {
        return await toastTab(tabId, 'Connect this tab to your local relay first')
      }
      const sessionId = item === MENU.releaseTab ? null : item.slice(ASSIGN_TAB_ITEM_PREFIX.length)
      if (pendingTabAssignments.has(target.targetId)) return
      pendingTabAssignments.add(target.targetId)
      deps.sendToLocalRelay({ method: 'assignLocalTab', params: { targetId: target.targetId, sessionId } })
      return
    }
    switch (info.menuItemId) {
      case MENU.pinElement:
        return await copyElementLocator({ info, tab })
      case MENU.copyReactSource:
        return await copyReactSource({ info, tab })
      case MENU.copyRemotePrompt:
        return await copyRemoteText({ tabId, kind: 'prompt' })
      case MENU.copyRemoteId:
        return await copyRemoteText({ tabId, kind: 'id' })
      case MENU.stopSharing:
        deps.stopRemoteControl()
        return await toastTab(tabId, 'Sharing stopped')
      case MENU.stopAgent: {
        const activity = getExecutionBadge(tabId)
        if (!activity) return
        deps.sendToLocalRelay({
          method: 'cancelExecution',
          params: { targetId: activity.targetId, executionId: activity.badge.executionId },
        } satisfies CancelExecutionMessage)
        return await toastTab(tabId, 'Stop requested')
      }
    }
  } catch (error) {
    logger.error('Menu action failed:', info.menuItemId, error)
    await toastTab(tabId, `Failed: ${(error as Error).message}`)
  }
}

// Tests cannot click native Chrome menus, so they call the same handler directly.
export async function runMenuItemForActiveTab(menuItemId: string): Promise<void> {
  let [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' })
  if (!tab) {
    ;[tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  }
  if (!tab) {
    throw new Error('No active tab')
  }
  await runMenuAction({ menuItemId, frameId: 0, editable: false, pageUrl: tab.url || '' }, tab)
}

export async function copyReactSource(options: { info: chrome.contextMenus.OnClickData; tab: chrome.tabs.Tab }): Promise<void> {
  const { info, tab } = options
  if (!tab.id || store.getState().tabs.get(tab.id)?.state !== 'connected') {
    return
  }
  const tabId = tab.id
  const debuggee = { tabId }
  if (info.frameId) {
    await toastTab(tabId, 'Iframes are not supported')
    return
  }
  const marker = await markContextMenuTarget(tabId)
  const pinNumber = marker ? await pinMarkedElement({ tabId, marker, flash: true }) : null
  if (!pinNumber) {
    await toastTab(tabId, 'Reload the page and try again')
    return
  }
  const elementExpression = `window.playwriterPinnedElem${pinNumber}`

  // Inject bippy (React fiber introspection) if not already present.
  // bippy exposes globalThis.__bippy with methods to walk the React fiber tree
  // and resolve source file locations from React DevTools metadata.
  const hasBippy = (await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', {
    expression: '!!globalThis.__bippy',
    returnByValue: true,
  })) as { result?: { value?: boolean } }
  if (!hasBippy.result?.value) {
    await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', { expression: bippyBundleCode })
  }

  // Walk from the right-clicked DOM element up through React fiber tree to find
  // the nearest composite component with source location info. Uses bippy's
  // getSource() first (direct __source prop from JSX transform), then falls back
  // to getOwnerStack() for production builds with source maps.
  const jsResolveSource = js`
    (async () => {
      const el = ${elementExpression};
      if (!el) return JSON.stringify({ error: 'Pinned element not found' });

      const bippy = globalThis.__bippy;
      if (!bippy) return JSON.stringify({ error: 'bippy not loaded' });

      // bippy.normalizeFileName strips "/app-pages-browser/" but not the parenthesized
      // form "/(app-pages-browser)/" that Next.js webpack actually uses. This regex
      // strips all Next.js webpack layer prefixes: (app-pages-browser), (ssr), (rsc),
      // (action-browser), (pages-dir-browser), (pages-dir-edge), (pages-dir-node).
      // Also strips leading "./" that often follows the layer prefix.
      const cleanFileName = (name) => {
        let f = bippy.normalizeFileName(name);
        f = f.replace(/^\/?\\([-\\w]+\\)\\//, '');
        f = f.replace(/^\\.[\\/]/, '');
        return f;
      };

      let fiber;
      try { fiber = bippy.getFiberFromHostInstance(el); } catch {}
      if (!fiber) return JSON.stringify({ error: 'No React fiber found. Is this a React app?' });

      // Walk up to find nearest composite fiber with source info
      let current = fiber;
      for (let i = 0; i < 50 && current; i++) {
        try {
          if (bippy.isCompositeFiber(current)) {
            const source = await bippy.getSource(current);
            if (source && source.fileName && bippy.isSourceFile(source.fileName)) {
              return JSON.stringify({
                fileName: cleanFileName(source.fileName),
                lineNumber: source.lineNumber || null,
                columnNumber: source.columnNumber || null,
                componentName: source.functionName || bippy.getDisplayName(current.type) || null,
              });
            }
            // Try owner stack as fallback for this fiber
            const ownerStack = await bippy.getOwnerStack(current);
            for (const frame of ownerStack) {
              if (frame.fileName && bippy.isSourceFile(frame.fileName)) {
                return JSON.stringify({
                  fileName: cleanFileName(frame.fileName),
                  lineNumber: frame.lineNumber || null,
                  columnNumber: frame.columnNumber || null,
                  componentName: frame.functionName || bippy.getDisplayName(current.type) || null,
                });
              }
            }
          }
        } catch {}
        current = current.return;
      }
      return JSON.stringify({ error: 'No React source location found. Is this a dev build with source maps?' });
    })()
  `
  const sourceResult = (await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', {
    expression: jsResolveSource,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value?: string }; exceptionDetails?: { text: string } }
  if (sourceResult.exceptionDetails) {
    throw new Error('Could not resolve React source', { cause: new Error(sourceResult.exceptionDetails.text) })
  }

  const parsed = JSON.parse(sourceResult.result?.value || '{}')
  if (!parsed.fileName) {
    logger.debug('React source not found:', parsed.error)
    await toastTab(tabId, parsed.error || 'No React source found')
    return
  }

  // "path/to/file.tsx:42", or "path/to/file.tsx" without a line
  const clipboardText: string = parsed.lineNumber ? `${parsed.fileName}:${parsed.lineNumber}` : parsed.fileName
  await copyTextInOffscreenDocument(clipboardText)
  await toastTab(tabId, 'Copied source path')
  logger.debug('Copied React source path:', clipboardText, 'component:', parsed.componentName)
}
