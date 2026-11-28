import { describe, expect, it } from 'vitest'
import { askedControl, editDistance, nearName } from './missing-control.js'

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
})
