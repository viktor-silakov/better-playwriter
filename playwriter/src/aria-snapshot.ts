// Accessibility snapshot pipeline: build raw AX tree, filter to a
// tree (interactive-only, labels/contexts, wrapper hoisting, ignored
// indent preservation), then render lines and locators.
import type { Page, Locator, ElementHandle, Frame, FrameLocator } from '@xmorse/playwright-core'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Protocol } from 'devtools-protocol'
import { Sema } from 'async-sema'
import type { ICDPSession } from './cdp-session.js'
import { holdDomains } from './cdp-domains.js'
import { getCDPSessionForFrame, getCDPSessionForPage, PLAYWRITER_WORLD_NAME } from './cdp-session.js'
import { evaluateIsolated } from './playwright-import.js'
import type { SnapshotReference } from './snapshot-reference.js'
export { resolveSnapshotReference, type SnapshotReference } from './snapshot-reference.js'

// Import sharp at module level - resolves to null if not available
const sharpPromise = import('sharp')
  .then((m) => {
    return m.default
  })
  .catch(() => {
    return null
  })

// ============================================================================
// Snapshot Format Types
// ============================================================================

export type SnapshotFormat = 'raw'
export type SnapshotMode = 'interactive' | 'compact' | 'full'

export const DEFAULT_SNAPSHOT_FORMAT: SnapshotFormat = 'raw'

// ============================================================================
// A11y Client Code Loading
// ============================================================================

let a11yClientCode: string | null = null

function getA11yClientCode(): string {
  if (a11yClientCode) {
    return a11yClientCode
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const a11yClientPath = path.join(currentDir, '..', 'dist', 'a11y-client.js')
  a11yClientCode = fs.readFileSync(a11yClientPath, 'utf-8')
  return a11yClientCode
}

// Always inject: a page can keep a stale __a11y from an older playwriter version.
// Same round trip count as checking first, and the bundle is ~8 KB.
async function ensureA11yClient(page: Page): Promise<void> {
  await evaluateIsolated({ target: page, fn: getA11yClientCode() })
}

// ============================================================================
// Types
// ============================================================================

export interface AriaRef {
  role: string
  name: string
  ref: string
  shortRef: string
  backendNodeId?: Protocol.DOM.BackendNodeId
}

type AriaRefDraft = Omit<AriaRef, 'shortRef'> & { selector?: string }

export type AriaSnapshotNode = {
  role: string
  name: string
  locator?: string
  ref?: string
  shortRef?: string
  backendNodeId?: Protocol.DOM.BackendNodeId
  children: AriaSnapshotNode[]
}

export interface ScreenshotResult {
  path: string
  base64: string
  mimeType: 'image/png'
  snapshot: string
  labelCount: number
}

// ============================================================================
// Image Resize Utility
// ============================================================================

/**
 * LLM-optimal max dimension. Claude auto-resizes images larger than 1568px
 * on any edge, adding latency. Token cost: (width * height) / 750.
 */
export const LLM_MAX_DIMENSION = 1568

export interface ResizeImageOptions {
  /** Input: file path or Buffer */
  input: string | Buffer
  /** Max pixels on longest edge. Default 1568 (Claude-optimal).
   *  Ignored if explicit width/height provided. */
  maxDimension?: number
  /** Explicit target width in px (aspect ratio preserved unless both width+height set) */
  width?: number
  /** Explicit target height in px */
  height?: number
  /** How to fit when both width+height specified. Default 'inside' (preserve aspect ratio, no crop) */
  fit?: 'inside' | 'cover' | 'contain' | 'fill'
  /** JPEG quality 1-100. Default 80 */
  quality?: number
  /** Output format. Default 'jpeg'. Use 'png' for lossless output (e.g. Kitty Graphics). */
  format?: 'jpeg' | 'png'
  /** Output file path. Defaults to overwriting the input file (when input is a path) */
  output?: string
}

export interface ResizeImageResult {
  buffer: Buffer
  mimeType: 'image/png' | 'image/jpeg'
  /** Only set if output path was provided */
  path?: string
}

/**
 * Resize an image using sharp. Useful for shrinking screenshots before reading
 * them back into context so they consume fewer tokens.
 *
 * Default behavior (no width/height): fits within 1568×1568px, preserving
 * aspect ratio, never upscales. This is optimal for Claude vision.
 *
 * Explicit width/height: resizes to those dimensions using the fit strategy.
 */
export async function resizeImageForAgent(options: ResizeImageOptions): Promise<ResizeImageResult> {
  const sharp = await sharpPromise
  if (!sharp) {
    throw new Error('sharp is not installed — install it with: pnpm add sharp')
  }

  const inputBuffer = (() => {
    if (Buffer.isBuffer(options.input)) {
      return options.input
    }
    return fs.readFileSync(options.input)
  })()

  const quality = options.quality ?? 80
  const hasExplicitDimensions = options.width !== undefined || options.height !== undefined

  const fit = options.fit ?? 'inside'
  const resizeOpts = (() => {
    if (hasExplicitDimensions) {
      return {
        width: options.width,
        height: options.height,
        fit,
        withoutEnlargement: false,
      }
    }
    const max = options.maxDimension ?? LLM_MAX_DIMENSION
    return {
      width: max,
      height: max,
      fit,
      withoutEnlargement: true,
    }
  })()

  const fmt = options.format ?? 'png'
  const pipeline = sharp(inputBuffer).resize(resizeOpts)
  const buffer = await (fmt === 'png' ? pipeline.png() : pipeline.jpeg({ quality })).toBuffer()

  // Default: overwrite input file. When input is a Buffer, no file is written
  // unless output is explicitly set.
  const outputPath = (() => {
    if (options.output) {
      return options.output
    }
    if (typeof options.input === 'string') {
      return options.input
    }
    return undefined
  })()

  if (outputPath) {
    fs.writeFileSync(outputPath, buffer)
  }

  const mimeType: 'image/png' | 'image/jpeg' = fmt === 'png' ? 'image/png' : 'image/jpeg'
  return {
    buffer,
    mimeType,
    ...(outputPath ? { path: outputPath } : {}),
  }
}

export interface AriaSnapshotResult {
  snapshot: string
  tree: AriaSnapshotNode[]
  refs: AriaRef[]
  refToElement: Map<string, { role: string; name: string; shortRef: string }>
  refToSelector: Map<string, string>
  /**
   * Get a CSS selector for a ref. Use with page.locator().
   * For stable test IDs, returns [data-testid="..."] or [id="..."]
   * For fallback refs, returns a role-based selector.
   */
  getSelectorForRef: (ref: string) => string | null
  getRefsForLocators: (locators: Array<Locator | ElementHandle>) => Promise<Array<AriaRef | null>>
  getRefForLocator: (locator: Locator | ElementHandle) => Promise<AriaRef | null>
  getRefStringForLocator: (locator: Locator | ElementHandle) => Promise<string | null>
  /** Lines of page text an interactive snapshot left out (descriptions, prices, messages). */
  hiddenText?: number
  /** Snapshot mode actually rendered (may be 'compact' when autoCompactSmallPage triggers). */
  effectiveMode?: SnapshotMode
  /** True when any DOM node in the captured document has a closed shadow root. */
  hasClosedShadow?: boolean
  /** True when any non-Playwriter DOM node in the captured document has an open or closed shadow root. */
  hasShadowRoot?: boolean
}

type LabelBox = {
  x: number
  y: number
  width: number
  height: number
}

type AriaLabel = {
  ref: string
  role: string
  box: LabelBox
}

export function buildShortRefMap({ refs }: { refs: Array<{ ref: string }> }): Map<string, string> {
  const map = new Map<string, string>()
  refs.forEach((entry, index) => {
    map.set(entry.ref, `e${index + 1}`)
  })
  return map
}

// Roles that represent interactive elements
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'combobox',
  'searchbox',
  'checkbox',
  'radio',
  'slider',
  'spinbutton',
  'switch',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  // A list box (a select with multiple) is the control selectOption takes, not only its options.
  'listbox',
  'tab',
  'treeitem',
  'img',
  'video',
  'audio',
])

const LABEL_ROLES = new Set(['labeltext'])
const SIGNAL_ROLES = new Set(['alert', 'alertdialog', 'dialog', 'log', 'progressbar', 'status'])
const EMPTY_SIGNAL_ROLES = new Set(['alert', 'log', 'status'])
const CONTROL_CONTEXT_ROLES = new Set(['article', 'form', 'group', 'listbox', 'listitem', 'menu', 'radiogroup', 'region', 'row', 'section', 'tablist'])
/** Fields an agent fills: a nameless one is told by the text before it. */
const FIELD_HINT_ROLES = new Set(['textbox', 'combobox', 'searchbox', 'spinbutton', 'listbox', 'slider'])
/** Containers whose first text tells one apart from its siblings. */
const ROW_CONTEXT_ROLES = new Set(['article', 'listitem', 'region', 'row', 'section'])

const MAX_LABEL_POSITION_CONCURRENCY = 24
const BOX_MODEL_TIMEOUT_MS = 5000

const CONTEXT_ROLES = new Set([
  'navigation',
  'main',
  'contentinfo',
  'banner',
  'form',
  'section',
  'region',
  'list',
  'listitem',
  'table',
  'rowgroup',
  'row',
  'cell',
])

const SKIP_WRAPPER_ROLES = new Set(['generic', 'group', 'none', 'presentation'])

const TEST_ID_ATTRS = [
  'data-testid',
  'data-test-id',
  'data-test',
  'data-cy',
  'data-pw',
  'data-qa',
  'data-e2e',
  'data-automation-id',
]

type DomNodeInfo = {
  nodeId: Protocol.DOM.NodeId
  parentId?: Protocol.DOM.NodeId
  backendNodeId: Protocol.DOM.BackendNodeId
  nodeName: string
  attributes: Map<string, string>
  /** 'closed' on the root of a closed shadow tree: Playwright cannot look inside it. */
  shadowRootType?: string
}

function toAttributeMap(attributes?: string[]): Map<string, string> {
  const result = new Map<string, string>()
  if (!attributes) {
    return result
  }
  for (let i = 0; i < attributes.length; i += 2) {
    const name = attributes[i]
    const value = attributes[i + 1]
    if (name) {
      result.set(name, value ?? '')
    }
  }
  return result
}

function getStableRefFromAttributes(attributes: Map<string, string>): { value: string; attr: string } | null {
  // Test IDs first: they are explicitly placed by developers for automation
  // and more stable than id which is often auto-generated by frameworks
  for (const attr of TEST_ID_ATTRS) {
    const value = attributes.get(attr)
    if (value) {
      return { value, attr }
    }
  }
  const id = attributes.get('id')
  if (id) {
    return { value: id, attr: 'id' }
  }
  return null
}

function escapeLocatorValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildLocatorFromStable(stable: { value: string; attr: string }): string {
  const escaped = escapeLocatorValue(stable.value)
  return `[${stable.attr}="${escaped}"]`
}

function buildBaseLocator({
  role,
  name,
  stable,
  isPromotedContentEditable,
}: {
  role: string
  name: string
  stable: { value: string; attr: string } | null
  isPromotedContentEditable?: boolean
}): string {
  if (stable) {
    return buildLocatorFromStable(stable)
  }
  // For promoted contenteditable elements (bare <div contenteditable="true"> without
  // role="textbox"), use CSS attribute selector. Playwright's role=textbox selector
  // won't match these because Chrome doesn't assign an implicit textbox role to
  // contenteditable divs. Elements that already had role="textbox" use the normal
  // role-based locator since Playwright matches those correctly.
  if (isPromotedContentEditable) {
    return `[contenteditable="true"]`
  }
  const trimmedName = name.trim()
  if (trimmedName.length > 0) {
    const escapedName = escapeLocatorValue(trimmedName)
    return `role=${role}[name="${escapedName}"i]`
  }
  return `role=${role}`
}

