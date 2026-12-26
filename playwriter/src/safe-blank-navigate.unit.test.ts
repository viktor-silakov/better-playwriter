import { describe, expect, it } from 'vitest'
import type { Protocol } from './cdp-types.js'
import {
  buildSafeAboutBlankNavigateExpression,
  findFrameInTree,
  isAboutBlankWithFragment,
  isSameDocumentAboutBlankFragmentNavigation,
  stripUrlFragment,
} from './relay/safe-blank-navigate.js'

describe('safe-blank-navigate', () => {
  it('detects about:blank URLs with a fragment including empty #', () => {
    expect(isAboutBlankWithFragment('about:blank#x')).toBe(true)
    expect(isAboutBlankWithFragment('about:blank#')).toBe(true)
    expect(isAboutBlankWithFragment('about:blank?a=1#x')).toBe(true)
    expect(isAboutBlankWithFragment('ABOUT:blank#x')).toBe(true)

    expect(isAboutBlankWithFragment('about:blank')).toBe(false)
    expect(isAboutBlankWithFragment('about:blank?a=1')).toBe(false)
    expect(isAboutBlankWithFragment('data:text/html,<h1>hi</h1>#x')).toBe(false)
    expect(isAboutBlankWithFragment('https://example.com/#x')).toBe(false)
    expect(isAboutBlankWithFragment('about:srcdoc#x')).toBe(false)
  })

  it('strips only the fragment part while preserving query strings', () => {
    expect(stripUrlFragment('about:blank#x')).toBe('about:blank')
    expect(stripUrlFragment('about:blank#')).toBe('about:blank')
    expect(stripUrlFragment('about:blank?a=1#x')).toBe('about:blank?a=1')
    expect(stripUrlFragment('about:blank?a=1')).toBe('about:blank?a=1')
  })

  it('matches only same-document about:blank fragment navigations', () => {
    // Crashing cases
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank', 'about:blank#x')).toBe(true)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank', 'about:blank#')).toBe(true)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank#a', 'about:blank#b')).toBe(true)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank#x', 'about:blank#x')).toBe(true)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank?a=1', 'about:blank?a=1#x')).toBe(true)

    // Cross-document cases (safe for regular Page.navigate)
    expect(isSameDocumentAboutBlankFragmentNavigation('data:text/html,<h1>hi</h1>', 'about:blank#x')).toBe(false)
    expect(isSameDocumentAboutBlankFragmentNavigation('https://example.com/', 'about:blank#x')).toBe(false)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank', 'about:blank?a=1#x')).toBe(false)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank?a=1', 'about:blank?a=2#x')).toBe(false)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank', 'about:blank')).toBe(false)
    expect(isSameDocumentAboutBlankFragmentNavigation('about:blank', 'about:blank?a=1')).toBe(false)
  })

  it('finds nested frames recursively in Page.getFrameTree', () => {
    const tree = {
      frame: { id: 'root', url: 'https://example.com/' },
      childFrames: [
        {
          frame: { id: 'child-1', url: 'about:blank' },
          childFrames: [{ frame: { id: 'grandchild', url: 'about:blank', urlFragment: '#a' } }],
        },
      ],
    } as unknown as Protocol.Page.FrameTree

    expect(findFrameInTree(tree, 'root')?.id).toBe('root')
    expect(findFrameInTree(tree, 'child-1')?.id).toBe('child-1')
    expect(findFrameInTree(tree, 'grandchild')?.urlFragment).toBe('#a')
    expect(findFrameInTree(tree, 'missing')).toBeUndefined()
    expect(findFrameInTree(undefined, 'root')).toBeUndefined()
  })

  it('builds a safe expression that guards base URL and calls location.assign', () => {
    const expr = buildSafeAboutBlankNavigateExpression('about:blank?a=1#hello"world')
    expect(expr).toContain('window.location.assign("about:blank?a=1#hello\\"world")')
    expect(expr).toContain('base !== "about:blank?a=1"')
    expect(expr).toContain('return false;')
    expect(expr).toContain('return true;')
  })
})
