import { describe, expect, it } from 'vitest'
import { clampTokenTtlSeconds } from './app-settings.js'

describe('app-settings helpers', () => {
  it('clamps token TTL into allowed range', () => {
    expect(clampTokenTtlSeconds(Number.NaN)).toBe(7_200)
    expect(clampTokenTtlSeconds(10)).toBe(300)
    expect(clampTokenTtlSeconds(999_999)).toBe(86_400)
    expect(clampTokenTtlSeconds(3_600)).toBe(3_600)
  })
})
