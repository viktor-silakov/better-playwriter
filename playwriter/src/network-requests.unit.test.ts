import { describe, expect, it } from 'vitest'
import { isCrossSiteBackground } from './network-requests.js'
import { siteOfHost } from './site-host.js'

describe('siteOfHost', () => {
  it('keeps three labels for country-code second-level delegations', () => {
    expect(siteOfHost('www.alpha.co.uk')).toBe('alpha.co.uk')
    expect(siteOfHost('pixel.beta.co.uk')).toBe('beta.co.uk')
    expect(siteOfHost('app.bank.com.au')).toBe('bank.com.au')
    expect(siteOfHost('cdn.portal.co.jp')).toBe('portal.co.jp')
    expect(siteOfHost('static.store.com.br')).toBe('store.com.br')
    expect(siteOfHost('forms.agency.govt.nz')).toBe('agency.govt.nz')
  })

  it('preserves bare two-label country-code registry hosts', () => {
    expect(siteOfHost('co.uk')).toBe('co.uk')
    expect(siteOfHost('com.au')).toBe('com.au')
  })

  it('treats 3-letter gTLDs as two-label sites even when SLD matches a short word', () => {
    expect(siteOfHost('api.go.com')).toBe('go.com')
    expect(siteOfHost('www.go.com')).toBe('go.com')
  })

  it('treats 2-letter ccTLDs with non-registry SLD as two-label sites', () => {
    expect(siteOfHost('id.example.de')).toBe('example.de')
    expect(siteOfHost('www.example.de')).toBe('example.de')
  })

  it('preserves IPv4, IPv6, and single-label hosts and strips trailing FQDN dots', () => {
    expect(siteOfHost('192.168.1.10')).toBe('192.168.1.10')
    expect(siteOfHost('10.0.1.10')).toBe('10.0.1.10')
    expect(siteOfHost('[::1]')).toBe('::1')
    expect(siteOfHost('[2001:db8::1]')).toBe('2001:db8::1')
    expect(siteOfHost('[::ffff:192.168.1.10]')).toBe('::ffff:192.168.1.10')
    expect(siteOfHost('mail.example.com.')).toBe('example.com')
    expect(siteOfHost('localhost')).toBe('localhost')
    expect(siteOfHost('intranet')).toBe('intranet')
    expect(siteOfHost('  ')).toBe('')
  })
})

describe('isCrossSiteBackground', () => {
  it('ignores pixels, beacons and fonts of another site, never the page own requests or API calls of another site', () => {
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://collect.example.net/g', 'ping')).toBe(true)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://pixel.example.net/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://search.example.net/query', 'fetch')).toBe(false)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://cdn.example.com/logo.png', 'image')).toBe(false)
    expect(isCrossSiteBackground('https://mail.example.com/inbox', 'https://mail.example.com/api/messages', 'xhr')).toBe(false)
  })

  it('distinguishes sites under multi-label ccSLD registries', () => {
    expect(isCrossSiteBackground('https://www.alpha.co.uk/', 'https://pixel.beta.co.uk/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('https://www.alpha.co.uk/', 'https://cdn.alpha.co.uk/logo.png', 'image')).toBe(false)
    expect(isCrossSiteBackground('https://app.bank.com.au/', 'https://pixel.other.com.au/p.gif', 'ping')).toBe(true)
    expect(isCrossSiteBackground('https://app.bank.com.au/', 'https://cdn.bank.com.au/font.woff2', 'font')).toBe(false)
    expect(isCrossSiteBackground('https://www.portal.co.jp/', 'https://img.vendor.co.jp/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('https://www.store.com.br/', 'https://img.other.com.br/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('https://www.agency.govt.nz/', 'https://img.other.govt.nz/p.gif', 'image')).toBe(true)
  })

  it('handles gTLDs with short SLD and ccTLDs with non-registry SLD', () => {
    expect(isCrossSiteBackground('https://api.go.com/', 'https://www.go.com/logo.png', 'image')).toBe(false)
    expect(isCrossSiteBackground('https://id.example.de/', 'https://www.example.de/logo.png', 'image')).toBe(false)
  })

  it('handles IPv4, IPv6, trailing FQDN dots, and single-label hosts', () => {
    expect(isCrossSiteBackground('http://192.168.1.10/app', 'http://10.0.1.10/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('http://192.168.1.10/app', 'http://192.168.1.10:8080/p.gif', 'image')).toBe(false)
    expect(isCrossSiteBackground('http://[::1]/app', 'http://[2001:db8::1]/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('http://[::1]/app', 'http://[::ffff:192.168.1.10]/p.gif', 'image')).toBe(true)
    expect(isCrossSiteBackground('http://[::ffff:192.168.1.10]/app', 'http://[::ffff:192.168.1.10]:8080/p.gif', 'image')).toBe(false)
    expect(isCrossSiteBackground('https://mail.example.com./inbox', 'https://cdn.example.com/logo.png', 'image')).toBe(false)
    expect(isCrossSiteBackground('http://localhost:3000/', 'http://intranet:3000/p.gif', 'image')).toBe(true)
  })
})
