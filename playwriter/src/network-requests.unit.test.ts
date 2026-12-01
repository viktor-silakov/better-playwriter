import { describe, expect, it } from 'vitest'
import { isCrossSiteBackground } from './network-requests.js'

describe('isCrossSiteBackground', () => {
  it('ignores pixels, beacons and fonts of another site, never the page own requests or API calls of another site', () => {
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://collect.example.net/g', 'ping')).toBe(true)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://pixel.example.net/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://search.example.net/query', 'fetch')).toBe(false)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://cdn.example.com/logo.png', 'image')).toBe(false)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://mail.example.com/api/messages', 'xhr')).toBe(false)
  })
})