function getAxValueString(value?: Protocol.Accessibility.AXValue): string {
  if (!value) {
    return ''
  }
  const raw = value.value
  if (typeof raw === 'string') {
    return raw
  }
  if (raw === undefined || raw === null) {
    return ''
  }
  return String(raw)
}

function getAxRole(node: Protocol.Accessibility.AXNode): string {
  const role = getAxValueString(node.role)
  return role.toLowerCase()
}

// Chrome reports an implicit level for every listitem, so only show it where it means something
const LEVEL_ROLES = new Set(['heading', 'treeitem'])
// Fields whose value is what the user typed or picked: the line shows it, so a check needs no extra read.
// A slider's value too: agents set one and could not see where it ended.
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'])

/** Element state in Playwright aria snapshot syntax, e.g. `[checked] [level=2]`. */
export function getAxState(node: Protocol.Accessibility.AXNode): string | undefined {
  const props = new Map((node.properties ?? []).map((p) => [p.name, getAxValueString(p.value)]))
  const parts: string[] = []
  const checked = props.get('checked')
  if (checked === 'true') parts.push('[checked]')
  if (checked === 'mixed') parts.push('[checked=mixed]')
  if (props.get('disabled') === 'true') parts.push('[disabled]')
  if (props.get('expanded') === 'true') parts.push('[expanded]')
  const level = props.get('level')
  if (level && LEVEL_ROLES.has(getAxRole(node))) parts.push(`[level=${level}]`)
  const pressed = props.get('pressed')
  if (pressed === 'true') parts.push('[pressed]')
  if (pressed === 'mixed') parts.push('[pressed=mixed]')
  if (props.get('selected') === 'true') parts.push('[selected]')
  // selectOption takes a list there, and a click replaces the selection unless a modifier key is held.
  if (props.get('multiselectable') === 'true') parts.push('[multiple]')
  // fill() on a read-only field waits for its whole timeout: say so on the line.
  if (props.get('readonly') === 'true' && VALUE_ROLES.has(getAxRole(node))) parts.push('[readonly]')
  const value = getAxValueString(node.value).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim()
  if (value && VALUE_ROLES.has(getAxRole(node)) && value !== getAxValueString(node.name).trim()) {
    parts.push(`[value=${JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value)}]`)
  }
  return parts.length > 0 ? parts.join(' ') : undefined
}

const domByNodeIdCache = new WeakMap<Map<number, DomNodeInfo>, Map<number, DomNodeInfo>>()
function domParent(dom: DomNodeInfo, domByBackendId: Map<number, DomNodeInfo> | undefined): DomNodeInfo | undefined {
  if (!domByBackendId || dom.parentId === undefined) return undefined
  let byId = domByNodeIdCache.get(domByBackendId)
  if (!byId) {
    byId = new Map([...domByBackendId.values()].map((info) => [info.nodeId as number, info]))
    domByNodeIdCache.set(domByBackendId, byId)
  }
  return byId.get(dom.parentId)
}

