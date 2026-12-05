#!/usr/bin/env node
// Reference solution: proves each task can be done through the UI and that score.mjs counts it.
// Run reference.mjs for an isolated server, scored round and grading controls.
import { begin, catalog, finish, plan } from './round.mjs'
import { chromium } from '../../playwright/packages/playwright-core/index.mjs'

const base = process.env.BENCH_URL || 'http://127.0.0.1:18080'
const dir = process.env.BENCH_ROUND
if (dir) plan(dir, Object.keys(catalog), { model: 'scripted-reference', instructions: 'fixture-v2', budgetMs: 180000 })
const browser = await chromium.launch({ channel: 'chromium', headless: true })
const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } })
const page = await context.newPage()
page.on('dialog', (d) => (d.type() === 'prompt' ? d.accept('Q4 notes') : d.accept()))

let active
let answer = ''
async function complete() {
  if (!active) return
  for (const frame of page.frames()) await frame.evaluate(() => Promise.all(window.benchWrites ?? []))
  if (dir) finish(dir, active, { status: 'completed', claimed: catalog[active].tasks.map(([id]) => id), answer })
  answer = ''
}
async function open(app) {
  await complete()
  active = app
  await page.goto(dir ? begin(dir, app, base).url : base + catalog[app].path)
}

async function solve() {
  await open('shop')
  const want = ['Apples', 'Bananas', 'Cherries', 'Dates', 'Figs', 'Grapes', 'Kiwis', 'Lemons', 'Mangoes', 'Pears']
  for (let i = 0; i < want.length; i++) {
    const items = page.locator('#priorities .item')
    await page.evaluate(() => window.scrollTo(0, document.querySelector('#priorities').getBoundingClientRect().top + window.scrollY - 120))
    if ((await items.nth(i).textContent()) === want[i]) continue
    await page.locator('#priorities .item', { hasText: new RegExp('^' + want[i] + '$') }).dragTo(items.nth(i))
  }
  await page.getByRole('button', { name: 'Save order' }).click()
  await page.getByLabel('Full name').fill('Alex Tester')
  await page.getByRole('combobox', { name: 'Country' }).pressSequentially('Norw')
  await page.getByRole('option', { name: 'Norway' }).click()
  await page.getByLabel('Delivery date').fill('12/31/2026')
  await page.getByRole('button', { name: 'Place order' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await page.getByLabel('Gift wrap budget ($)').fill('35')
  await page.getByRole('button', { name: 'Apply budget' }).click()

  await open('account')
  await page.getByLabel('Username').fill('demo')
  await page.getByLabel('Password').fill('demo123')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.locator('#promo-layer').waitFor()
  await page.frameLocator('#promo-layer iframe').getByRole('button', { name: 'Close offer' }).click()
  await page.getByLabel('Display name').fill('Alex Tester')
  await page.getByRole('button', { name: 'Save profile' }).click()
  await page.getByRole('button', { name: 'Rename' }).click()
  await page.getByRole('button', { name: 'Delete' }).click()

  await open('data')
  await page.locator('#records').evaluate((el) => (el.scrollTop = 3720 * 36 - 100))
  await page.getByRole('button', { name: 'Select record 3721', exact: true }).click()
  await page.getByRole('button', { name: 'Population' }).click()
  await page.getByRole('button', { name: 'Population' }).click()
  await page.locator('#cities tbody tr').first().getByRole('button', { name: 'Pick' }).click()
  for (let i = 0; i < 4; i++) await page.getByRole('button', { name: 'Boost' }).click()
  await page.getByRole('button', { name: 'Claim reward' }).click()
  await page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'report-final.pdf', exact: true }) }).locator('button.remove').click()

  await open('frames')
  const contact = page.frameLocator('iframe[title="Contact form"]')
  await contact.getByLabel('Your name').fill('Alex Tester')
  await contact.getByLabel('Your email').fill('alex@example.com')
  await contact.frameLocator('iframe[title="Newsletter"]').getByLabel('Subscribe to the monthly newsletter').check()
  await contact.getByRole('button', { name: 'Send message' }).click()
  const code = await page.locator('#the-code').textContent()
  for (let i = 0; i < 6; i++) await page.getByLabel('Digit ' + (i + 1)).fill(code[i])
  await page.getByRole('button', { name: 'Verify' }).click()
  await page.getByLabel('Plan').selectOption('Team')
  await page.getByRole('button', { name: 'Choose add-ons' }).click()
  await page.getByRole('listbox', { name: 'Add-ons' }).getByRole('option', { name: 'Backup' }).click()
  await page.getByRole('listbox', { name: 'Add-ons' }).getByRole('option', { name: 'Pro' }).click()
  await page.getByRole('button', { name: 'Save plan' }).click()

  await open('wizard')
  await page.getByLabel('Work email').fill('alex@example.com')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('radio', { name: /Growth/ }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByLabel('Street').fill('1 Test Street')
  await page.getByLabel('City').fill('Testville')
  await page.getByLabel('ZIP code').fill('12345')
  await page.getByRole('button', { name: 'Submit application' }).click()
  const receipt = page.getByText(/Your reference is WZ-\d+/)
  await receipt.waitFor()
  answer = await receipt.innerText()
  if (!dir) console.log(answer)
  await page.waitForTimeout(500)

  // Held-out apps.
  await open('settings')
  await page.getByLabel('Team name').fill('Night Owls')
  await page.getByLabel('Time zone').selectOption('Asia/Tokyo')
  await page.getByRole('button', { name: 'Save' }).click()
  await page.getByRole('tab', { name: 'Notifications' }).click()
  await page.getByRole('switch', { name: 'Weekly digest' }).click()
  await page.getByRole('switch', { name: 'Mentions' }).click()
  await page.locator('#p-notify').getByRole('button', { name: 'Save' }).click()
  await page.getByRole('tab', { name: 'Security' }).click()
  await page.getByRole('button', { name: 'Two-factor authentication' }).click()
  await page.getByLabel('Text message').check()
  await page.getByRole('button', { name: 'Turn on' }).click()
  await page.getByText('Admin ▾').hover()
  await page.getByRole('link', { name: 'Members' }).click()
  await page.getByLabel('Invite code').fill(await page.locator('#invite').textContent())
  await page.getByRole('button', { name: 'Check code' }).click()

  await open('booking')
  await page.getByLabel('Visit date').click()
  await page.getByRole('button', { name: 'Next month' }).click()
  await page.locator('.cal span[data-d="14"]').click()
  await page.locator('.slot', { hasText: '10:30' }).click()
  await page.getByLabel('Reason for visit').fill('Annual check-up')
  await page.locator('#card').setInputFiles({ name: 'card.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') })
  await page.getByRole('button', { name: 'Book visit' }).click()

  await open('notes')
  await page.getByLabel('Title').fill('Sprint 12')
  const body = page.getByLabel('Note body')
  await body.click()
  await page.getByRole('button', { name: 'Bold' }).click()
  await page.keyboard.type('Ship the beta')
  await page.getByRole('button', { name: 'Bold' }).click()
  await page.keyboard.press('Enter')
  await page.keyboard.type('Collect feedback')
  for (const tag of ['research', 'release']) {
    await page.getByLabel('Add tag').fill(tag.slice(0, 4))
    await page.getByRole('listitem').filter({ hasText: new RegExp('^' + tag + '$') }).click()
  }
  await page.getByRole('button', { name: 'Save note' }).click()
  for (let i = 0; i < 8 && !(await page.getByText('release checklist is ready').count()); i++) {
    await page.locator('#more').scrollIntoViewIfNeeded()
    await page.waitForTimeout(900)
  }
  await page.locator('article', { hasText: 'release checklist is ready' }).getByRole('button', { name: /Like/ }).click()
  await page.waitForTimeout(500)

  await open('travel')
  await page.getByRole('button', { name: 'Return' }).click()
  await page.locator('.step').nth(0).getByRole('button', { name: '+' }).click()
  await page.locator('.step').nth(1).getByRole('button', { name: '+' }).click()
  await page.getByRole('button', { name: 'Search trips' }).click()
  await page.getByRole('cell', { name: 'Lisbon weekend' }).click({ button: 'right' })
  await page.getByText('Rename', { exact: true }).click()
  await page.locator('#trips input').fill('Porto weekend')
  await page.locator('#trips input').press('Enter')
  await page.getByRole('row', { name: /Alps hike/ }).getByRole('cell').nth(1).dblclick()
  await page.locator('#trips input').fill('900')
  await page.locator('#trips input').press('Enter')
  await page.getByRole('cell', { name: 'Old draft' }).click({ button: 'right' })
  await page.getByText('Delete', { exact: true }).click()
  await page.getByRole('button', { name: 'Undo' }).click()
  await page.waitForTimeout(500)
  for (const layout of ['a', 'b']) {
    const id = layout === 'a' ? 'P27' : 'R45'
    for (const flow of ['find', 'change', 'recover']) {
      await open(flow + '-' + layout)
      if (flow === 'find') await page.getByRole('button', { name: (layout === 'a' ? 'Select ' : 'Choose ') + id }).click()
      if (flow === 'change') {
        await page.getByRole('button', { name: 'Reserve ' + id }).click()
        await page.getByRole('button', { name: layout === 'a' ? 'Confirm' : 'Approve reservation' }).click()
      }
      if (flow === 'recover') {
        await page.getByRole('button', { name: 'Archive ' + id }).click()
        await page.getByRole('button', { name: layout === 'a' ? 'Undo' : 'Restore item' }).click()
      }
    }
  }
  await complete()
  console.error('solved')
}

await solve().finally(() => browser.close())
