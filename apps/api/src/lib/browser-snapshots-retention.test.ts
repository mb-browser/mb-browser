import { describe, expect, it } from 'vitest'
import { clampSnapshotMaxCount, resolveSnapshotMaxCount } from './snapshot-settings.js'

describe('snapshot retention helpers', () => {
  it('clamps snapshot max count into 5–100', () => {
    expect(clampSnapshotMaxCount(3)).toBe(5)
    expect(clampSnapshotMaxCount(20)).toBe(20)
    expect(clampSnapshotMaxCount(999)).toBe(100)
  })

  it('falls back to default for non-finite values', () => {
    expect(clampSnapshotMaxCount(Number.NaN)).toBe(20)
    expect(clampSnapshotMaxCount(Number.POSITIVE_INFINITY)).toBe(20)
  })

  it('resolves raw app_settings strings via clamp', () => {
    expect(resolveSnapshotMaxCount(null)).toBe(20)
    expect(resolveSnapshotMaxCount('')).toBe(20)
    expect(resolveSnapshotMaxCount('3')).toBe(5)
    expect(resolveSnapshotMaxCount('50')).toBe(50)
    expect(resolveSnapshotMaxCount('999')).toBe(100)
  })
})