/** aria-current (the open item of a set) is not among Chrome's accessibility properties: read it from the DOM. */
function withCurrent(state: string | undefined, dom: DomNodeInfo | undefined, name = '', domByBackendId?: Map<number, DomNodeInfo>): string | undefined {
  const current = dom?.attributes.get('aria-current')
  // A field the page marked wrong after a submit: the reason a Next or Save button did nothing.
  const invalid = dom?.attributes.get('aria-invalid') === 'true' ? '[invalid]' : ''
  // Which way a column is sorted: agents clicked a header and could not tell which order they had.
  // A header's sort button stands for the header, which the snapshot leaves out: the mark sits on the header.
  let sort = dom?.attributes.get('aria-sort')
  for (let up = dom && /^(BUTTON|A|SPAN|DIV)$/.test(dom.nodeName) ? domParent(dom, domByBackendId) : undefined, level = 0; !sort && up && level < 2; up = domParent(up, domByBackendId), level++) {
    sort = up.attributes.get('aria-sort')
    if (/^(TH|TD)$/.test(up.nodeName) || /columnheader|rowheader/.test(up.attributes.get('role') ?? '')) break
  }
  const sorted = sort === 'ascending' || sort === 'descending' ? `[sort=${sort}]` : ''
  // The format a field expects ("MM/DD/YYYY") is often only its placeholder; a page clears a value it cannot read.
  const placeholder = dom && /^(INPUT|TEXTAREA)$/.test(dom.nodeName) && !/\[value=/.test(state ?? '') ? dom.attributes.get('placeholder')?.trim() : undefined
  const hint = placeholder && placeholder !== name && placeholder.length <= 40 ? `[placeholder=${JSON.stringify(placeholder)}]` : ''
  // A slider's range and step: agents read them with an extra call before setting a value.
  const isRange = dom?.nodeName === 'INPUT' && dom.attributes.get('type') === 'range'
  const low = isRange ? dom!.attributes.get('min') ?? '0' : dom?.attributes.get('aria-valuemin')
  const high = isRange ? dom!.attributes.get('max') ?? '100' : dom?.attributes.get('aria-valuemax')
  const step = isRange ? dom!.attributes.get('step') : undefined
  const range = low !== undefined && high !== undefined && (isRange || dom?.attributes.get('role') === 'slider') ? `[range=${low}–${high}${step && step !== '1' ? ` step ${step}` : ''}${isRange ? ", fill('n') sets it" : ''}]` : ''
  // A button that opens a list or menu: its options are not in the snapshot until it is open.
  const popup = dom?.attributes.get('aria-haspopup')
  const opens = popup && popup !== 'false' && dom?.attributes.get('aria-expanded') !== 'true' ? `[opens ${popup === 'true' ? 'menu' : popup}]` : ''
  // A combobox that is a text field with suggestions, not a <select>: selectOption fails on it.
  const typed = dom?.nodeName === 'INPUT' && (dom.attributes.get('role') === 'combobox' || dom.attributes.has('list')) ? '[text field: type, then click an option]' : ''
  const marks = [current && current !== 'false' ? '[current]' : '', invalid, sorted, hint, typed, range, opens].filter(Boolean).join(' ')
  if (!marks) return state
  return state ? `${state} ${marks}` : marks
}

export type SnapshotLine = {
  text: string
  ref?: string
  baseLocator?: string
  hasChildren?: boolean
  role?: string
  name?: string
  state?: string
  indent?: number
}

export type SnapshotNode = {
  role: string
  name: string
  /** e.g. `[checked] [disabled]`, from getAxState */
  state?: string
  baseLocator?: string
  ref?: string
  backendNodeId?: Protocol.DOM.BackendNodeId
  indentOffset?: number
  ignored?: boolean
  live?: boolean
  children: SnapshotNode[]
}

function buildSnapshotLine({
  role,
  name,
  state,
  baseLocator,
  indent,
  hasChildren,
}: {
  role: string
  name: string
  state?: string
  baseLocator?: string
  indent: number
  hasChildren: boolean
}): SnapshotLine {
  const prefix = '  '.repeat(indent)
  let text = `${prefix}- ${role}`
  // An icon font's private-use glyph shows as an empty name: leave it out.
  name = name.replace(/[\uE000-\uF8FF]/g, '').trim()
  if (name) {
    const escapedName = name.replace(/"/g, '\\"')
    text += ` "${escapedName}"`
  }
  if (state) {
    text += ` ${state}`
  }
  return { text, baseLocator, hasChildren, role, name, state, indent }
}

function buildTextLine(text: string, indent: number): SnapshotLine {
  const prefix = '  '.repeat(indent)
  const escaped = text.replace(/"/g, '\\"')
  return { text: `${prefix}- text: "${escaped}"` }
}

export function buildSnapshotLines(nodes: SnapshotNode[], indent = 0): SnapshotLine[] {
  return nodes.flatMap((node) => {
    const nodeIndent = indent + (node.indentOffset ?? 0)
    // An empty text node (a spacer, an icon font glyph) says nothing and made long pages longer.
    if (node.role === 'text' && !node.name.trim() && !node.children.length) return []
    const line =
      node.role === 'text'
        ? buildTextLine(node.name, nodeIndent)
        : buildSnapshotLine({
            role: node.role,
            name: node.name,
            state: node.state,
            baseLocator: node.baseLocator,
            indent: nodeIndent,
            hasChildren: node.children.length > 0,
          })
    line.ref = node.ref
    return [line, ...buildSnapshotLines(node.children, nodeIndent + 1)]
  })
}

function limitSnapshotTree(nodes: SnapshotNode[], compact: boolean, depth: number, ancestorName = ''): SnapshotNode[] {
  return nodes.flatMap((node): SnapshotNode[] => {
    if (compact && !node.name && !node.baseLocator && !CONTEXT_ROLES.has(node.role) && !SIGNAL_ROLES.has(node.role)) {
      return limitSnapshotTree(node.children, compact, depth, ancestorName)
    }
    // A chat message is named with its whole text, and so are the blocks inside it: the same sentences
    // three times over. A node whose name its named ancestor already contains gives way to its children.
    if (compact && node.name && !node.ref && !SIGNAL_ROLES.has(node.role) && ancestorName.includes(node.name)) {
      return depth === 0 ? [] : limitSnapshotTree(node.children, compact, depth, ancestorName)
    }
    const children = depth === 0 ? [] : limitSnapshotTree(node.children, compact, depth - 1, node.name || ancestorName)
    if (compact && node.name && !node.ref) {
      // A cell inside a cell inside a cell, all with one name: keep the innermost, which may be the control.
      const [only] = children
      if (children.length === 1 && only!.name === node.name) {
        return [only!]
      }
    }
    // Compact drops unnamed wrappers, so offsets that stood for skipped levels would leave children
    // indented deeper or shallower than their siblings. The tree itself gives the depth.
    return [{ ...node, ...(compact && { indentOffset: 0 }), children }]
  })
}

function shiftIndent(nodes: SnapshotNode[], offset: number): SnapshotNode[] {
  return nodes.map((node) => {
    return { ...node, indentOffset: (node.indentOffset ?? 0) + offset }
  })
}

export function buildRawSnapshotTree(options: {
  nodeId: Protocol.Accessibility.AXNodeId
  axById: Map<Protocol.Accessibility.AXNodeId, Protocol.Accessibility.AXNode>
  isNodeInScope: (node: Protocol.Accessibility.AXNode) => boolean
}): SnapshotNode | null {
  const node = options.axById.get(options.nodeId)
  if (!node) {
    return null
  }

  const role = getAxRole(node)
  const name = getAxValueString(node.name).trim()
  const live = node.properties?.some(({ name, value }) => name === 'live' && (value.value === 'polite' || value.value === 'assertive'))
  const children = (node.childIds ?? [])
    .map((childId) => {
      return buildRawSnapshotTree({
        nodeId: childId,
        axById: options.axById,
        isNodeInScope: options.isNodeInScope,
      })
    })
    .filter(isTruthy)

  const inScope = options.isNodeInScope(node) || children.length > 0
  if (!inScope) {
    return null
  }

  return {
    role,
    name,
    state: getAxState(node),
    backendNodeId: node.backendDOMNodeId,
    ignored: node.ignored,
    ...(live && { live }),
    children,
  }
}

/** Text lines in a tree: raw ones (Chrome's static text) or rendered ones. */
function countTextNodes(node: SnapshotNode, raw: boolean): number {
  // The text of a button or a link is its name, already on its line.
  if (raw && INTERACTIVE_ROLES.has(node.role)) return 0
  const own = (raw ? isTextRole(node.role) && node.name.trim().length > 1 : node.role === 'text') ? 1 : 0
  return own + node.children.reduce((sum, child) => sum + countTextNodes(child, raw), 0)
}

function isSymbol(text: string): boolean {
  return /^[^\p{L}\p{N}\s]{1,2}$/u.test(text.trim())
}
/** "$" + "29.99" is "$29.99", "29.99" + "€" is "29.99€", "(51)" + "Records Found" is "(51) Records Found"; a sentence stays apart. */
function joinTextPieces(first: string, second: string): string | undefined {
  const a = first.trim()
  const b = second.trim()
  if (isSymbol(a)) return /^\p{N}/u.test(b) ? `${a}${b}` : undefined
  if (isSymbol(b)) return /\p{N}$/u.test(a) ? `${a}${b}` : undefined
  if (a.length > 40 || b.length > 40 || /[.!?]$/.test(a)) return undefined
  // A bare number or a count in brackets is a word of the text next to it; so is a one- or two-letter word.
  const number = /^\(?[+-]?\d[\d.,]*\)?$/
  return number.test(a) || number.test(b) || a.length <= 2 || b.length <= 2 ? `${a} ${b}` : undefined
}

/**
 * One line for text the page split into pieces, such as "$" and "29.99": a search for /\$\d/ finds it then.
 * Only a short or letterless piece joins, so two sentences stay two lines.
 */
export function mergeAdjacentText(nodes: SnapshotNode[]): SnapshotNode[] {
  const merged: SnapshotNode[] = []
  for (const node of nodes) {
    const current = node.children.length ? { ...node, children: mergeAdjacentText(node.children) } : node
    const last = merged[merged.length - 1]
    const joined = last?.role === 'text' && current.role === 'text' && !last.children.length && !current.children.length ? joinTextPieces(last.name, current.name) : undefined
    if (joined !== undefined) {
      merged[merged.length - 1] = { ...last!, name: joined }
      continue
    }
    merged.push(current)
  }
  return merged
}

const OPTION_LIST_SHOWN = 4
const OPTION_LIST_MAX = 12

/** A select with a page of options: its first few and the selected ones, then a count. */
export function collapseLongOptionLists(nodes: SnapshotNode[]): SnapshotNode[] {
  return nodes.map((node) => {
    const options = node.children.filter((child) => child.role === 'option')
    if (options.length <= OPTION_LIST_MAX) {
      return node.children.length ? { ...node, children: collapseLongOptionLists(node.children) } : node
    }
    let shown = 0
    const children: SnapshotNode[] = []
    const last = options[options.length - 1]
    for (const child of node.children) {
      if (child.role !== 'option') {
        children.push(child)
      } else if (shown < OPTION_LIST_SHOWN || /\[selected\]/.test(child.state ?? '')) {
        shown += 1
        children.push(child)
      }
    }
    const hidden = options.length - shown - (children.includes(last!) ? 0 : 1)
    children.push({ role: 'text', name: `${hidden} more options; selectOption({ label }) picks one, or snapshot({ page, search: /words/ }) lists the ones you need`, children: [] })
    // The last one too: "the last option" is a common ask, and it shows where the list ends.
    if (!children.includes(last!)) children.push(last!)
    return { ...node, children }
  })
}

const EMPTY_NAMES = new Set<string>()

function mergeNameSets(results: Array<{ names: Set<string> }>): Set<string> {
  let largest: Set<string> | undefined
  let largestIdx = -1
  for (let i = 0; i < results.length; i++) {
    const set = results[i]!.names
    if (set.size > (largest?.size ?? 0)) {
      largest = set
      largestIdx = i
    }
  }
  if (!largest) {
    return new Set<string>()
  }
  for (let i = 0; i < results.length; i++) {
    if (i === largestIdx) continue
    for (const childName of results[i]!.names) {
      largest.add(childName)
    }
  }
  return largest
}

export function filterInteractiveSnapshotTree(options: {
  node: SnapshotNode
  ancestorNames: string[]
  labelContext: boolean
  includeSignals?: boolean
  signalContext?: boolean
  refFilter?: (entry: { role: string; name: string }) => boolean
  domByBackendId: Map<Protocol.DOM.BackendNodeId, DomNodeInfo>
  promotedContentEditableIds?: Set<Protocol.DOM.BackendNodeId>
  createRefForNode: (options: {
    backendNodeId?: Protocol.DOM.BackendNodeId
    role: string
    name: string
  }) => string | null
}): { nodes: SnapshotNode[]; names: Set<string> } {
  const role = options.node.role
  const name = options.node.name
  const hasName = name.length > 0
  const nextAncestors = hasName ? [...options.ancestorNames, name] : options.ancestorNames

  const isLabel = LABEL_ROLES.has(role)
  const skipNames = Boolean(options.includeSignals)
  const isSignal = options.includeSignals && (SIGNAL_ROLES.has(role) || options.node.live)
  const signalContext = options.signalContext || !!isSignal
  const nextLabelContext = options.labelContext || isLabel || signalContext

  const childResults = options.node.children.map((child) => {
    return filterInteractiveSnapshotTree({
      node: child,
      ancestorNames: nextAncestors,
      labelContext: nextLabelContext,
      includeSignals: options.includeSignals,
      signalContext,
      refFilter: options.refFilter,
      domByBackendId: options.domByBackendId,
      promotedContentEditableIds: options.promotedContentEditableIds,
      createRefForNode: options.createRefForNode,
    })
  })
  const childNodes = childResults.flatMap((result) => {
    return result.nodes
  })
  const childNames = skipNames ? EMPTY_NAMES : mergeNameSets(childResults)

  if (options.node.ignored) {
    return { nodes: options.includeSignals ? childNodes : shiftIndent(childNodes, 1), names: childNames }
  }

  if (isTextRole(role)) {
    if (!hasName) {
      return { nodes: childNodes, names: childNames }
    }
    if (!options.labelContext) {
      return { nodes: childNodes, names: childNames }
    }
    const isRedundantText = options.ancestorNames.some((ancestor) =>
      signalContext ? ancestor === name : ancestor.includes(name) || name.includes(ancestor),
    )
    if (isRedundantText) {
      return { nodes: childNodes, names: childNames }
    }
    if (!skipNames) {
      childNames.add(name)
    }
    const textNode: SnapshotNode = { role: 'text', name, children: [] }
    return { nodes: [textNode], names: childNames }
  }

  const hasChildren = childNodes.length > 0
  const nameToUse = !skipNames && hasName && (childNames.has(name) || isSubstringOfAny(name, childNames)) ? '' : name
  const hasNameToUse = nameToUse.length > 0
  const isWrapper = SKIP_WRAPPER_ROLES.has(role)
  const isInteractive = INTERACTIVE_ROLES.has(role)
  const isContext = CONTEXT_ROLES.has(role) && (!options.includeSignals || hasNameToUse || hasChildren)
  const passesRefFilter = !options.refFilter || options.refFilter({ role, name })
  const includeInteractive = isInteractive && passesRefFilter
  const shouldInclude = includeInteractive || isLabel || isSignal || isContext || hasChildren
  if (!shouldInclude) {
    return { nodes: childNodes, names: childNames }
  }

  if (!includeInteractive && !isLabel && !isSignal && !isContext) {
    if (!hasChildren) {
      return { nodes: [], names: childNames }
    }
    return { nodes: childNodes, names: childNames }
  }

  if (isWrapper && !hasNameToUse && !isSignal) {
    if (!hasChildren) {
      return { nodes: [], names: childNames }
    }
    return { nodes: childNodes, names: childNames }
  }

  // A live region with nothing in it right now. A bare progressbar or dialog still says something.
  if (isSignal && !includeInteractive && !hasNameToUse && !hasChildren && EMPTY_SIGNAL_ROLES.has(role)) {
    return { nodes: [], names: childNames }
  }

  let baseLocator: string | undefined
  let ref: string | null = null
  if (includeInteractive) {
    const domInfo = options.node.backendNodeId ? options.domByBackendId.get(options.node.backendNodeId) : undefined
    const stable = domInfo ? getStableRefFromAttributes(domInfo.attributes) : null
    const isPromoted =
      options.node.backendNodeId != null &&
      (options.promotedContentEditableIds?.has(options.node.backendNodeId) ?? false)
    baseLocator = buildBaseLocator({ role, name, stable, isPromotedContentEditable: isPromoted })
    ref = options.createRefForNode({ backendNodeId: options.node.backendNodeId, role, name })
  }

  const nodeEntry: SnapshotNode = {
    role: isSignal && !includeInteractive && !SIGNAL_ROLES.has(role) ? 'status' : role,
    name: nameToUse,
    state: withCurrent(options.node.state, options.node.backendNodeId ? options.domByBackendId.get(options.node.backendNodeId) : undefined, options.node.name, options.domByBackendId),
    baseLocator,
    ref: ref ?? undefined,
    backendNodeId: options.node.backendNodeId,
    children: childNodes,
  }
  if (!skipNames && hasNameToUse) {
    childNames.add(nameToUse)
  }
  return { nodes: [nodeEntry], names: childNames }
}

export function filterFullSnapshotTree(options: {
  node: SnapshotNode
  ancestorNames: string[]
  preserveSignals?: boolean
  signalContext?: boolean
  refFilter?: (entry: { role: string; name: string }) => boolean
  domByBackendId: Map<Protocol.DOM.BackendNodeId, DomNodeInfo>
  promotedContentEditableIds?: Set<Protocol.DOM.BackendNodeId>
  createRefForNode: (options: {
    backendNodeId?: Protocol.DOM.BackendNodeId
    role: string
    name: string
  }) => string | null
}): { nodes: SnapshotNode[]; names: Set<string> } {
  const role = options.node.role
  const name = options.node.name
  const hasName = name.length > 0
  const nextAncestors = hasName ? [...options.ancestorNames, name] : options.ancestorNames
  const skipNames = Boolean(options.preserveSignals)
  const isSignal = options.preserveSignals && (SIGNAL_ROLES.has(role) || options.node.live)
  const signalContext = options.signalContext || isSignal

  const childResults = options.node.children.map((child) => {
    return filterFullSnapshotTree({
      node: child,
      ancestorNames: nextAncestors,
      preserveSignals: options.preserveSignals,
      signalContext,
      refFilter: options.refFilter,
      domByBackendId: options.domByBackendId,
      promotedContentEditableIds: options.promotedContentEditableIds,
      createRefForNode: options.createRefForNode,
    })
  })
  const childNodes = childResults.flatMap((result) => {
    return result.nodes
  })
  const childNames = skipNames ? EMPTY_NAMES : mergeNameSets(childResults)

  if (options.node.ignored) {
    return { nodes: shiftIndent(childNodes, 1), names: childNames }
  }

  if (isTextRole(role)) {
    if (!hasName) {
      return { nodes: childNodes, names: childNames }
    }
    const isRedundantText = options.ancestorNames.some((ancestor) =>
      signalContext ? ancestor === name : ancestor.includes(name) || name.includes(ancestor),
    )
    if (isRedundantText) {
      return { nodes: childNodes, names: childNames }
    }
    if (!skipNames) {
      childNames.add(name)
    }
    const textNode: SnapshotNode = { role: 'text', name, children: [] }
    return { nodes: [textNode], names: childNames }
  }

  const hasChildren = childNodes.length > 0
  const nameToUse = !skipNames && hasName && (childNames.has(name) || isSubstringOfAny(name, childNames)) ? '' : name
  const hasNameToUse = nameToUse.length > 0
  const isWrapper = SKIP_WRAPPER_ROLES.has(role)
  const isInteractive = INTERACTIVE_ROLES.has(role)
  const passesRefFilter = !options.refFilter || options.refFilter({ role, name })
  const includeInteractive = isInteractive && passesRefFilter
  const shouldInclude = includeInteractive || isSignal || hasNameToUse || hasChildren
  if (!shouldInclude) {
    return { nodes: childNodes, names: childNames }
  }

  if (isWrapper && !hasNameToUse && !isSignal) {
    if (!hasChildren) {
      return { nodes: [], names: childNames }
    }
    return { nodes: childNodes, names: childNames }
  }

  let baseLocator: string | undefined
  let ref: string | null = null
  if (includeInteractive) {
    const domInfo = options.node.backendNodeId ? options.domByBackendId.get(options.node.backendNodeId) : undefined
    const stable = domInfo ? getStableRefFromAttributes(domInfo.attributes) : null
    const isPromoted =
      options.node.backendNodeId != null &&
      (options.promotedContentEditableIds?.has(options.node.backendNodeId) ?? false)
    baseLocator = buildBaseLocator({ role, name, stable, isPromotedContentEditable: isPromoted })
    ref = options.createRefForNode({ backendNodeId: options.node.backendNodeId, role, name })
  }

  const nodeEntry: SnapshotNode = {
    role: options.preserveSignals && options.node.live && !includeInteractive && !SIGNAL_ROLES.has(role) ? 'status' : role,
    name: nameToUse,
    state: withCurrent(options.node.state, options.node.backendNodeId ? options.domByBackendId.get(options.node.backendNodeId) : undefined, options.node.name, options.domByBackendId),
    baseLocator,
    ref: ref ?? undefined,
    backendNodeId: options.node.backendNodeId,
    children: childNodes,
  }
  if (!skipNames && hasNameToUse) {
    childNames.add(nameToUse)
  }
  return { nodes: [nodeEntry], names: childNames }
}

function buildLocatorLineText({ line, locator }: { line: SnapshotLine; locator: string }): string {
  const prefix = '  '.repeat(line.indent ?? 0)
  const role = line.role ?? ''
  const name = line.name ?? ''
  const escapedName = name.replace(/"/g, '\\"')

  const hasRoleInLocator = role ? locator.includes(role) : false
  const hasNameInLocator = name ? locator.includes(escapedName) : false

  const parts: string[] = []
  if (role && !hasRoleInLocator) {
    parts.push(role)
  }
  if (name && !hasNameInLocator) {
    parts.push(`"${escapedName}"`)
  }
  // State goes before the locator so the locator can still be copied as is
  if (line.state) {
    parts.push(line.state)
  }

  const base = parts.length > 0 ? `${prefix}- ${parts.join(' ')}` : `${prefix}-`
  return `${base} ${locator}`
}

function locatorIdentity(locator: string): string {
  return locator.startsWith('role=') ? locator.toUpperCase() : locator
}

function controlHints({
  refs,
  axById,
  axByBackendId,
  domByBackendId,
}: {
  refs: AriaRefDraft[]
  axById: Map<string, Protocol.Accessibility.AXNode>
  axByBackendId: Map<number, Protocol.Accessibility.AXNode>
  domByBackendId: Map<number, DomNodeInfo>
}): Map<string, string> {
  const names = new Map<string, number>()
  const identity = (ref: AriaRefDraft) => JSON.stringify([ref.role, ref.name])
  for (const ref of refs) {
    const key = identity(ref)
    names.set(key, (names.get(key) ?? 0) + 1)
  }
  function content(node: Protocol.Accessibility.AXNode, actionName: string, depth: number): string | undefined {
    // A list marker ("1.", "•") comes first in an ordered list item and says nothing about the item.
    if (depth === 0 || INTERACTIVE_ROLES.has(getAxRole(node)) || /^list ?marker$/i.test(getAxRole(node))) return
    const name = getAxValueString(node.name).trim()
    if (name && name !== actionName) return name
    for (const childId of node.childIds ?? []) {
      const child = axById.get(childId)
      const childName = child && content(child, actionName, depth - 1)
      if (childName) return childName
    }
  }
  const hints = new Map<string, string>()
  const clean = (text: string) => JSON.stringify(text.replace(/\s+/g, ' ').slice(0, 72))
  // The classes of an unnamed control and of the icon inside it, as the page wrote them: no list of icon libraries
  // or English words, so a page in any language and naming is told apart the same way.
  let childrenOf: Map<number, DomNodeInfo[]> | undefined
  const iconClass = (backendNodeId: number): string | undefined => {
    if (!childrenOf) {
      childrenOf = new Map()
      for (const info of domByBackendId.values()) {
        if (info.parentId === undefined) continue
        const list = childrenOf.get(info.parentId) ?? []
        list.push(info)
        childrenOf.set(info.parentId, list)
      }
    }
    const words: string[] = []
    const take = (info: DomNodeInfo | undefined, depth: number) => {
      if (!info || words.length >= 3) return
      // Two words of each element at most, three in all: a shared first word ("icon icon-trash", "icon
      // icon-pencil") must not make two different controls look the same.
      const own = (info.attributes.get('class') ?? '').split(/\s+/).filter((part) => /\p{L}/u.test(part) && part.length <= 40 && !words.includes(part))
      for (const word of own.slice(0, 2)) if (words.length < 3) words.push(word)
      const use = info.attributes.get('href') ?? info.attributes.get('xlink:href')
      if (info.nodeName.toLowerCase() === 'use' && use && words.length < 3) words.push(use.replace(/^.*#/, ''))
      if (depth > 0) for (const child of childrenOf!.get(info.nodeId as number) ?? []) take(child, depth - 1)
    }
    take(domByBackendId.get(backendNodeId), 3)
    return words.length ? words.join(' ') : undefined
  }
  /** The nearest text before (or after) a node, among the siblings of it and of its first few ancestors. */
  function textBefore(nodeId: string | undefined, after = false): string | undefined {
    let current = nodeId ? axById.get(nodeId) : undefined
    for (let level = 0; current && level < 3; level++) {
      const parent = current.parentId ? axById.get(current.parentId) : undefined
      const siblings = parent?.childIds ?? []
      const at = siblings.indexOf(current.nodeId)
      for (let index = after ? at + 1 : at - 1; after ? index < siblings.length : index >= 0; index += after ? 1 : -1) {
        const sibling = axById.get(siblings[index]!)
        if (!sibling) continue
        const role = getAxRole(sibling)
        if (INTERACTIVE_ROLES.has(role)) return undefined
        // A list marker ("•", "1.") of the next item is no label: "then \"•\"" split identical links into groups.
        const marker = (node: Protocol.Accessibility.AXNode | undefined) => /^list ?marker$/i.test(node ? getAxRole(node) : '')
        if (marker(sibling)) continue
        const text = getAxValueString(sibling.name).trim() || (sibling.childIds ?? []).filter((id) => !marker(axById.get(id))).map((id) => getAxValueString(axById.get(id)?.name).trim()).find(Boolean)
        if (text && /[\p{L}\p{N}]/u.test(text)) return text
      }
      current = parent
    }
    return undefined
  }
  // An icon font's glyph (a private-use character) is all the name some icon buttons have: it reads as no name.
  const blank = (name: string) => /^[\s\u200B-\u200D\uFEFF\uE000-\uF8FF]*$/.test(name)
  for (const ref of refs) {
    if (ref.backendNodeId === undefined || (ref.name && !blank(ref.name) && names.get(identity(ref)) === 1)) continue
    let ancestorId = axByBackendId.get(ref.backendNodeId)?.parentId
    let hint: string | undefined
    // A field without a name is told by the label text the page put before it.
    const before = !ref.name && FIELD_HINT_ROLES.has(ref.role) ? textBefore(axByBackendId.get(ref.backendNodeId)?.nodeId) : undefined
    if (before && before.length <= 60) {
      hint = `after ${clean(before)}`
      ancestorId = undefined
    }
    // An image link without text is told apart by where it goes.
    const href = ref.role === 'link' ? domByBackendId.get(ref.backendNodeId)?.attributes?.get('href') : undefined
    if (href && !ref.name && !href.startsWith('javascript:')) {
      // A card's image link: the product name is the text right after it.
      const next = textBefore(axByBackendId.get(ref.backendNodeId)?.nodeId, true)
      hint = `href ${clean(href)}${next && next.length <= 60 ? `, then ${clean(next)}` : ''}`
      ancestorId = undefined
    }
    while (ancestorId) {
      const ancestor = axById.get(ancestorId)
      if (!ancestor) break
      const tag = ancestor.backendDOMNodeId && domByBackendId.get(ancestor.backendDOMNodeId)?.nodeName
      const role = getAxRole(ancestor)
      if (CONTROL_CONTEXT_ROLES.has(role) || tag === 'ARTICLE' || tag === 'SECTION') {
        // A row or a card is told apart by its first text. The first text of a form or a group is the label
        // of its first field, which agents took for the control's own name: only their own name counts.
        const own = getAxValueString(ancestor.name).trim()
        const text = ROW_CONTEXT_ROLES.has(role) || tag === 'ARTICLE' || tag === 'SECTION' ? content(ancestor, ref.name, 4) : own && own !== ref.name ? own : undefined
        // A calendar week or a pager row starts with a bare number: "in row \"02\"" told agents nothing.
        if (text && !/^[\p{N}\p{P}\s]{1,3}$/u.test(text)) {
          // Says where the control is, in words that cannot pass for its name.
          // Only a row is named by its text: getByRole('listitem', { name }) with a list item's text finds nothing,
          // so other containers say the text is text (filter({ hasText })), not a name.
          const kind = CONTROL_CONTEXT_ROLES.has(role) ? role : String(tag).toLowerCase()
          hint = `in ${kind} ${role !== 'row' && text !== own ? 'with text ' : ''}${clean(text)}`
          break
        }
      }
      ancestorId = ancestor.parentId
    }
    if (!hint) {
      const attributes = domByBackendId.get(ref.backendNodeId)?.attributes
      const title = attributes?.get('title')
      const icon = attributes?.get('data-icon')
      const field = attributes?.get('name')
      const stable = attributes ? getStableRefFromAttributes(attributes) : null
      hint =
        title && title !== ref.name ? `title ${clean(title)}`
        : icon ? `icon ${clean(icon)}`
        : field ? `name=${clean(field)}`
        : href && href !== '#' && !href.startsWith('javascript:') ? `href ${clean(href)}`
        // The attribute by its own name: a data-testid value read as an id sent agents to locator('#…').
        : stable ? `${stable.attr}=${clean(stable.value)}`
        : undefined
    }
    // Icon-only buttons in one row share their row hint: the icon's class (bi-trash, icon-pencil) tells them apart.
    const icon = blank(ref.name) && /^(button|link|menuitem)$/.test(ref.role) ? iconClass(ref.backendNodeId) : undefined
    if (icon) hint = hint ? `${hint}, class ${clean(icon)}` : `class ${clean(icon)}`
    if (hint) hints.set(ref.ref, !blank(ref.name) ? hint : `no name, ${hint}`)
  }
  return hints
}

export function finalizeSnapshotOutput(
  lines: SnapshotLine[],
  nodes: SnapshotNode[],
  shortRefMap: Map<string, string>,
  references = new Map<string, string>(),
  hints = new Map<string, string>(),
  refOnly = new Set<string>(),
): { snapshot: string; tree: AriaSnapshotNode[] } {
  const locatorCounts = lines.reduce<Map<string, number>>((acc, line) => {
    if (!line.baseLocator) {
      return acc
    }
    const key = locatorIdentity(line.baseLocator)
    acc.set(key, (acc.get(key) ?? 0) + 1)
    return acc
  }, new Map<string, number>())

  const locatorIndices = new Map<string, number>()
  const locatorSequence = lines.reduce<string[]>((acc, line) => {
    if (!line.baseLocator) {
      return acc
    }
    const key = locatorIdentity(line.baseLocator)
    const count = locatorCounts.get(key) ?? 0
    const index = locatorIndices.get(key) ?? 0
    locatorIndices.set(key, index + 1)
    const locator = count > 1 ? `${line.baseLocator} >> nth=${index}` : line.baseLocator
    acc.push(locator)
    return acc
  }, [])

  let lineLocatorIndex = 0
  const snapshot = lines
    .map((line) => {
      let text = line.text
      if (line.baseLocator) {
        const locator = locatorSequence[lineLocatorIndex]
        lineLocatorIndex += 1
        const ref = line.ref ? references.get(line.ref) : undefined
        const hint = line.ref ? hints.get(line.ref) : undefined
        if (ref) {
          const role = line.role ?? ''
          const name = line.name ? ` ${JSON.stringify(line.name.replace(/\s+/g, ' '))}` : ''
          const state = line.state ? ` ${line.state}` : ''
          // Playwright gives this element no role, so getByRole would wait for nothing: say so on the line.
          const marker = line.ref && refOnly.has(line.ref) ? ' [use ref]' : ''
          text = `${'  '.repeat(line.indent ?? 0)}- ${role}${name}${state}${marker} @${ref}`
        } else {
          text = buildLocatorLineText({ line, locator })
        }
        if (hint) text += ` (${hint})`
      }
      if (line.hasChildren) {
        text += ':'
      }
      return text
    })
    .join('\n')

  let nodeLocatorIndex = 0
  const applyLocators = (items: SnapshotNode[]): AriaSnapshotNode[] => {
    return items.map((item) => {
      const locator = item.baseLocator ? locatorSequence[nodeLocatorIndex++] : undefined
      const children = applyLocators(item.children)
      return {
        role: item.role,
        name: item.name,
        locator,
        ref: item.ref,
        shortRef: item.ref ? (shortRefMap.get(item.ref) ?? item.ref) : undefined,
        backendNodeId: item.backendNodeId,
        children,
      }
    })
  }

  return { snapshot, tree: applyLocators(nodes) }
}

function buildDomIndex(nodes: Protocol.DOM.Node[]): {
  domById: Map<Protocol.DOM.NodeId, DomNodeInfo>
  domByBackendId: Map<Protocol.DOM.BackendNodeId, DomNodeInfo>
  childrenByParent: Map<Protocol.DOM.NodeId, Protocol.DOM.NodeId[]>
} {
  const domById = new Map<Protocol.DOM.NodeId, DomNodeInfo>()
  const domByBackendId = new Map<Protocol.DOM.BackendNodeId, DomNodeInfo>()
  const childrenByParent = new Map<Protocol.DOM.NodeId, Protocol.DOM.NodeId[]>()

  for (const node of nodes) {
    const info: DomNodeInfo = {
      nodeId: node.nodeId,
      parentId: node.parentId,
      backendNodeId: node.backendNodeId,
      nodeName: node.nodeName,
      attributes: toAttributeMap(node.attributes),
      shadowRootType: node.shadowRootType,
    }
    domById.set(node.nodeId, info)
    domByBackendId.set(node.backendNodeId, info)
    if (node.parentId) {
      if (!childrenByParent.has(node.parentId)) {
        childrenByParent.set(node.parentId, [])
      }
      childrenByParent.get(node.parentId)!.push(node.nodeId)
    }
  }

  return { domById, domByBackendId, childrenByParent }
}

function findScopeRootNodeId(
  nodes: Protocol.DOM.Node[],
  attrName: string,
  attrValue: string,
): Protocol.DOM.NodeId | null {
  for (const node of nodes) {
    if (!node.attributes) {
      continue
    }
    for (let i = 0; i < node.attributes.length; i += 2) {
      const name = node.attributes[i]
      const value = node.attributes[i + 1]
      if (name === attrName && value === attrValue) {
        return node.nodeId
      }
    }
  }
  return null
}

/** DOM.describeNode returns a nested subtree whose internal CDP node IDs are not always populated. */
function flattenDomSubtree(root: Protocol.DOM.Node): Protocol.DOM.Node[] {
  const nodes: Protocol.DOM.Node[] = []
  function visit(node: Protocol.DOM.Node, parentId?: number) {
    const nodeId = nodes.length + 1
    nodes.push({ ...node, nodeId, parentId })
    for (const child of node.children ?? []) visit(child, nodeId)
    for (const child of node.shadowRoots ?? []) visit(child, nodeId)
    for (const child of node.pseudoElements ?? []) visit(child, nodeId)
    if (node.contentDocument) visit(node.contentDocument, nodeId)
    if (node.templateContent) visit(node.templateContent, nodeId)
  }
  visit(root)
  return nodes
}

function findSnapshotScope(marker: string) {
  const pending = [document]
  while (pending.length) {
    const root = pending.pop()!
    const scoped = root.querySelector('[' + marker + ']')
    if (scoped) return scoped
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) pending.push(element.shadowRoot)
    }
  }
  return null
}

function includeClosedShadowRoots(nodes: Protocol.DOM.Node[]): Protocol.DOM.Node[] {
  // The flattened list leaves shadow roots out, but a host names its roots: keep the closed ones, which
  // Playwright cannot locate inside, so their controls can say "use ref".
  const closedRoots = nodes.flatMap((node) =>
    (node.shadowRoots ?? [])
      .filter((root) => root.shadowRootType === 'closed')
      .map(({ nodeId, backendNodeId, nodeType, nodeName, localName, nodeValue, shadowRootType }) => ({
        nodeId,
        backendNodeId,
        nodeType,
        nodeName,
        localName,
        nodeValue,
        shadowRootType,
      })),
  )
  return closedRoots.length ? [...nodes, ...closedRoots] : nodes
}

/**
 * Once Chrome has sent the document, a client with DOM enabled gets an event for every later change of
 * every node. A page that keeps changing sent hundreds of thousands of them, which timed out the
 * snapshot and disconnected the extension. So DOM is disabled right behind the request, without waiting
 * for the answer: Chrome runs both in order and no change is reported in between.
 */
async function getFlattenedDocument(session: ICDPSession): Promise<Protocol.DOM.Node[]> {
  const release = await holdDomains(session, ['DOM'])
  const document = session.send('DOM.getFlattenedDocument', { depth: -1, pierce: true })
  const released = release()
  try {
    const { nodes } = await document
    return includeClosedShadowRoots(nodes)
  } finally {
    await released
  }
}

/** Resolve the marked scope inside its renderer and transfer only its DOM subtree. */
async function getScopedDom(session: ICDPSession, marker: string, contextId?: number): Promise<Protocol.DOM.Node[] | undefined> {
  if (contextId === undefined) return
  try {
    const { result } = await session.send('Runtime.evaluate', {
      expression: `(${findSnapshotScope.toString()})(${JSON.stringify(marker)})`,
      contextId,
      objectGroup: marker,
      silent: true,
    })
    if (!result.objectId) return
    const { node } = await session.send('DOM.describeNode', { objectId: result.objectId, depth: -1, pierce: true })
    if (toAttributeMap(node.attributes).has(marker)) return flattenDomSubtree(node)
  } catch {
    // Fall back to locating the marker in the full DOM when a target cannot describe the subtree.
    return undefined
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup: marker }).catch(() => {})
  }
}

/** A scoped tree omits its document. Refs need the document ID to detect navigation. */
async function getScopedAxNodes(session: ICDPSession, root: Protocol.DOM.Node, frameId?: string) {
  try {
    const [{ nodes }, { node: document }] = await Promise.all([
      session.send('Accessibility.queryAXTree', { backendNodeId: root.backendNodeId }),
      session.send('Accessibility.getRootAXNode', frameId ? { frameId } : undefined),
    ])
    if (document.backendDOMNodeId && nodes.some((node) => node.backendDOMNodeId === root.backendNodeId)) {
      return [...nodes, document]
    }
  } catch {
    // Older targets can lack scoped AX queries. The full tree also handles a disappearing root.
  }
}

function buildBackendIdSet(
  rootNodeId: Protocol.DOM.NodeId,
  childrenByParent: Map<Protocol.DOM.NodeId, Protocol.DOM.NodeId[]>,
  domById: Map<Protocol.DOM.NodeId, DomNodeInfo>,
): Set<Protocol.DOM.BackendNodeId> {
  const result = new Set<Protocol.DOM.BackendNodeId>()
  const stack: Protocol.DOM.NodeId[] = [rootNodeId]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) {
      continue
    }
    const node = domById.get(current)
    if (node) {
      result.add(node.backendNodeId)
    }
    const children = childrenByParent.get(current)
    if (children && children.length > 0) {
      stack.push(...children)
    }
  }
  return result
}

