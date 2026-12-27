import { describe, expect, it } from 'vitest'
import { orderedId } from './ordered-id.js'

describe('orderedId', () => {
  it('is a valid UUIDv7', () => {
    expect(orderedId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('sorts in generation order within the same millisecond and across them', () => {
    const ids = [
      ...Array.from({ length: 5000 }, () => orderedId(1_800_000_000_000)),
      ...Array.from({ length: 10 }, () => orderedId(1_800_000_000_005)),
    ]
    expect([...ids].sort()).toEqual(ids)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('never goes backwards when the clock does', () => {
    const a = orderedId(1_900_000_000_000)
    const b = orderedId(1_899_999_999_000)
    expect(b > a).toBe(true)
  })
})
