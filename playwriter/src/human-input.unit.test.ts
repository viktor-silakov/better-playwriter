import { describe, expect, it, test } from 'vitest'
import { aimOffset, createHumanInput, shouldHumanizeInput } from './human-input.js'

test('input is humanized by the session and its browser, never by the site', () => {
  // A browser with a window holds a person's sign-ins; an old extension does not say, and counts as one
  expect(shouldHumanizeInput({ patchright: false, headless: false })).toBe(true)
  expect(shouldHumanizeInput({ patchright: false })).toBe(true)
  // A headless test browser stays fast unless the session asks for Patchright
  expect(shouldHumanizeInput({ patchright: false, headless: true })).toBe(false)
  expect(shouldHumanizeInput({ patchright: true, headless: true })).toBe(true)
  // --human-input wins both ways
  expect(shouldHumanizeInput({ patchright: false, headless: false, humanInput: false })).toBe(false)
  expect(shouldHumanizeInput({ patchright: true, headless: false, humanInput: false })).toBe(false)
  expect(shouldHumanizeInput({ patchright: false, headless: true, humanInput: true })).toBe(true)
})

describe('aimOffset', () => {
  it('stays inside a thin rotated element and skips other points', () => {
    // 200x4 px element rotated 45 degrees, as DOM.getContentQuads reports it
    const s = Math.SQRT1_2
    const corners = [
      [-100 * s + 2 * s, -100 * s - 2 * s],
      [100 * s + 2 * s, 100 * s - 2 * s],
      [100 * s - 2 * s, 100 * s + 2 * s],
      [-100 * s - 2 * s, -100 * s + 2 * s],
    ].map(([x, y]) => [x + 300, y + 300])
    const quad = corners.flat()
    const along = { x: s, y: s }
    const across = { x: -s, y: s }
    for (let i = 0; i < 2000; i++) {
      const offset = aimOffset({ point: { x: 300, y: 300 }, quads: [quad] })
      // Distance from the center along each element axis
      expect(Math.abs(offset.x * along.x + offset.y * along.y)).toBeLessThanOrEqual(10)
      expect(Math.abs(offset.x * across.x + offset.y * across.y)).toBeLessThanOrEqual(0.8 + 1e-9)
    }
    expect(aimOffset({ point: { x: 310, y: 300 }, quads: [quad] })).toEqual({ x: 0, y: 0 })
  })
})

describe('createHumanInput.runInput', () => {
  it('serializes forwarding of back-to-back inputs on the same tab', async () => {
    const humanInput = createHumanInput({})
    const events: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const first = humanInput.runInput({
      extensionId: 'ext-1',
      sessionId: 'tab-1',
      input: { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', text: 'a' } },
      root: true,
      send: async () => undefined,
      forward: async () => {
        events.push('first:start')
        await firstGate
        events.push('first:end')
        return 'first'
      },
    })

    const second = humanInput.runInput({
      extensionId: 'ext-1',
      sessionId: 'tab-1',
      input: { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', text: 'a' } },
      root: true,
      send: async () => undefined,
      forward: async () => {
        events.push('second:start')
        return 'second'
      },
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events).toEqual(['first:start'])
    releaseFirst()

    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
    expect(events).toEqual(['first:start', 'first:end', 'second:start'])
  })
})
