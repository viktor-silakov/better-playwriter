// Shared auth redirect helpers for login and OAuth flows.
// Keeps callback URLs as browser document URLs, never internal RSC transport URLs.

const redirectBase = 'https://playwriter.local'
const forbiddenRedirectCharRe = /[\\\x00-\x1f\x7f]/

export function normalizeAuthRedirectPath(value: string | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || forbiddenRedirectCharRe.test(value)) {
    return '/dashboard'
  }

  let url: URL
  try {
    url = new URL(value, redirectBase)
  } catch {
    return '/dashboard'
  }

  if (url.origin !== redirectBase) {
    return '/dashboard'
  }

  url.searchParams.delete('__rsc')

  if (url.pathname === '/index.rsc') {
    url.pathname = '/'
  } else if (url.pathname.endsWith('.rsc')) {
    url.pathname = url.pathname.slice(0, -4)
  }

  if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) {
    return '/dashboard'
  }

  return `${url.pathname}${url.search}${url.hash}`
}
