import { describe, expect, it } from 'vitest'
import { assertNoActiveBrowserInstances } from './browser-snapshots.js'
import { setAppSetting } from './app-settings.js'
import {
  RUNTIME_RETENTION_DAYS_KEY,
  pruneRuntimeTables,
} from './runtime-retention.js'
import { createSqliteD1, type SqliteD1 } from '../test/sqlite-d1.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-09-16T03:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

function setup(): SqliteD1 {
  const d1 = createSqliteD1()
  d1.raw.prepare(`INSERT INTO browsers (id, name, r2_prefix, created_at, updated_at) VALUES ('b1','b1','browsers/b1','','')`).run()
  return d1
}

function insertInstance(d1: SqliteD1, id: string, status: string, heartbeatMs: number, updatedMs = heartbeatMs): void {
  d1.raw.prepare(
    `INSERT INTO instances (id, browser_id, machine_id, platform, status, last_heartbeat_at, created_at, updated_at)
     VALUES (?, 'b1', 'm', 'linux', ?, ?, ?, ?)`,
  ).run(id, status, iso(heartbeatMs), iso(heartbeatMs), iso(updatedMs))
}

describe('assertNoActiveBrowserInstances', () => {
  it('ignores running instances whose heartbeat is stale', async () => {
    const d1 = setup()
    insertInstance(d1, 'crashed', 'running', Date.now() - 10 * 60_000)
    await expect(assertNoActiveBrowserInstances(d1, 'b1')).resolves.toBeUndefined()
  })

  it('still rejects a running instance with a fresh heartbeat', async () => {
    const d1 = setup()
    insertInstance(d1, 'alive', 'running', Date.now() - 10_000)
    await expect(assertNoActiveBrowserInstances(d1, 'b1')).rejects.toThrow(/running instances/)
  })
})

describe('pruneRuntimeTables', () => {
  it('stops >24h stale running instances and deletes stopped instances older than 30 days', async () => {
    const d1 = setup()
    insertInstance(d1, 'stale-running', 'running', NOW - 25 * 60 * 60 * 1000)
    insertInstance(d1, 'fresh-running', 'running', NOW - 60_000)
    insertInstance(d1, 'old-stopped', 'stopped', NOW - 31 * DAY)
    insertInstance(d1, 'recent-stopped', 'stopped', NOW - 5 * DAY)

    const result = await pruneRuntimeTables(d1, NOW)
    expect(result.instancesStopped).toBe(1)
    expect(result.instancesDeleted).toBe(1)
    const rows = d1.raw.prepare('SELECT id, status FROM instances ORDER BY id').all() as Array<{ id: string, status: string }>
    expect(rows).toEqual([
      { id: 'fresh-running', status: 'running' },
      { id: 'recent-stopped', status: 'stopped' },
      { id: 'stale-running', status: 'stopped' },
    ])
  })

  it('prunes sync_log / takeover_requests past retention (default 180 days, configurable)', async () => {
    const d1 = setup()
    const log = (id: string, ms: number) => d1.raw.prepare(
      `INSERT INTO sync_log (id, browser_id, instance_id, action, created_at) VALUES (?, 'b1', 'i', 'push', ?)`,
    ).run(id, iso(ms))
    const takeover = (id: string, ms: number) => d1.raw.prepare(
      `INSERT INTO takeover_requests (id, browser_id, from_instance_id, to_instance_id, created_at) VALUES (?, 'b1', 'a', 'b', ?)`,
    ).run(id, iso(ms))
    log('old', NOW - 181 * DAY)
    log('mid', NOW - 100 * DAY)
    takeover('old', NOW - 200 * DAY)
    takeover('new', NOW - DAY)

    const first = await pruneRuntimeTables(d1, NOW)
    expect(first.syncLogDeleted).toBe(1)
    expect(first.takeoverRequestsDeleted).toBe(1)

    await setAppSetting(d1, RUNTIME_RETENTION_DAYS_KEY, '90')
    const second = await pruneRuntimeTables(d1, NOW)
    expect(second.retentionDays).toBe(90)
    expect(second.syncLogDeleted).toBe(1)
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM sync_log').get()).toEqual({ n: 0 })
  })

  it('deletes rate-limit buckets and login counters that expired more than a day ago', async () => {
    const d1 = setup()
    const bucket = (key: string, startedMs: number) =>
      d1.raw.prepare('INSERT INTO rate_limit_buckets (bucket_key, window_started_at, count) VALUES (?, ?, 3)').run(key, startedMs)
    const lockout = (key: string, windowMs: number | null, lockedUntil: number | null) =>
      d1.raw.prepare('INSERT INTO login_lockouts (username, fail_count, locked_until, window_started_at) VALUES (?, 4, ?, ?)').run(key, lockedUntil, windowMs)

    bucket('old', NOW - DAY - 60_000)
    bucket('recent', NOW - 60 * 60_000)
    lockout('expired-window', NOW - 2 * DAY, null)
    lockout('expired-lock', NOW - 3 * DAY, NOW - 2 * DAY)
    lockout('pre-0017-unlocked', null, null)
    lockout('pre-0017-expired-lock', null, NOW - 2 * DAY)
    lockout('recent-window', NOW - 60 * 60_000, null)
    lockout('old-window-recent-lock', NOW - 2 * DAY, NOW - 60 * 60_000)
    lockout('still-locked', NOW - 2 * DAY, NOW + 60_000)
    lockout('pre-0017-still-locked', null, NOW + 60_000)

    const result = await pruneRuntimeTables(d1, NOW)
    expect(result.rateLimitBucketsDeleted).toBe(1)
    expect(result.loginLockoutsDeleted).toBe(4)
    expect(d1.raw.prepare('SELECT bucket_key AS k FROM rate_limit_buckets').all()).toEqual([{ k: 'recent' }])
    expect((d1.raw.prepare('SELECT username AS k FROM login_lockouts ORDER BY username').all() as Array<{ k: string }>).map(r => r.k))
      .toEqual(['old-window-recent-lock', 'pre-0017-still-locked', 'recent-window', 'still-locked'])
  })
})
