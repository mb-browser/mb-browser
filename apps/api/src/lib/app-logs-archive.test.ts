import { describe, expect, it } from 'vitest'
import {
  APP_LOG_ARCHIVE_PREFIX,
  APP_LOG_ARCHIVED_THROUGH_KEY,
  APP_LOG_COLD_RETENTION_MONTHS,
  APP_LOG_HOT_RETENTION_MS,
  archiveAppLogsMonth,
  archiveObjectKey,
  listAppLogArchives,
  previousUtcMonth,
  pruneColdAppLogArchives,
  pruneHotAppLogs,
} from './app-logs.js'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { createTestD1 } from '../test/sqlite-d1.js'
import { setAppSetting } from './app-settings.js'
import type { ObjectStore } from '../ports/object-store.js'

describe('previousUtcMonth', () => {
  it('previousUtcMonth for mid-September', () => {
    const r = previousUtcMonth(new Date('2026-09-16T12:00:00.000Z'))
    expect(r.yyyyMm).toBe('2026-08')
    expect(r.startIso).toBe('2026-08-01T00:00:00.000Z')
    expect(r.endIso).toBe('2026-09-01T00:00:00.000Z')
  })

  it('handles January → previous December', () => {
    const r = previousUtcMonth(new Date('2026-01-05T00:00:00.000Z'))
    expect(r.yyyyMm).toBe('2025-12')
    expect(r.startIso).toBe('2025-12-01T00:00:00.000Z')
    expect(r.endIso).toBe('2026-01-01T00:00:00.000Z')
  })
})

describe('archiveObjectKey', () => {
  it('builds backups/logs/{yyyyMm}.jsonl.gz', () => {
    expect(archiveObjectKey('2026-08')).toBe(`${APP_LOG_ARCHIVE_PREFIX}2026-08.jsonl.gz`)
  })
})

describe('archiveAppLogsMonth', () => {
  it('writes gzip jsonl, then marks the rows archived instead of deleting them', async () => {
    const deleted: string[] = [] // 被标记的区间起点
    const rows = [
      {
        id: '1',
        ts: '2026-08-10T10:00:00.000Z',
        level: 'warn',
        name: 'api',
        msg: 'hello',
        ctx_json: '{"browserId":"b1"}',
        browser_id: 'b1',
        created_at: '2026-08-10T10:00:00.000Z',
      },
      {
        id: '2',
        ts: '2026-08-20T11:00:00.000Z',
        level: 'error',
        name: 'api',
        msg: 'boom',
        ctx_json: null,
        browser_id: null,
        created_at: '2026-08-20T11:00:00.000Z',
      },
    ]

    const db = {
      prepare: (sql: string) => {
        if (sql.includes('SELECT')) {
          return {
            bind: () => ({
              all: async () => ({ results: rows }),
            }),
          }
        }
        if (sql.includes('UPDATE app_logs SET archived_at')) {
          return {
            bind: (...args: unknown[]) => ({
              run: async () => {
                deleted.push(String(args[1]))
                return { meta: { changes: rows.length } }
              },
            }),
          }
        }
        throw new Error(`unexpected sql: ${sql}`)
      },
    } as unknown as D1Database

    const bucket = createMockObjectStore()
    const range = previousUtcMonth(new Date('2026-09-16T12:00:00.000Z'))
    const result = await archiveAppLogsMonth(db, bucket, range.yyyyMm, range)

    expect(result.ok).toBe(true)
    expect(result.rowCount).toBe(2)
    expect(result.key).toBe(archiveObjectKey('2026-08'))
    expect(await bucket.head(result.key)).not.toBeNull()
    expect(deleted).toEqual([range.startIso])
  })

  it('skips put / mark when no rows (preserves existing archive)', async () => {
    const bucket = createMockObjectStore()
    const key = archiveObjectKey('2026-08')
    await bucket.put(key, new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: 'application/gzip' },
    })

    const db = {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [] }),
          run: async () => {
            throw new Error('mark should not run')
          },
        }),
      }),
    } as unknown as D1Database

    const range = previousUtcMonth(new Date('2026-09-16T12:00:00.000Z'))
    const result = await archiveAppLogsMonth(db, bucket, range.yyyyMm, range)
    expect(result.ok).toBe(true)
    expect(result.rowCount).toBe(0)
    const obj = await bucket.get(key)
    expect(obj).not.toBeNull()
    const body = new Uint8Array(await obj!.arrayBuffer())
    expect([...body]).toEqual([1, 2, 3])
  })

  it('does not mark rows archived when R2 put throws (ok:false)', async () => {
    let deleteRan = false
    const rows = [{
      id: '1',
      ts: '2026-08-10T10:00:00.000Z',
      level: 'warn',
      name: 'api',
      msg: 'hello',
      ctx_json: null,
      browser_id: null,
      created_at: '2026-08-10T10:00:00.000Z',
    }]

    const db = {
      prepare: (sql: string) => {
        if (sql.includes('SELECT')) {
          return {
            bind: () => ({
              all: async () => ({ results: rows }),
            }),
          }
        }
        if (sql.includes('UPDATE app_logs SET archived_at')) {
          return {
            bind: () => ({
              run: async () => {
                deleteRan = true
                return { meta: { changes: 1 } }
              },
            }),
          }
        }
        throw new Error(`unexpected sql: ${sql}`)
      },
    } as unknown as D1Database

    const bucket = {
      ...createMockObjectStore(),
      put: async () => {
        throw new Error('R2 put failed')
      },
    } as unknown as ObjectStore

    const range = previousUtcMonth(new Date('2026-09-16T12:00:00.000Z'))
    const result = await archiveAppLogsMonth(db, bucket, range.yyyyMm, range)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('R2 put failed')
    expect(result.rowCount).toBe(0)
    expect(deleteRan).toBe(false)
  })
})