function isTextRole(role: string): boolean {
  return role === 'statictext' || role === 'inlinetextbox'
}

// Per HTML spec, contenteditable is editable when the attribute is present
// with value "true", "" (empty string), or "plaintext-only". Bare attribute
// (no value) is also treated as empty string by the browser DOM parser.
function isContentEditable(value: string | undefined | null): boolean {
  if (value == null) {
    return false
  }
  const v = value.trim().toLowerCase()
  return v === '' || v === 'true' || v === 'plaintext-only'
}

function isSubstringOfAny(needle: string, haystack: Set<string>): boolean {
  for (const str of haystack) {
    if (str.includes(needle)) {
      return true
    }
  }
  return false
}

// ============================================================================
// Frame Resolution
// ============================================================================

/**
 * Resolve a FrameLocator to an actual Frame object. FrameLocator (returned by
 * locator.contentFrame()) is a scoping helper that doesn't have CDP methods like
 * frameId(). We need the real Frame from page.frames() for OOPIF session attachment.
 *
 * If a Frame is passed directly, it's returned as-is.
 * If a FrameLocator is passed, we find the matching Frame by locating the iframe
 * element and matching its src URL against page.frames().
 */
async function resolveFrame({ frame, page }: { frame?: Frame | FrameLocator; page: Page }): Promise<Frame | undefined> {
  if (!frame) {
    return undefined
  }
  // Frame has frameId(), FrameLocator does not
  if (typeof (frame as Frame).frameId === 'function') {
    return frame as Frame
  }
  // It's a FrameLocator — resolve to a Frame via the owner iframe element.
  // Use elementHandle().contentFrame() which returns the actual Frame object
  // directly from the <iframe> element, avoiding ambiguity when multiple
  // frames share the same origin (e.g. framer plugin iframes).
  const frameLocator = frame as FrameLocator
  const owner = frameLocator.owner()
  const handle = await owner.elementHandle()
  if (!handle) {
    throw new Error('Could not resolve FrameLocator to a Frame: iframe element not found')
  }
  const resolved = await handle.contentFrame().finally(() => handle.dispose())
  if (!resolved) {
    throw new Error('Could not resolve FrameLocator to a Frame: contentFrame() returned null')
  }
  return resolved
}

