import { describe, expect, test } from 'vitest'
import { challengeWarning, classifyChallenge, probePageScript, type ChallengeProbe } from './challenge-detection.js'
import { CC_SLD_RE } from './site-host.js'
import { evaluatePageLoadState } from './wait-for-page-load.js'

function probe(overrides: Partial<ChallengeProbe>): ChallengeProbe {
  return { url: 'https://shop.example/', title: '', status: 200, textLength: 200, widgets: [], scripts: 0, fields: 0, ...overrides }
}

const fixtures: Record<string, ChallengeProbe> = {
  'refused page that checks the browser': probe({ status: 403, textLength: 120, scripts: 3 }),
  'refused page with a widget from another site': probe({ status: 403, textLength: 90, scripts: 2, widgets: ['verify.example.net'] }),
  'too many requests with a widget': probe({ status: 429, textLength: 300, scripts: 1, widgets: ['captcha.example.org'] }),
  'refused page without scripts': probe({ status: 403, textLength: 60 }),
  'unavailable page with its own form': probe({ status: 503, textLength: 400, scripts: 4, fields: 2 }),
  'long refused page': probe({ status: 403, textLength: 9000, scripts: 5 }),
  'login form with an embedded widget': probe({ status: 200, textLength: 80, scripts: 3, fields: 2, widgets: ['captcha.example.org'] }),
  'article about bots': probe({ status: 200, textLength: 12000, scripts: 9 }),
  'normal page': probe({ title: 'Example Domain', status: 200, textLength: 120 }),
}

describe('classifyChallenge', () => {
  test('tells challenge and block pages by their properties and leaves normal ones', () => {
    const results = Object.entries(fixtures).map(([name, fixture]) => {
      const detection = classifyChallenge(fixture)
      return `${name}: ${detection ? `${detection.kind} (${detection.signal})` : 'none'}`
    })
    expect('\n' + results.join('\n')).toMatchInlineSnapshot(`
      "
      refused page that checks the browser: non-interactive (status 403, a short page that runs scripts)
      refused page with a widget from another site: interactive (status 403, a frame from verify.example.net)
      too many requests with a widget: interactive (status 429, a frame from captcha.example.org)
      refused page without scripts: block (status 403)
      unavailable page with its own form: block (status 503)
      long refused page: none
      login form with an embedded widget: none
      article about bots: none
      normal page: none"
    `)
  })
})

describe('challengeWarning', () => {
  test('says what to do for each kind', () => {
    const url = 'https://shop.example/path'
    expect(challengeWarning({ kind: 'interactive', signal: 'status 403, a frame from verify.example.net', status: 'blocked', url, waitedMs: 0 })).toContain('Ask the user to solve it')
    expect(challengeWarning({ kind: 'block', signal: 'status 403', status: 'blocked', url, waitedMs: 0 })).toContain('Do not retry')
    expect(challengeWarning({ kind: 'non-interactive', signal: 'status 403', status: 'cleared', url, waitedMs: 900 })).toBeUndefined()
  })
})

function withBrowserGlobals<T>(
  stubs: { document: unknown; location: unknown; performance: unknown },
  run: () => T,
): T {
  const keys = ['document', 'location', 'performance'] as const
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      value: stubs[key],
      configurable: true,
      writable: true,
    })
  }
  try {
    return run()
  } finally {
    for (const key of keys) {
      const prev = saved.get(key)
      if (prev) {
        Object.defineProperty(globalThis, key, prev)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
  }
}

function makeStubDocument(iframes: Array<{ src: string; width: number; height: number }>) {
  return {
    title: '',
    body: { innerText: 'verify' },
    scripts: { length: 1 },
    querySelectorAll: (selector: string) => {
      if (selector === 'iframe') {
        return iframes.map((f) => ({
          src: f.src,
          getBoundingClientRect: () => ({ width: f.width, height: f.height }),
        }))
      }
      return []
    },
  }
}

describe('probePageScript site grouping', () => {
  test('treats second-level ccTLDs like .co.uk as distinct sites', () => {
    const runProbe = (href: string, iframes: Array<{ src: string; width: number; height: number }>) => {
      const url = new URL(href)
      return withBrowserGlobals(
        {
          document: makeStubDocument(iframes),
          location: { href: url.href, hostname: url.hostname },
          performance: { getEntriesByType: () => [{ responseStatus: 403 }] },
        },
        () => new Function(`return (${probePageScript.toString()})()`)() as ReturnType<typeof probePageScript>,
      )
    }

    const crossSite = runProbe('https://www.shop.co.uk/', [{ src: 'https://widget.verify.co.uk/frame', width: 80, height: 80 }])
    expect(crossSite.widgets).toEqual(['widget.verify.co.uk'])

    const sameSite = runProbe('https://www.shop.co.uk/', [{ src: 'https://auth.shop.co.uk/frame', width: 80, height: 80 }])
    expect(sameSite.widgets).toEqual([])
  })

  test('detects cross-site IPv4 iframe hosts as distinct sites', () => {
    const result = withBrowserGlobals(
      {
        document: makeStubDocument([{ src: 'http://10.0.1.10/frame', width: 80, height: 80 }]),
        location: { href: 'http://192.168.1.10/', hostname: '192.168.1.10' },
        performance: { getEntriesByType: () => [{ responseStatus: 403 }] },
      },
      () => new Function(`return (${probePageScript.toString()})()`)() as ReturnType<typeof probePageScript>,
    )
    expect(result.widgets).toEqual(['10.0.1.10'])
  })
})

describe('evaluatePageLoadState site grouping', () => {
  test('ignores cross-site .co.uk background img while keeping same-site .co.uk pending img', () => {
    const runEvaluate = (resources: Array<{ name: string; startTime: number; responseEnd: number; initiatorType?: string }>) => {
      const arg = {
        filteredExtensions: ['.gif', '.ico', '.cur', '.woff', '.woff2', '.ttf', '.otf', '.eot'],
        stuckThreshold: 10000,
        slowResourceThreshold: 3000,
        watchDom: false,
        waitId: 'test-wait',
      }
      return withBrowserGlobals(
        {
          document: { readyState: 'complete' },
          location: { hostname: 'www.shop.co.uk' },
          performance: {
            now: () => 1000,
            getEntriesByType: (type: string) => (type === 'resource' ? resources : []),
          },
        },
        () => new Function('arg', `return (${evaluatePageLoadState.toString()})(arg)`)(arg) as ReturnType<typeof evaluatePageLoadState>,
      )
    }

    const crossSiteOnly = runEvaluate([
      { name: 'https://pixel.other.co.uk/p.gif', startTime: 900, responseEnd: 0, initiatorType: 'img' },
    ])
    expect(crossSiteOnly.ready).toBe(true)
    expect(crossSiteOnly.pendingRequests).toEqual([])

    const sameSitePending = runEvaluate([
      { name: 'https://cdn.shop.co.uk/hero.png', startTime: 900, responseEnd: 0, initiatorType: 'img' },
    ])
    expect(sameSitePending.ready).toBe(false)
    expect(sameSitePending.pendingRequests).toEqual(['https://cdn.shop.co.uk/hero.png'])
  })

  test('keeps browser-serialized ccSLD patterns in sync with site-host.ts', () => {
    expect(probePageScript.toString()).toContain(CC_SLD_RE.source)
    expect(evaluatePageLoadState.toString()).toContain(CC_SLD_RE.source)
  })
})