describe('pruneHotAppLogs', () => {
  it('deletes archived rows older than the hot retention', async () => {
    const d1 = createTestD1()
    const nowMs = Date.parse('2026-09-16T00:00:00.000Z')
    const cutoff = new Date(nowMs - APP_LOG_HOT_RETENTION_MS).toISOString()
    const insert = (id: string, ts: string) => d1.raw.prepare(
      `INSERT INTO app_logs (id, ts, level, name, msg, created_at, archived_at) VALUES (?, ?, 'warn', 'api', 'm', ?, '2026-09-01T03:00:00.000Z')`,
    ).run(id, ts, ts)
    insert('older', new Date(Date.parse(cutoff) - 1000).toISOString())
    insert('newer', new Date(Date.parse(cutoff) + 1000).toISOString())

    const { deleted } = await pruneHotAppLogs(d1, nowMs)
    expect(deleted).toBe(1)
    expect(d1.raw.prepare('SELECT id FROM app_logs').all()).toEqual([{ id: 'newer' }])
  })
})

describe('pruneColdAppLogArchives', () => {
  it(`deletes archives older than ${APP_LOG_COLD_RETENTION_MONTHS} months`, async () => {
    const bucket = createMockObjectStore()
    await bucket.put(archiveObjectKey('2025-08'), 'old')
    await bucket.put(archiveObjectKey('2025-09'), 'keep-edge')
    await bucket.put(archiveObjectKey('2026-08'), 'recent')

    const { deleted } = await pruneColdAppLogArchives(
      bucket,
      new Date('2026-09-16T00:00:00.000Z'),
    )
    expect(deleted).toBe(1)
    expect(await bucket.head(archiveObjectKey('2025-08'))).toBeNull()
    expect(await bucket.head(archiveObjectKey('2025-09'))).not.toBeNull()
    expect(await bucket.head(archiveObjectKey('2026-08'))).not.toBeNull()
  })
})

describe('listAppLogArchives', () => {
  it('lists yyyyMm keys newest first', async () => {
    const bucket = createMockObjectStore()
    await bucket.put(archiveObjectKey('2026-07'), 'a')
    await bucket.put(archiveObjectKey('2026-08'), 'bb')
    await bucket.put(`${APP_LOG_ARCHIVE_PREFIX}notes.txt`, 'ignore')

    const items = await listAppLogArchives(bucket)
    expect(items.map(i => i.yyyyMm)).toEqual(['2026-08', '2026-07'])
    expect(items[0]!.key).toBe(archiveObjectKey('2026-08'))
    expect(items[0]!.size).toBeGreaterThan(0)
  })
})
