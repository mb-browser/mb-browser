import { describe, expect, it, vi } from 'vitest'
import { DB_BACKUP_LAST_AT_KEY, DB_BACKUP_LAST_OK_KEY } from './database-backup.js'
import {
  collectAdminMetrics,
  collectSyncSessionDurations,
  percentile,
  STALE_HEARTBEAT_MS,
  isHeartbeatStale,
} from './metrics.js'

describe('isHeartbeatStale', () => {
  const now = Date.parse('2026-09-16T12:00:00.000Z')

  it('is false when heartbeat is within threshold', () => {
    const at = new Date(now - STALE_HEARTBEAT_MS + 1).toISOString()
    expect(isHeartbeatStale(at, now)).toBe(false)
  })

  it('is true when heartbeat is older than threshold', () => {
    const at = new Date(now - STALE_HEARTBEAT_MS - 1).toISOString()
    expect(isHeartbeatStale(at, now)).toBe(true)
  })

  it('is true at exact threshold boundary', () => {
    const at = new Date(now - STALE_HEARTBEAT_MS).toISOString()
    expect(isHeartbeatStale(at, now)).toBe(true)
  })

  it('treats invalid timestamp as stale', () => {
    expect(isHeartbeatStale('not-a-date', now)).toBe(true)
  })
})

describe('percentile', () => {
  it('returns null for empty input and nearest-rank values', () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([1000], 0.5)).toBe(1000)
    expect(percentile([1000, 5000, 10_000], 0.5)).toBe(5000)
    expect(percentile([1000, 5000, 10_000], 0.95)).toBe(10_000)
    expect(percentile([1000, 5000], 0)).toBe(1000)
    expect(percentile([1000, 5000], 1)).toBe(5000)
  })
})

describe('collectSyncSessionDurations', () => {
  function row(minute: number, second: number, action: 'lock_acquire' | 'lock_release') {
    return {
      browser_id: 'b1',
      instance_id: 'i1',
      action,
      created_at: `2026-11-22T10:0${minute}:${String(second).padStart(2, '0')}.000Z`,
    }
  }

  it('pairs acquire/release sequentially and ignores duplicate acquires', async () => {
    const all = vi.fn(async () => ({
      results: [
        // 没有 open 会话的 release 忽略
        row(0, 0, 'lock_release'),
        // 未 release 的重复 acquire 丢弃前一段，避免一对多配对
        row(0, 1, 'lock_acquire'),
        row(0, 2, 'lock_acquire'),
        row(0, 3, 'lock_release'),
        row(0, 4, 'lock_acquire'),
        row(0, 8, 'lock_release'),
        // 只有 acquire、没有 release
        row(0, 9, 'lock_acquire'),
      ],
    }))
    const db = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all })) })),
    } as unknown as D1Database

    const stats = await collectSyncSessionDurations(db, '2026-11-22T00:00:00.000Z')
    expect(stats).toEqual({ count: 2, p50Ms: 1000, p95Ms: 4000 })
  })
})

describe('collectAdminMetrics', () => {
  /** 按 SQL 片段路由的 D1 桩：覆盖 AdminMetrics 当前对外字段（不含启动/代理失败率）。 */
  function createDb(overrides: {
    active: number
    stale: number
    syncFail: number
    errorTotal: number
    topEvents: Array<{ event: string, n: number }>
    lastBackupAt: string | null
    lastBackupOk: string | null
  }): D1Database {
    return {
      prepare(sql: string) {
        let binds: unknown[] = []
        const statement = {
          bind(...args: unknown[]) {
            binds = args
            return statement
          },
          async first() {
            if (sql.includes('last_heartbeat_at <'))
              return { n: overrides.stale }
            if (sql.includes('FROM instances'))
              return { n: overrides.active }
            if (sql.includes('action LIKE'))
              return { n: overrides.syncFail }
            if (sql.includes('COUNT(*) AS n FROM app_logs'))
              return { n: overrides.errorTotal }
            if (sql.includes('FROM app_settings')) {
              const key = binds[0]
              if (key === DB_BACKUP_LAST_AT_KEY)
                return overrides.lastBackupAt == null ? null : { value: overrides.lastBackupAt }
              if (key === DB_BACKUP_LAST_OK_KEY)
                return overrides.lastBackupOk == null ? null : { value: overrides.lastBackupOk }
              return null
            }
            return null
          },
          async all() {
            if (sql.includes('COALESCE(event, name)'))
              return { results: overrides.topEvents }
            return { results: [] }
          },
          async run() {
            return { success: true }
          },
        }
        return statement
      },
    } as unknown as D1Database
  }

  it('aggregates active/stale instances, sync failures, errors, and D1 backup state', async () => {
    const db = createDb({
      active: 3,
      stale: 1,
      syncFail: 7,
      errorTotal: 5,
      topEvents: [{ event: 'browser.launch.fail', n: 4 }],
      lastBackupAt: '2026-11-24T02:00:00.000Z',
      lastBackupOk: '0',
    })

    const metrics = await collectAdminMetrics(db, Date.parse('2026-11-24T03:00:00.000Z'))
    expect(metrics).toEqual({
      activeInstanceCount: 3,
      staleHeartbeatCount: 1,
      syncFailCount24h: 7,
      errorCount24h: 5,
      topErrorEvents24h: [{ event: 'browser.launch.fail', count: 4 }],
      syncSessionDuration: { count: 0, p50Ms: null, p95Ms: null },
      lastDbBackupAt: '2026-11-24T02:00:00.000Z',
      lastDbBackupOk: false,
    })
  })

  it('returns null backup state when app settings are absent', async () => {
    const db = createDb({
      active: 0,
      stale: 0,
      syncFail: 0,
      errorTotal: 0,
      topEvents: [],
      lastBackupAt: null,
      lastBackupOk: null,
    })

    const metrics = await collectAdminMetrics(db, Date.parse('2026-11-24T03:00:00.000Z'))
    expect(metrics.lastDbBackupAt).toBeNull()
    expect(metrics.lastDbBackupOk).toBeNull()
  })
})