// ============================================================================
// Main Functions
// ============================================================================

/** Resolves after the next rendered frame. Runs in the page, so it must be self-contained. */
function waitForRenderedFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    const window = document.defaultView
    if (!window) {
      resolve()
      return
    }
    if (document.visibilityState !== 'visible') {
      document.documentElement.getBoundingClientRect()
      resolve()
      return
    }
    // Chrome does not render a frame that is out of view (a cross-origin iframe below the fold): its animation
    // frames never come. A forced layout is enough for the accessibility tree there.
    const timer = window.setTimeout(() => {
      document.documentElement.getBoundingClientRect()
      resolve()
    }, 150)
    window.requestAnimationFrame(() => {
      window.clearTimeout(timer)
      resolve()
    })
  })
}

/** Errors Chrome returns when the document changes between creating a world and evaluating in it. */
export const NAVIGATION_RACE_ERROR =
  /Cannot find context with specified id|Execution context was destroyed|Cannot find default execution context|Inspected target navigated or closed/i
const SNAPSHOT_WORLD_RETRY_MS = 5000

const snapshotWorldCache = new WeakMap<ICDPSession, Map<string, number>>()

function getCachedSnapshotWorld(session: ICDPSession, frameId: string): number | undefined {
  return snapshotWorldCache.get(session)?.get(frameId)
}

