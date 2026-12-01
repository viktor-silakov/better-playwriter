import { describe, expect, test } from 'vitest'
import { challengeWarning, classifyChallenge, type ChallengeProbe } from './challenge-detection.js'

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
