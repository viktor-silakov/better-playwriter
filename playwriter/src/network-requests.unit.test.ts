import { describe, expect, it } from 'vitest'
import { isForeignTracker } from './network-requests.js'

describe('isForeignTracker', () => {
  it('ignores analytics of another site but not the site itself or a look-alike host', () => {
    expect(isForeignTracker('https://mail.example.com/inbox', 'https://www.google-analytics.com/g/collect')).toBe(true)
    expect(isForeignTracker('https://mail.example.com/inbox', 'https://ads.example.net/pixel')).toBe(true)
    expect(isForeignTracker('https://mail.example.com/inbox', 'https://uploads.example.net/file')).toBe(false)
    expect(isForeignTracker('https://www.linkedin.com/feed/', 'https://www.linkedin.com/voyager/api/feed')).toBe(false)
    expect(isForeignTracker('https://mail.example.com/inbox', 'https://mail.example.com/api/messages')).toBe(false)
  })
})