function setCachedSnapshotWorld(session: ICDPSession, frameId: string, contextId: number): void {
  let byFrame = snapshotWorldCache.get(session)
  if (!byFrame) {
    byFrame = new Map()
    snapshotWorldCache.set(session, byFrame)
  }
  byFrame.set(frameId, contextId)
}

function deleteCachedSnapshotWorld(session: ICDPSession, frameId: string): void {
  const byFrame = snapshotWorldCache.get(session)
  if (!byFrame) return
  byFrame.delete(frameId)
  if (byFrame.size === 0) snapshotWorldCache.delete(session)
}

async function waitForSnapshotWorld(session: ICDPSession, frame: Frame): Promise<number> {
  const frameId = frame.frameId()
  const deadline = Date.now() + SNAPSHOT_WORLD_RETRY_MS
  // A redirect right after goto() replaces the document under the snapshot. Take the world of the new one.
  while (true) {
    const cached = getCachedSnapshotWorld(session, frameId)
    let executionContextId = cached
    try {
      if (executionContextId === undefined) {
        const created = await session.send('Page.createIsolatedWorld', {
          frameId,
          worldName: PLAYWRITER_WORLD_NAME,
        })
        executionContextId = created.executionContextId
        setCachedSnapshotWorld(session, frameId, executionContextId)
      }
      const { exceptionDetails } = await session.send('Runtime.evaluate', {
        expression: `(${waitForRenderedFrame.toString()})()`,
        contextId: executionContextId,
        awaitPromise: true,
        returnByValue: true,
        silent: true,
      })
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text)
      return executionContextId
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!NAVIGATION_RACE_ERROR.test(message)) {
        throw error
      }
      deleteCachedSnapshotWorld(session, frameId)
      if (cached !== undefined) {
        // Stale cached world from a previous navigation: recreate immediately without waiting.
        continue
      }
      if (Date.now() >= deadline) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
}

/**
 * Get an accessibility snapshot with utilities to look up refs for elements.
 * Uses the browser accessibility tree (CDP) and maps nodes to DOM attributes.
 *
 * Refs are generated from stable test IDs when available (data-testid, data-test-id, etc.)
 * or fall back to e1, e2, e3...
 *
 * @param page - Playwright page
 * @param locator - Optional locator to scope the snapshot to a subtree
 * @param refFilter - Optional filter for which elements get refs
 *
 * @example
 * ```ts
 * const { snapshot, getSelectorForRef } = await getAriaSnapshot({ page })
 * // Snapshot shows locators like [id="submit-btn"] or role=button[name="Submit"]
 * const selector = getSelectorForRef('submit-btn')
 * await page.locator(selector).click()
 * ```
 */
