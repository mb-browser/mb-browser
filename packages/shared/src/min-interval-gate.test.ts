import { describe, expect, it } from 'vitest'
import { createMinIntervalGate } from './min-interval-gate.js'

describe('createMinIntervalGate', () => {
  it('lets the first call through and rejects calls inside the interval', () => {
    let now = 1_000
    const gate = createMinIntervalGate(60_000, () => now)
    expect(gate.tryEnter()).toBe(true)
    now += 59_999
    expect(gate.tryEnter()).toBe(false)
    now += 1
    expect(gate.tryEnter()).toBe(true)
    expect(gate.tryEnter()).toBe(false)
  })

  it('does not lock up when the clock moves backwards', () => {
    let now = 1_000_000
    const gate = createMinIntervalGate(60_000, () => now)
    expect(gate.tryEnter()).toBe(true)
    now = 5
    expect(gate.tryEnter()).toBe(true)
  })
})
