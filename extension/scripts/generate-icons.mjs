// Draws the extension's action and store icons from the SVG below into icons/icon-<state>-<size>.png.
// Run from the repository root after changing a shape or color: node extension/scripts/generate-icons.mjs
// It renders with the local Chrome through the playwright-core build in the playwriter package.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.join(here, '..', 'icons')
const require = createRequire(path.join(here, '..', '..', 'playwriter', 'package.json'))
const { chromium } = require('@xmorse/playwright-core')

// Each state has its own gradient, so states differ in the 16 px toolbar icon, not only through the badge.
const gradients = {
  brand: ['#3b82f6', '#1d4ed8'],
  idle: ['#8b9bb8', '#56657f'],
  connecting: ['#fbbf24', '#ea580c'],
  connected: ['#22c55e', '#0d9488'],
  running: ['#8b5cf6', '#4f46e5'],
  waiting: ['#f472b6', '#db2777'],
  error: ['#f87171', '#b91c1c'],
  restricted: ['#cbd5e1', '#94a3b8'],
  replaced: ['#fb7185', '#be123c'],
}

const cursor =
  '<path d="M36 26l58 30-25 8 16 30-13 7-16-30-20 19z" fill="#fff" stroke="rgba(0,0,0,.25)" stroke-width="3" stroke-linejoin="round"/>'

// A small mark tells a state apart without its color. Marks sit top right: Chrome draws the badge bottom right.
const marks = {
  connecting:
    '<circle cx="98" cy="30" r="14" fill="none" stroke="#fff" stroke-width="8" stroke-dasharray="48 40" stroke-linecap="round"/>',
  running: '<path d="M18 52h12M14 66h14M20 80h10" stroke="#fff" stroke-width="7" stroke-linecap="round"/>',
  waiting: '<circle cx="80" cy="28" r="7" fill="#fff"/><circle cx="104" cy="28" r="7" fill="#fff"/>',
  restricted: '<path d="M20 108L108 20" stroke="#fff" stroke-width="10" stroke-linecap="round"/>',
}

function svg(state) {
  const [from, to] = gradients[state]
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>`,
    '</linearGradient></defs>',
    // The tile fills the whole square with small corners, so it reads larger than the round icons beside it.
    '<rect x="0" y="0" width="128" height="128" rx="20" fill="url(#g)"/>',
    cursor,
    marks[state] || '',
    '</svg>',
  ].join('')
}

const sizes = [16, 32, 48, 128]
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const page = await browser.newPage()
  for (const state of Object.keys(gradients)) {
    for (const size of sizes) {
      await page.setViewportSize({ width: size, height: size })
      await page.setContent(
        `<html><body style="margin:0;background:transparent">${svg(state).replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`,
      )
      const file = path.join(outDir, `icon-${state}-${size}.png`)
      await page.locator('svg').screenshot({ path: file, omitBackground: true })
    }
  }
} finally {
  await browser.close()
}
console.log(`Wrote ${Object.keys(gradients).length * sizes.length} icons to ${path.relative(process.cwd(), outDir)}`)
