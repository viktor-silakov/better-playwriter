import type { Protocol } from '../cdp-types.js'

/**
 * Check whether a raw URL targets `about:blank` with a `#` fragment delimiter
 * (including an empty fragment like `about:blank#`, where `URL.hash === ''`).
 */
export function isAboutBlankWithFragment(rawUrl: string): boolean {
  if (!rawUrl.includes('#')) {
    return false
  }
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'about:' && parsed.pathname === 'blank'
  } catch {
    return false
  }
}

/**
 * Remove the `#fragment` portion (including the `#` delimiter itself) from a URL string.
 */
export function stripUrlFragment(rawUrl: string): string {
  const hashIndex = rawUrl.indexOf('#')
  return hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex)
}

/**
 * Check whether navigating from `currentUrl` to `targetUrl` is a same-document
 * fragment transition on `about:blank` (the exact case that triggers Chromium
 * 159/160 CHECK in `NavigationRequest::BeginNavigationImpl`).
 */
export function isSameDocumentAboutBlankFragmentNavigation(currentUrl: string, targetUrl: string): boolean {
  if (!isAboutBlankWithFragment(targetUrl)) {
    return false
  }
  return stripUrlFragment(currentUrl) === stripUrlFragment(targetUrl)
}

/**
 * Find a frame descriptor by ID anywhere in a `Page.getFrameTree` result.
 */
export function findFrameInTree(
  tree: Protocol.Page.FrameTree | undefined,
  frameId: string,
): Protocol.Page.Frame | undefined {
  if (!tree) {
    return undefined
  }
  if (tree.frame.id === frameId) {
    return tree.frame
  }
  for (const child of tree.childFrames ?? []) {
    const match = findFrameInTree(child, frameId)
    if (match) {
      return match
    }
  }
  return undefined
}

/**
 * Build the JS expression run inside the target frame's isolated world to
 * navigate safely without triggering an extension-initiated browser navigation.
 * Returns `true` when the script performed a same-document `location.assign()`,
 * or `false` when the document URL base no longer matches (so the caller can
 * safely delegate to regular `Page.navigate`).
 */
export function buildSafeAboutBlankNavigateExpression(targetUrl: string): string {
  const targetLiteral = JSON.stringify(targetUrl)
  const targetBaseLiteral = JSON.stringify(stripUrlFragment(targetUrl))
  return `(() => {
    const href = String(window.location.href);
    const hashIndex = href.indexOf('#');
    const base = hashIndex === -1 ? href : href.slice(0, hashIndex);
    if (base !== ${targetBaseLiteral}) {
      return false;
    }
    window.location.assign(${targetLiteral});
    return true;
  })()`
}
