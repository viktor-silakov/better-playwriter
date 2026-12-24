import { describe, expect, it } from 'vitest'
import { askedControl, computeLookSnapshot, editDistance, nearName } from './missing-control.js'

type StubElement = {
  hidden?: boolean
  disabled?: boolean
  readOnly?: boolean
  open?: boolean
  attrs?: Record<string, string>
  shadowRoot?: {
    elements: StubElement[]
    textContent: string
    querySelectorAll: (selector: string) => StubElement[]
  }
  checkVisibility?: () => boolean
  getBoundingClientRect?: () => { width: number }
}

function makeStubElement(init: Omit<StubElement, 'shadowRoot'> & { shadowElements?: StubElement[]; shadowText?: string } = {}): StubElement {
  const { shadowElements, shadowText, ...rest } = init
  const el: StubElement = { ...rest }
  if (shadowElements !== undefined || shadowText !== undefined) {
    const els = shadowElements ?? []
    el.shadowRoot = {
      elements: els,
      textContent: shadowText ?? '',
      querySelectorAll: () => els,
    }
  }
  return el
}

function withStubDocument<T>(
  opts: { elements: StubElement[]; bodyText: string; busyElements?: StubElement[] },
  run: () => T,
): T {
  const prev = (globalThis as any).document
  const wrappedElements = opts.elements.map((el) => ({
    ...el,
    hasAttributes: () => Boolean(el.attrs && Object.keys(el.attrs).length > 0),
    getAttribute: (name: string) => (el.attrs && Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null),
  }))
  ;(globalThis as any).document = {
    getElementsByTagName: () => wrappedElements,
    querySelectorAll: () => opts.busyElements ?? [],
    body: { textContent: opts.bodyText },
  }
  try {
    return run()
  } finally {
    if (prev === undefined) {
      delete (globalThis as any).document
    } else {
      ;(globalThis as any).document = prev
    }
  }
}