export async function getAriaSnapshot({
  page,
  frame,
  locator,
  refFilter,
  interactiveOnly = false,
  mode,
  maxDepth,
  reference,
  cdp,
  collapseOptions = false,
  autoCompactSmallPage,
}: {
  /** Show a long list of options as its first few and a count: a page-long country list hides the fields after it. */
  collapseOptions?: boolean
  page: Page
  frame?: Frame | FrameLocator
  locator?: Locator
  refFilter?: (info: { role: string; name: string }) => boolean
  interactiveOnly?: boolean
  mode?: SnapshotMode
  maxDepth?: number
  reference?: (node: SnapshotReference) => string
  cdp?: ICDPSession
  /** When mode is 'interactive', switch to 'compact' in memory using the already-fetched tree if the page is small. */
  autoCompactSmallPage?: {
    maxControls: number
    maxTextLines: number
    minHiddenText: number
  }
}): Promise<AriaSnapshotResult> {
  const resolvedFrame = await resolveFrame({ frame, page })
  const scopeHandle = await locator?.elementHandle()
  const scopeAttr = 'data-pw-scope-' + crypto.randomUUID()
  let scopeApplied = false
  let hiddenText = 0
  let releaseDomains: Promise<() => Promise<void>> | undefined

  try {
    const scopeFrame = await scopeHandle?.ownerFrame()
    const captureFrame = resolvedFrame ?? scopeFrame ?? page.mainFrame()
    if ((scopeHandle && scopeFrame !== captureFrame) || captureFrame.page() !== page) {
      throw new Error('The snapshot locator and frame must belong to the same frame.')
    }
    const frameId = captureFrame !== page.mainFrame() ? captureFrame.frameId() : undefined
    const session = frameId ? await getCDPSessionForFrame(captureFrame) : cdp || (await getCDPSessionForPage({ page }))
    // Held only for the capture: left enabled, Chrome keeps the accessibility tree active
    releaseDomains = holdDomains(session, ['Accessibility'])
    const [, snapshotWorld] = await Promise.all([
      releaseDomains,
      // Blink refreshes its AX cache during rendering, after framework navigation changes the DOM.
      frameId && !scopeHandle
        ? evaluateIsolated({ target: captureFrame, fn: waitForRenderedFrame })
        : waitForSnapshotWorld(session, captureFrame),
    ])
    if (scopeHandle) {
      scopeApplied = await scopeHandle.evaluate((element, attribute) => {
        for (let current: typeof element | null = element; current; ) {
          if (current.matches('[data-playwriter-toolbar], [data-playwriter-overlay], #__playwriter_ghost_cursor__')) return false
          current = current.parentElement ?? (current.getRootNode() as { host?: typeof element }).host ?? null
        }
        element.setAttribute(attribute, '')
        return true
      }, scopeAttr)
      if (!scopeApplied) throw new Error('Better Playwriter UI is excluded from snapshots.')
    }

    const scopedDom = scopeApplied && typeof snapshotWorld === 'number'
      ? await getScopedDom(session, scopeAttr, snapshotWorld)
      : undefined
    // Querying a large subtree can cost Chrome more than exporting its existing AX tree.
    const scopedAx = scopedDom?.length && scopedDom.length <= 64
      ? await getScopedAxNodes(session, scopedDom[0], frameId)
      : undefined
    // Run AX tree and flattened DOM fetch in parallel, keeping DOM enabled only for getFlattenedDocument
    // so rapidly mutating pages do not flood CDP with DOM change events.
    const [axNodes, domNodes] = await Promise.all([
      scopedAx
        ? Promise.resolve(scopedAx)
        : session.send('Accessibility.getFullAXTree', frameId ? { frameId } : undefined).then(({ nodes }) => nodes),
      scopedDom ? Promise.resolve(scopedDom) : getFlattenedDocument(session),
    ])
    const { domById, domByBackendId, childrenByParent } = buildDomIndex(domNodes)

    let scopeRootNodeId: Protocol.DOM.NodeId | null = null
    let scopeRootBackendId: Protocol.DOM.BackendNodeId | null = null
    if (scopeApplied) {
      scopeRootNodeId = findScopeRootNodeId(domNodes, scopeAttr, '')
      if (scopeRootNodeId) {
        const scopeNode = domById.get(scopeRootNodeId)
        if (scopeNode) {
          scopeRootBackendId = scopeNode.backendNodeId
        }
      }
      if (!scopeRootBackendId) throw new Error('The snapshot scope changed while it was being captured. Try again.')
    }

    const allowedBackendIds = scopeRootNodeId ? buildBackendIdSet(scopeRootNodeId, childrenByParent, domById) : null
    // Playwriter's own toolbar, overlays and cursor are injected async, so they must never reach the snapshot
    const playwriterUiBackendIds = new Set(
      [...domById.values()]
        .filter(({ attributes }) => {
          return (
            attributes.has('data-playwriter-toolbar') ||
            attributes.has('data-playwriter-overlay') ||
            attributes.get('id') === '__playwriter_ghost_cursor__'
          )
        })
        .flatMap(({ nodeId }) => {
          return [...buildBackendIdSet(nodeId, childrenByParent, domById)]
        }),
    )
    // Ignore Playwriter's own shadow roots (in-page toolbar) when checking if the page uses shadow DOM.
    const hasClosedShadow = domNodes.some(
      (node) =>
        (node.shadowRoots ?? []).some((root) => root.shadowRootType === 'closed') &&
        !playwriterUiBackendIds.has(node.backendNodeId),
    )
    const hasShadowRoot = domNodes.some(
      (node) => (node.shadowRoots ?? []).length > 0 && !playwriterUiBackendIds.has(node.backendNodeId),
    )

    const axById = new Map<Protocol.Accessibility.AXNodeId, Protocol.Accessibility.AXNode>()
    for (const node of axNodes) {
      axById.set(node.nodeId, node)
      // Also drops AX children with no DOM node, like CSS generated text
      if (node.backendDOMNodeId && playwriterUiBackendIds.has(node.backendDOMNodeId)) {
        node.childIds = []
      }
    }

    // Chrome names a control by its text as CSS draws it ("BOOST" under text-transform: uppercase), Playwright by
    // the text in the DOM ("Boost"): show the name getByRole matches, or a role locator copied from the line misses.
    let rawById: Map<Protocol.DOM.NodeId, Protocol.DOM.Node> | undefined
    const domText = (nodeId: Protocol.DOM.NodeId, budget = { left: 300 }): string => {
      const node = rawById!.get(nodeId)
      if (!node || budget.left <= 0) return ''
      if (node.nodeType === 3) {
        budget.left -= node.nodeValue.length
        return node.nodeValue
      }
      if (node.nodeName === 'SCRIPT' || node.nodeName === 'STYLE') return ''
      return (childrenByParent.get(nodeId) ?? []).map((child) => domText(child, budget)).join('')
    }
    for (const node of axNodes) {
      const shown = node.name?.value
      if (typeof shown !== 'string' || !node.backendDOMNodeId || shown !== shown.toUpperCase() || shown === shown.toLowerCase()) continue
      const info = domByBackendId.get(node.backendDOMNodeId)
      if (!info) continue
      rawById ??= new Map(domNodes.map((raw) => [raw.nodeId, raw]))
      const text = domText(info.nodeId).replace(/\s+/g, ' ').trim()
      if (text && text !== shown && text.toUpperCase() === shown) node.name!.value = text
    }

    // Index AX nodes by backendDOMNodeId for O(1) lookups during promotion
    // and root finding (instead of repeated O(n) axNodes.find() calls)
    const axByBackendId = new Map<Protocol.DOM.BackendNodeId, Protocol.Accessibility.AXNode>()
    for (const node of axNodes) {
      if (node.backendDOMNodeId) {
        axByBackendId.set(node.backendDOMNodeId, node)
      }
    }

    // Promote contenteditable elements that Chrome's AX tree doesn't classify as
    // interactive. Rich text editors (ProseMirror, Tiptap, Slate, Lexical, etc.) use
    // bare <div contenteditable="true"> without role="textbox", so Chrome reports
    // them as "generic" and they become invisible in the snapshot. We detect these
    // via the DOM tree and override the AX role to "textbox" so they appear as
    // interactive elements the AI can target.
    const promotedContentEditableIds = new Set<Protocol.DOM.BackendNodeId>()
    for (const [, domInfo] of domByBackendId) {
      // A password never goes into a snapshot, not even masked.
      if (domInfo.nodeName.toUpperCase() === 'INPUT' && domInfo.attributes.get('type')?.toLowerCase() === 'password') {
        const axNode = axByBackendId.get(domInfo.backendNodeId)
        if (axNode) delete axNode.value
      }
      if (!isContentEditable(domInfo.attributes.get('contenteditable'))) {
        continue
      }
      const axNode = axByBackendId.get(domInfo.backendNodeId)
      if (!axNode) {
        continue
      }
      const currentRole = getAxRole(axNode)
      if (INTERACTIVE_ROLES.has(currentRole)) {
        continue
      }
      axNode.role = { type: 'role', value: 'textbox' }
      promotedContentEditableIds.add(domInfo.backendNodeId)
    }

    const findRootAxNodeId = (): Protocol.Accessibility.AXNodeId | null => {
      if (scopeRootBackendId) {
        const scoped = axByBackendId.get(scopeRootBackendId)
        if (scoped) {
          return scoped.nodeId
        }
      }
      const rootWebArea = axNodes.find((node) => {
        return getAxRole(node) === 'rootwebarea'
      })
      if (rootWebArea) {
        return rootWebArea.nodeId
      }
      const webArea = axNodes.find((node) => {
        return getAxRole(node) === 'webarea'
      })
      if (webArea) {
        return webArea.nodeId
      }
      const topLevel = axNodes.find((node) => {
        return !node.parentId
      })
      return topLevel ? topLevel.nodeId : null
    }

    const rootAxNodeId = findRootAxNodeId()

    const isNodeInScope = (node: Protocol.Accessibility.AXNode): boolean => {
      if (node.backendDOMNodeId && playwriterUiBackendIds.has(node.backendDOMNodeId)) {
        return false
      }
      if (!allowedBackendIds) {
        return true
      }
      if (!node.backendDOMNodeId) {
        return false
      }
      return allowedBackendIds.has(node.backendDOMNodeId)
    }

    let rawRoots: SnapshotNode[] = []
    if (rootAxNodeId) {
      const rootNode = axById.get(rootAxNodeId)
      const rootRole = rootNode ? getAxRole(rootNode) : ''
      rawRoots =
        rootNode && (rootRole === 'rootwebarea' || rootRole === 'webarea') && rootNode.childIds
          ? rootNode.childIds
              .map((childId) => {
                return buildRawSnapshotTree({ nodeId: childId, axById, isNodeInScope })
              })
              .filter(isTruthy)
          : [buildRawSnapshotTree({ nodeId: rootAxNodeId, axById, isNodeInScope })].filter(isTruthy)
    }
    const rawTextCount = rawRoots.reduce((sum, node) => sum + countTextNodes(node, true), 0)

    const buildSnapshotForMode = (targetMode: SnapshotMode | undefined) => {
      const refCounts = new Map<string, number>()
      let fallbackCounter = 0
      const refs: AriaRefDraft[] = []

      const createRefForNode = (options: {
        backendNodeId?: Protocol.DOM.BackendNodeId
        role: string
        name: string
      }): string | null => {
        if (!INTERACTIVE_ROLES.has(options.role)) {
          return null
        }

        const domInfo = options.backendNodeId ? domByBackendId.get(options.backendNodeId) : undefined
        const stable = domInfo ? getStableRefFromAttributes(domInfo.attributes) : null
        let baseRef = stable?.value
        if (!baseRef) {
          fallbackCounter += 1
          baseRef = `e${fallbackCounter}`
        }

        const count = refCounts.get(baseRef) ?? 0
        refCounts.set(baseRef, count + 1)
        const ref = count === 0 ? baseRef : `${baseRef}-${count + 1}`

        let selector: string | undefined
        if (stable && count === 0) {
          selector = buildLocatorFromStable(stable)
        }
        // For promoted contenteditable elements without a stable selector, store
        // [contenteditable="true"] so getSelectorForRef() doesn't fall back to
        // role=textbox which Playwright can't match on bare contenteditable divs.
        if (!selector && options.backendNodeId != null && promotedContentEditableIds.has(options.backendNodeId)) {
          selector = '[contenteditable="true"]'
        }

        refs.push({ ref, role: options.role, name: options.name, selector, backendNodeId: options.backendNodeId })
        return ref
      }

      let snapshotNodes: SnapshotNode[] = []
      let modeHiddenText = 0
      if (rawRoots.length > 0) {
        snapshotNodes = rawRoots.flatMap((rawNode) => {
          if (targetMode === 'interactive' || (targetMode === undefined && interactiveOnly)) {
            return filterInteractiveSnapshotTree({
              node: rawNode,
              ancestorNames: [],
              labelContext: false,
              includeSignals: targetMode === 'interactive',
              refFilter,
              domByBackendId,
              promotedContentEditableIds,
              createRefForNode,
            }).nodes
          }
          return filterFullSnapshotTree({
            node: rawNode,
            ancestorNames: [],
            preserveSignals: targetMode === 'compact',
            refFilter,
            domByBackendId,
            promotedContentEditableIds,
            createRefForNode,
          }).nodes
        })
        if (targetMode === 'interactive') {
          modeHiddenText = Math.max(0, rawTextCount - snapshotNodes.reduce((sum, node) => sum + countTextNodes(node, false), 0))
        }
      }

      if (targetMode === 'compact' || maxDepth !== undefined) {
        snapshotNodes = limitSnapshotTree(snapshotNodes, targetMode === 'compact', maxDepth ?? Infinity)
      }
      snapshotNodes = mergeAdjacentText(snapshotNodes)
      if (collapseOptions) {
        snapshotNodes = collapseLongOptionLists(snapshotNodes)
      }
      const snapshotLines = buildSnapshotLines(snapshotNodes)
      const visibleRefs = new Set(snapshotLines.map((line) => line.ref))
      const renderedRefs = refs.filter((entry) => visibleRefs.has(entry.ref))
      return { snapshotNodes, snapshotLines, renderedRefs, hiddenText: modeHiddenText }
    }

    let effectiveMode = mode
    let built = buildSnapshotForMode(mode)
    hiddenText = built.hiddenText
    if (mode === 'interactive' && autoCompactSmallPage) {
      const hiddenLines = hiddenText ?? 0
      const hasRenderedText = built.snapshotLines.some((line) => line.text.trim().length > 0)
      const shouldAutoCompact =
        !locator &&
        built.renderedRefs.length <= autoCompactSmallPage.maxControls &&
        hiddenLines <= autoCompactSmallPage.maxTextLines &&
        (hiddenLines >= autoCompactSmallPage.minHiddenText || (hiddenLines > 0 && !hasRenderedText))
      if (shouldAutoCompact) {
        effectiveMode = 'compact'
        built = buildSnapshotForMode('compact')
        hiddenText = built.hiddenText
      }
    }
    const { snapshotNodes, snapshotLines, renderedRefs } = built
    const shortRefMap = buildShortRefMap({ refs: renderedRefs })
    const references = new Map<string, string>()
    const documentId = (
      axNodes.find((node) => getAxRole(node) === 'rootwebarea') ??
      axNodes.find((node) => getAxRole(node) === 'webarea')
    )?.backendDOMNodeId?.toString()
    if (reference && documentId && effectiveMode !== 'full') {
      for (const entry of renderedRefs) {
        if (entry.backendNodeId !== undefined) {
          // The row's own id, such as data-convid: a list that reuses this node for another row changes it.
          const attributes = domByBackendId.get(entry.backendNodeId)?.attributes
          const rowKeyName = attributes ? [...attributes.keys()].find((name) => /^data-[\w-]*(?:id|key)$/i.test(name) && attributes.get(name)) : undefined
          const rowKey = rowKeyName ? { name: rowKeyName, value: attributes!.get(rowKeyName)! } : undefined
          const shortRef = reference({ frame: captureFrame, documentId, backendNodeId: entry.backendNodeId, ...(rowKey && { rowKey }) })
          references.set(entry.ref, shortRef)
          shortRefMap.set(entry.ref, shortRef)
        }
      }
    }
    const hints = references.size ? controlHints({ refs: renderedRefs, axById, axByBackendId, domByBackendId }) : undefined    // An editable element that is not an input and has no role attribute: Chrome calls it a textbox,
    // Playwright gives it no role, and getByRole('textbox') does not find it.
    const refOnly = new Set<string>()
    if (references.size) {
      // Inside a closed shadow root Playwright's locators find nothing: only the ref reaches the element.
      const byNodeId = new Map([...domByBackendId.values()].map((info) => [info.nodeId, info]))
      const inClosedShadow = (info: DomNodeInfo | undefined) => {
        for (let current = info, hops = 0; current && hops < 60; current = current.parentId !== undefined ? byNodeId.get(current.parentId) : undefined, hops++) {
          if (current.shadowRootType === 'closed') return true
        }
        return false
      }
      for (const entry of renderedRefs) {
        const dom = entry.backendNodeId === undefined ? undefined : domByBackendId.get(entry.backendNodeId)
        if (inClosedShadow(dom)) refOnly.add(entry.ref)
        if (entry.role === 'textbox' && dom && !['INPUT', 'TEXTAREA'].includes(dom.nodeName.toUpperCase()) && !dom.attributes.get('role')) {
          refOnly.add(entry.ref)
        }
      }
    }
    const finalized = finalizeSnapshotOutput(snapshotLines, snapshotNodes, shortRefMap, references, hints, refOnly)
    const refsWithShortRef: Array<AriaRef & { selector?: string }> = renderedRefs.map((entry) => {
      return {
        ...entry,
        shortRef: shortRefMap.get(entry.ref) ?? entry.ref,
      }
    })
    const result = { snapshot: finalized.snapshot, tree: finalized.tree, refs: refsWithShortRef }

    // Build refToElement map
    const refToElement = new Map<string, { role: string; name: string; shortRef: string }>()
    const refToSelector = new Map<string, string>()
    for (const { ref, role, name, shortRef } of result.refs) {
      if (!refFilter || refFilter({ role, name })) {
        refToElement.set(ref, { role, name, shortRef })
      }
    }

    for (const { ref, selector } of result.refs) {
      if (!selector) {
        continue
      }
      refToSelector.set(ref, selector)
    }

    const snapshot = result.snapshot

    const getSelectorForRef = (ref: string): string | null => {
      const mapped = refToSelector.get(ref)
      if (mapped) {
        return mapped
      }
      const info = refToElement.get(ref)
      if (!info) {
        return null
      }
      const escapedName = info.name.replace(/"/g, '\\"')
      return `role=${info.role}[name="${escapedName}"i]`
    }

    const getRefsForLocators = async (locators: Array<Locator | ElementHandle>): Promise<Array<AriaRef | null>> => {
      if (locators.length === 0) {
        return []
      }

      const targetHandles = await Promise.all(
        locators.map(async (loc) => {
          try {
            return 'elementHandle' in loc ? await loc.elementHandle({ timeout: 1000 }) : loc
          } catch {
            return null
          }
        }),
      )

      const matchingRefs = await evaluateIsolated({
        target: page,
        fn: ({ targets, refData }) => {
          return targets.map((target) => {
            if (!target) {
              return null
            }

            const testIdAttrs = [
              'data-testid',
              'data-test-id',
              'data-test',
              'data-cy',
              'data-pw',
              'data-qa',
              'data-e2e',
              'data-automation-id',
            ]
            for (const attr of testIdAttrs) {
              const value = target.getAttribute(attr)
              if (value) {
                const match = refData.find((ref) => {
                  return ref.ref === value || ref.ref.startsWith(value)
                })
                if (match) {
                  return match.ref
                }
              }
            }

            const id = target.getAttribute('id')
            if (id) {
              const match = refData.find((ref) => {
                return ref.ref === id || ref.ref.startsWith(id)
              })
              if (match) {
                return match.ref
              }
            }

            return null
          })
        },
        arg: {
          targets: targetHandles,
          refData: result.refs,
        },
      })

      return matchingRefs.map((ref) => {
        if (!ref) {
          return null
        }
        const info = refToElement.get(ref)
        return info ? { ...info, ref } : null
      })
    }

    return {
      snapshot,
      tree: result.tree,
      refs: result.refs,
      refToElement,
      refToSelector,
      getSelectorForRef,
      getRefsForLocators,
      getRefForLocator: async (loc) => (await getRefsForLocators([loc]))[0],
      getRefStringForLocator: async (loc) => (await getRefsForLocators([loc]))[0]?.ref ?? null,
      hiddenText,
      effectiveMode,
      hasClosedShadow,
      hasShadowRoot,
    }
  } finally {
    await releaseDomains?.then((release) => release(), () => {})
    if (scopeHandle) {
      if (scopeApplied) await scopeHandle.evaluate((element, attr) => element.removeAttribute(attr), scopeAttr).catch(() => {})
      await scopeHandle.dispose().catch(() => {})
    }
  }
}

function buildBoxFromQuad(quad?: number[]): LabelBox | null {
  if (!quad || quad.length < 8) {
    return null
  }
  const xs = [quad[0], quad[2], quad[4], quad[6]]
  const ys = [quad[1], quad[3], quad[5], quad[7]]
  const left = Math.min(...xs)
  const right = Math.max(...xs)
  const top = Math.min(...ys)
  const bottom = Math.max(...ys)
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

function isTruthy<T>(value: T): value is NonNullable<T> {
  return Boolean(value)
}

async function getLabelBoxesForRefs({
  page,
  refs,
  maxConcurrency = MAX_LABEL_POSITION_CONCURRENCY,
  logger,
  cdp,
}: {
  page: Page
  refs: AriaRef[]
  maxConcurrency?: number
  logger?: { info?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
  cdp?: ICDPSession
}): Promise<AriaLabel[]> {
  const log = logger?.info ?? logger?.error ?? console.error
  const session = cdp || (await getCDPSessionForPage({ page }))
  const sema = new Sema(maxConcurrency)
  const labelRefs = refs.filter((ref) => {
    return Boolean(ref.backendNodeId) && INTERACTIVE_ROLES.has(ref.role)
  })

  log(`[getLabelBoxesForRefs] processing ${labelRefs.length} interactive refs (concurrency: ${maxConcurrency})`)
  const startTime = Date.now()
  let completed = 0
  let timedOut = 0
  let failed = 0

  try {
    const labels = await Promise.all(
      labelRefs.map(async (ref) => {
        if (!ref.backendNodeId) {
          return null
        }
        await sema.acquire()
        try {
          const response = await Promise.race([
            session.send('DOM.getBoxModel', {
              backendNodeId: ref.backendNodeId,
            }),
            new Promise<null>((resolve) => {
              setTimeout(() => {
                resolve(null)
              }, BOX_MODEL_TIMEOUT_MS)
            }),
          ])
          completed++
          if (completed % 50 === 0 || completed === labelRefs.length) {
            log(
              `[getLabelBoxesForRefs] progress: ${completed}/${labelRefs.length} (${timedOut} timeouts, ${failed} errors) - ${Date.now() - startTime}ms`,
            )
          }
          if (!response) {
            timedOut++
            return null
          }
          const box = buildBoxFromQuad(response.model.border)
          if (!box) {
            return null
          }
          return { ref: ref.ref, role: ref.role, box }
        } catch (error) {
          completed++
          failed++
          return null
        } finally {
          sema.release()
        }
      }),
    )
    log(
      `[getLabelBoxesForRefs] done: ${completed} completed, ${timedOut} timeouts, ${failed} errors - ${Date.now() - startTime}ms`,
    )
    return labels.filter(isTruthy)
  } finally {
    // getCDPSessionForPage returns a shared cached session for the page; do not detach it.
  }
}

/**
 * Show Vimium-style labels on interactive elements.
 * Labels are colored badges positioned above each element showing the ref.
 * Use with screenshots so agents can see which elements are interactive.
 *
 * Labels auto-hide after 30 seconds to prevent stale labels.
 * Call this function again if the page HTML changes to get fresh labels.
 *
 * @param page - Playwright page
 * @param locator - Optional locator to scope labels to a subtree
 * @param interactiveOnly - Only show labels for interactive elements (default: true)
 *
 * @example
 * ```ts
 * const { snapshot, labelCount } = await showAriaRefLabels({ page })
 * await page.screenshot({ path: '/tmp/screenshot.png' })
 * // Agent sees [submit-btn] label on "Submit" button
 * await page.locator('[data-testid="submit-btn"]').click()
 * ```
 */
export async function showAriaRefLabels({
  page,
  locator,
  interactiveOnly = true,
  reference,
  logger,
}: {
  page: Page
  locator?: Locator
  interactiveOnly?: boolean
  /** Names each control like snapshot() does. Without it labels use refs local to this call. */
  reference?: (node: SnapshotReference) => string
  logger?: { info?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
}): Promise<{
  snapshot: string
  labelCount: number
  /** Short ref (e.g. `e3`) to locator string, for the refs in this snapshot */
  refToLocator: Map<string, string>
}> {
  const startTime = Date.now()
  const log = logger?.info ?? logger?.error ?? console.error

  log(`[showAriaRefLabels] starting...`)
  await ensureA11yClient(page)
  log(`[showAriaRefLabels] ensureA11yClient: ${Date.now() - startTime}ms`)

  const cdpStart = Date.now()
  const cdp = await getCDPSessionForPage({ page })
  log(`[showAriaRefLabels] getCDPSessionForPage: ${Date.now() - cdpStart}ms`)

  try {
    const snapshotStart = Date.now()
    // With a reference callback the labels carry the same @refs as snapshot(), so elementForRef resolves them.
    const { snapshot, refs, getSelectorForRef } = await getAriaSnapshot({
      page,
      locator,
      interactiveOnly,
      cdp,
      ...(reference && { mode: 'interactive' as const, reference }),
    })
    const shortRefMap = new Map(
      refs.map((entry) => {
        return [entry.ref, entry.shortRef]
      }),
    )
    const refToLocator = new Map<string, string>()
    for (const entry of refs) {
      const selector = getSelectorForRef(entry.ref)
      if (selector) {
        refToLocator.set(entry.shortRef, selector)
      }
    }
    const interactiveRefs = refs.filter((ref) => Boolean(ref.backendNodeId) && INTERACTIVE_ROLES.has(ref.role))
    log(
      `[showAriaRefLabels] getAriaSnapshot: ${Date.now() - snapshotStart}ms (${refs.length} refs, ${interactiveRefs.length} interactive)`,
    )

    const rootHandle = locator ? await locator.elementHandle() : null

    const labelsStart = Date.now()
    const labels = await getLabelBoxesForRefs({ page, refs, logger, cdp })
    const shortLabels = labels.map((label) => {
      return {
        ...label,
        ref: shortRefMap.get(label.ref) ?? label.ref,
      }
    })
    log(`[showAriaRefLabels] getLabelBoxesForRefs: ${Date.now() - labelsStart}ms (${labels.length} boxes)`)

    const renderStart = Date.now()
    const labelCount = await evaluateIsolated({
      target: page,
      // The client is injected fresh above, so it always has renderA11yLabels; plain data keeps this in the isolated world.
      fn: ({ entries }) => {
        const a11y = (globalThis as { __a11y?: { renderA11yLabels?: (labels: typeof entries) => number } }).__a11y
        if (a11y?.renderA11yLabels) {
          return a11y.renderA11yLabels(entries)
        }
        throw new Error('a11y client not loaded')
      },
      arg: { entries: shortLabels },
    })

    log(`[showAriaRefLabels] renderA11yLabels: ${Date.now() - renderStart}ms (${labelCount} labels)`)
    log(`[showAriaRefLabels] total: ${Date.now() - startTime}ms`)

    return { snapshot, labelCount, refToLocator }
  } finally {
    // getCDPSessionForPage returns a shared cached session for the page; do not detach it.
  }
}

/**
 * Remove all aria ref labels from the page.
 */
export async function hideAriaRefLabels({ page }: { page: Page }): Promise<void> {
  await evaluateIsolated({
    target: page,
    fn: () => {
      const a11y = (globalThis as any).__a11y
      if (a11y) {
        a11y.hideA11yLabels()
      } else {
        // Fallback if client not loaded
        const doc = document
        const win = window as any
        const timerKey = '__playwriter_labels_timer__'
        if (win[timerKey]) {
          win.clearTimeout(win[timerKey])
          win[timerKey] = null
        }
        doc.getElementById('__playwriter_labels__')?.remove()
      }
    },
  })
}

/**
 * Take a screenshot with accessibility labels overlaid on interactive elements.
 * Shows Vimium-style labels, captures the screenshot, then removes the labels.
 * The screenshot is automatically included in the MCP response.
 *
 * @param page - Playwright page
 * @param locator - Optional locator to scope labels to a subtree
 * @param collector - Array to collect screenshots (passed by MCP execute tool)
 *
 * @example
 * ```ts
 * await screenshotWithAccessibilityLabels({ page })
 * // Screenshot is automatically included in the MCP response
 * // Use ref from the snapshot to interact with elements
 * await page.locator('[data-testid="submit-btn"]').click()
 * ```
 */
export async function screenshotWithAccessibilityLabels({
  page,
  locator,
  interactiveOnly = true,
  reference,
  collector,
  logger,
  shouldEmit,
}: {
  page: Page
  locator?: Locator
  interactiveOnly?: boolean
  /** Names each control like snapshot() does. Without it labels use refs local to this call. */
  reference?: (node: SnapshotReference) => string
  collector: ScreenshotResult[]
  logger?: { info?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
  shouldEmit?: (buffer: Buffer) => boolean
}): Promise<{ refToLocator: Map<string, string> }> {
  const log = logger?.info ?? logger?.error
  const showLabelsStart = Date.now()
  const { snapshot, labelCount, refToLocator } = await showAriaRefLabels({ page, locator, interactiveOnly, reference, logger })
  if (log) {
    log(`showAriaRefLabels: ${Date.now() - showLabelsStart}ms`)
  }

  // Get viewport size to clip screenshot to visible area
  const viewport = await evaluateIsolated({
    target: page,
    fn: () => {
      return { width: window.innerWidth, height: window.innerHeight }
    },
  })

  // Check if sharp is available for resizing
  const sharp = await sharpPromise

  // Clip dimensions: if sharp unavailable, limit capture area to LLM_MAX_DIMENSION
  const clipWidth = sharp ? viewport.width : Math.min(viewport.width, LLM_MAX_DIMENSION)
  const clipHeight = sharp ? viewport.height : Math.min(viewport.height, LLM_MAX_DIMENSION)

  // Take viewport screenshot as PNG for Kitty Graphics Protocol compatibility.
  // PNG is lossless and the only format extracted by kitty-graphics-agent (f=100).
  const screenshotStart = Date.now()
  const rawBuffer = await page
    .screenshot({
      type: 'png',
      scale: 'css',
      clip: { x: 0, y: 0, width: clipWidth, height: clipHeight },
    })
    .finally(() => hideAriaRefLabels({ page }))
  if (log) {
    log(`page.screenshot: ${Date.now() - screenshotStart}ms`)
  }

  // Resize with resizeImage if sharp available, otherwise use clipped raw buffer
  const resizeStart = Date.now()
  const buffer = await (async () => {
    if (!sharp) {
      logger?.error?.('[playwriter] sharp not available, using clipped screenshot (max', LLM_MAX_DIMENSION, 'px)')
      return rawBuffer
    }
    try {
      const result = await resizeImageForAgent({ input: rawBuffer, format: 'png' })
      return result.buffer
    } catch (err) {
      logger?.error?.('[playwriter] sharp resize failed, using raw buffer:', err)
      return rawBuffer
    }
  })()
  if (log) {
    log(`screenshot resize: ${Date.now() - resizeStart}ms`)
  }

  if (shouldEmit && !shouldEmit(buffer)) return { refToLocator }
  const filename = `playwriter-screenshot-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`
  const tmpDir = path.join(process.cwd(), 'tmp')
  fs.mkdirSync(tmpDir, { recursive: true })
  const screenshotPath = path.join(tmpDir, filename)
  fs.writeFileSync(screenshotPath, buffer)

  // Convert to base64
  const base64 = buffer.toString('base64')

  // Add to collector array
  collector.push({
    path: screenshotPath,
    base64,
    mimeType: 'image/png',
    snapshot,
    labelCount,
  })
  return { refToLocator }
}

// Re-export for backward compatibility
export { getAriaSnapshot as getAriaSnapshotWithRefs }
