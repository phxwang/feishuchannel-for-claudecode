import { describe, expect, test } from 'bun:test'
import { stuckPaneCooldownMs } from './manager'

const BASE = 5 * 60_000
const MAX = 60 * 60_000

describe('stuckPaneCooldownMs', () => {
  test('first gap after a screenshot is the base cooldown', () => {
    expect(stuckPaneCooldownMs(1, BASE, MAX)).toBe(BASE)
  })
  test('each further screenshot doubles the gap', () => {
    expect(stuckPaneCooldownMs(2, BASE, MAX)).toBe(2 * BASE)
    expect(stuckPaneCooldownMs(3, BASE, MAX)).toBe(4 * BASE)
    expect(stuckPaneCooldownMs(4, BASE, MAX)).toBe(8 * BASE)
  })
  test('the gap is capped', () => {
    expect(stuckPaneCooldownMs(5, BASE, MAX)).toBe(MAX)
    expect(stuckPaneCooldownMs(50, BASE, MAX)).toBe(MAX)
  })
  test('nothing sent yet means no cooldown', () => {
    expect(stuckPaneCooldownMs(0, BASE, MAX)).toBe(0)
  })
})