describe('missing control', () => {
  it('reads the role and name of a control locator', () => {
    expect(askedControl("getByRole('button', { name: /^New mail$/ })")).toEqual({ role: 'button', name: '/^New mail$/', literal: 'New mail' })
    expect(askedControl("getByRole('button', { name: 'Send', exact: true }).first()")).toEqual({ role: 'button', name: 'Send', literal: 'Send' })
    expect(askedControl("getByRole('menuitem', { name: /new (mail|message)/i })")).toEqual({ role: 'menuitem', name: '/new (mail|message)/', literal: undefined })
    // Rows, chains and locators without a name are not guesses at a control.
    expect(askedControl("getByRole('option', { name: 'Report' })")).toBeUndefined()
    expect(askedControl("getByRole('dialog').getByRole('button', { name: 'OK' })")).toBeUndefined()
    expect(askedControl("getByRole('button')")).toBeUndefined()
  })

  it('finds a name a letter or two away, not one with other digits', () => {
    expect(editDistance('new mail', 'new email')).toBe(1)
    expect(nearName('New mail', ['Reply', 'New email'])).toBe('New email')
    expect(nearName('Rply', ['Reply'])).toBe('Reply')
    expect(nearName('Page 12', ['Page 13'])).toBeUndefined()
    expect(nearName('New', ['Now'])).toBeUndefined()
    expect(nearName('Archive', ['Delete'])).toBeUndefined()
  })

  it('changes signature when text of the exact same length is swapped at the same element count', () => {
    const els = [makeStubElement(), makeStubElement()]
    const snapA = withStubDocument({ elements: els, bodyText: 'Alpha Beta' }, () => computeLookSnapshot())
    const snapB = withStubDocument({ elements: els, bodyText: 'Gamma Delt' }, () => computeLookSnapshot())
    expect(snapA.signature).not.toBe(snapB.signature)
  })

  it('keeps signature stable when only clock or countdown digits tick', () => {
    const els = [makeStubElement()]
    const clockA = withStubDocument({ elements: els, bodyText: 'Updated 12:04:01' }, () => computeLookSnapshot())
    const clockB = withStubDocument({ elements: els, bodyText: 'Updated 12:04:02' }, () => computeLookSnapshot())
    expect(clockA.signature).toBe(clockB.signature)

    const timerA = withStubDocument({ elements: els, bodyText: '09:59' }, () => computeLookSnapshot())
    const timerB = withStubDocument({ elements: els, bodyText: '10:00' }, () => computeLookSnapshot())
    expect(timerA.signature).toBe(timerB.signature)
  })

  it('changes signature on control property, ARIA attribute, and inline style toggles without text or count changes', () => {
    const base = withStubDocument(
      { elements: [makeStubElement({ disabled: true, hidden: false, attrs: { 'aria-expanded': 'false', 'aria-disabled': 'true', style: 'display: none' } })], bodyText: 'Panel' },
      () => computeLookSnapshot(),
    )
    const enabled = withStubDocument(
      { elements: [makeStubElement({ disabled: false, hidden: false, attrs: { 'aria-expanded': 'false', 'aria-disabled': 'true', style: 'display: none' } })], bodyText: 'Panel' },
      () => computeLookSnapshot(),
    )
    const hidden = withStubDocument(
      { elements: [makeStubElement({ disabled: true, hidden: true, attrs: { 'aria-expanded': 'false', 'aria-disabled': 'true', style: 'display: none' } })], bodyText: 'Panel' },
      () => computeLookSnapshot(),
    )
    const expanded = withStubDocument(
      { elements: [makeStubElement({ disabled: true, hidden: false, attrs: { 'aria-expanded': 'true', 'aria-disabled': 'true', style: 'display: none' } })], bodyText: 'Panel' },
      () => computeLookSnapshot(),
    )
    const ariaEnabled = withStubDocument(
      { elements: [makeStubElement({ disabled: true, hidden: false, attrs: { 'aria-expanded': 'false', 'aria-disabled': 'false', style: 'display: none' } })], bodyText: 'Panel' },
      () => computeLookSnapshot(),
    )
    const shown = withStubDocument(
      { elements: [makeStubElement({ disabled: true, hidden: false, attrs: { 'aria-expanded': 'false', 'aria-disabled': 'true', style: 'display: block' } })], bodyText: 'Panel' },
      () => computeLookSnapshot(),
    )

    expect(enabled.signature).not.toBe(base.signature)
    expect(hidden.signature).not.toBe(base.signature)
    expect(expanded.signature).not.toBe(base.signature)
    expect(ariaEnabled.signature).not.toBe(base.signature)
    expect(shown.signature).not.toBe(base.signature)
  })

  it('changes signature when open shadow root nodes or text change', () => {
    const initial = withStubDocument(
      { elements: [makeStubElement({ shadowElements: [makeStubElement()], shadowText: 'Alpha' })], bodyText: '' },
      () => computeLookSnapshot(),
    )
    const addedNode = withStubDocument(
      { elements: [makeStubElement({ shadowElements: [makeStubElement(), makeStubElement()], shadowText: 'Alpha' })], bodyText: '' },
      () => computeLookSnapshot(),
    )
    const changedText = withStubDocument(
      { elements: [makeStubElement({ shadowElements: [makeStubElement()], shadowText: 'Brav0' })], bodyText: '' },
      () => computeLookSnapshot(),
    )

    expect(addedNode.signature).not.toBe(initial.signature)
    expect(changedText.signature).not.toBe(initial.signature)
  })

  it('evaluates cleanly when serialized via toString() without closure references', () => {
    const serialized = withStubDocument(
      {
        elements: [makeStubElement({ attrs: { 'aria-expanded': 'true' }, shadowElements: [makeStubElement()], shadowText: 'Inside' })],
        bodyText: 'Ready',
        busyElements: [{ checkVisibility: () => true, getBoundingClientRect: () => ({ width: 16 }) }],
      },
      () => new Function(`return (${computeLookSnapshot.toString()})()`)(),
    )
    const direct = withStubDocument(
      {
        elements: [makeStubElement({ attrs: { 'aria-expanded': 'true' }, shadowElements: [makeStubElement()], shadowText: 'Inside' })],
        bodyText: 'Ready',
        busyElements: [{ checkVisibility: () => true, getBoundingClientRect: () => ({ width: 16 }) }],
      },
      () => computeLookSnapshot(),
    )

    expect(serialized).toEqual(direct)
    expect(serialized.loading).toBe(true)
  })
})
