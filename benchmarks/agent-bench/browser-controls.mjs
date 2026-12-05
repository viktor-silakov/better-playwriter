// Negative controls exercise real UI actions in their own attempts on the reference server.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { chromium } from '../../playwright/packages/playwright-core/index.mjs'
import { score } from './tasks.mjs'

const origin = process.env.BENCH_URL
const browser = await chromium.launch({ channel: 'chromium', headless: true })
try {
  const page = await browser.newPage()
  async function check(app, task, attempt) {
    await page.evaluate(() => Promise.all(window.benchWrites))
    const events = fs
      .readFileSync(process.env.BENCH_LOG, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert(events.some((e) => e.attempt === attempt && e.task === task && e.trusted === true))
    assert.equal(score(app, events, { attempt })[task], false, app + '/' + task)
  }
  const city = randomUUID()
  await page.goto(origin + '/data?attempt=' + city)
  const table = page.getByRole('table').filter({ has: page.getByRole('button', { name: 'Population' }) })
  const wanted = table.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Berlin', exact: true }) })
  assert.notEqual(await table.getByRole('row').nth(1).getByRole('cell').first().innerText(), 'Berlin')
  await wanted.getByRole('button', { name: 'Pick' }).click()
  await check('data', 'city', city)

  const travel = randomUUID()
  await page.goto(origin + '/travel?attempt=' + travel)
  const draft = page.getByRole('cell', { name: 'Old draft', exact: true })
  const remove = async () => {
    await draft.click({ button: 'right' })
    await page.getByText('Delete', { exact: true }).click()
  }
  await remove()
  await page.getByRole('button', { name: 'Undo' }).click()
  await remove()
  assert.equal(await draft.count(), 0)
  await check('travel', 'undo', travel)
  const reservation = randomUUID()
  await page.goto(origin + '/dispatch?case=change-a&attempt=' + reservation)
  for (const id of ['P14', 'P27']) {
    await page.getByRole('button', { name: 'Reserve ' + id }).click()
    await page.getByRole('button', { name: 'Confirm' }).click()
    await page.evaluate(() => Promise.all(window.benchWrites))
    if (id === 'P14') await page.reload()
  }
  await check('change-a', 'dispatch', reservation)
  console.log('Browser controls rejected an unsorted row, a final deletion and an extra reservation across reload.')
} finally {
  await browser.close()
}
