import { describe, expect, it } from 'vitest'
import {
  serializeLogCtx,
  extractBrowserId,
  buildAppLogFilters,
  APP_LOG_CTX_MAX_BYTES,
} from './app-logs.js'

describe('serializeLogCtx', () => {
  it('truncates oversized json', () => {
    const big = { x: 'a'.repeat(APP_LOG_CTX_MAX_BYTES) }
    const s = serializeLogCtx(big)
    expect(s.length).toBeLessThanOrEqual(APP_LOG_CTX_MAX_BYTES)
  })
})

describe('extractBrowserId', () => {
  it('reads browserId string', () => {
    expect(extractBrowserId({ browserId: 'b1' })).toBe('b1')
    expect(extractBrowserId({})).toBeNull()
  })
})

describe('buildAppLogFilters', () => {
  it('builds level and q filters', () => {
    const { sql, binds } = buildAppLogFilters({ level: 'error', q: 'fail' })
    expect(sql).toContain('level = ?')
    expect(sql).toContain('LOWER(msg) LIKE LOWER(?)')
    expect(binds).toContain('error')
    expect(binds).toContain('%fail%')
  })

  it('builds browserId, time range, and cursor filters', () => {
    const { sql, binds } = buildAppLogFilters({
      browserId: 'b1',
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-02-01T00:00:00.000Z',
      beforeTs: '2026-01-15T12:00:00.000Z',
      beforeId: 'abc',
    })
    expect(sql).toContain('browser_id = ?')
    expect(sql).toContain('ts >= ?')
    expect(sql).toContain('ts <= ?')
    expect(sql).toContain('(ts < ? OR (ts = ? AND id < ?))')
    expect(binds).toEqual([
      'b1',
      '2026-01-01T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z',
      '2026-01-15T12:00:00.000Z',
      '2026-01-15T12:00:00.000Z',
      'abc',
    ])
  })

  it('builds event/trace/user filters', () => {
    const { sql, binds } = buildAppLogFilters({
      event: 'api.request.fail',
      traceId: 'trace-1',
      userId: 'u1',
    })
    expect(sql).toContain('event = ?')
    expect(sql).toContain('trace_id = ?')
    expect(sql).toContain('user_id = ?')
    expect(binds).toEqual(['api.request.fail', 'trace-1', 'u1'])
  })
})
