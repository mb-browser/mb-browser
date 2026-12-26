import { describe, expect, it } from 'vitest'
import { insertSyncLog, isoNow } from './sync-log.js'

describe('isoNow', () => {
  it('returns ISO-8601 UTC', () => {
    expect(isoNow(new Date('2026-09-16T12:00:00.000Z'))).toBe('2026-09-16T12:00:00.000Z')
  })
})

describe('insertSyncLog', () => {
  it('binds explicit ISO created_at for metrics windows', async () => {
    const binds: unknown[][] = []
    const db = {
      prepare: () => ({
        bind: (...args: unknown[]) => {
          binds.push(args)
          return { run: async () => ({ success: true }) }
        },
      }),
    } as unknown as D1Database

    const at = '2026-09-16T11:30:00.000Z'
    await insertSyncLog(db, 'b1', 'i1', 'materialize_fail', 'too_large', at)

    expect(binds).toHaveLength(1)
    expect(binds[0]).toEqual([
      expect.any(String),
      'i1',
      'materialize_fail',
      'too_large',
      at,
      'b1',
    ])
    // ISO 字符串在同一天内排在 sqlite datetime('now') 之前，便于与 metrics since24h 做字符串比较
    const since24h = '2026-09-16T08:00:00.000Z'
    expect(at >= since24h).toBe(true)
    expect('2026-09-16 11:30:00' >= since24h).toBe(false)
  })
})
