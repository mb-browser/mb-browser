import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  APP_LOG_ARCHIVED_THROUGH_KEY,
  archiveAppLogsMonth,
  archiveObjectKey,
  archivePendingAppLogMonths,
  pruneHotAppLogs,
} from './app-logs.js'
import { getAppSetting } from './app-settings.js'
import { createMockR2Bucket } from '../test/mock-r2-bucket.js'
import { createSqliteD1 } from '../test/sqlite-d1.js'

function insertLog(d1: ReturnType<typeof createSqliteD1>, id: string, ts: string): void {
  d1.raw.prepare(
    `INSERT INTO app_logs (id, ts, level, name, msg, created_at) VALUES (?, ?, 'warn', 'api', ?, ?)`,
  ).run(id, ts, `msg-${id}`, ts)
}

const count = (d1: ReturnType<typeof createSqliteD1>) =>
  (d1.raw.prepare('SELECT COUNT(*) AS n FROM app_logs').get() as { n: number }).n
/** 归档后行仍在热库，只是带上 archived_at；「待归档」才是原先断言里的行数。 */
const unarchived = (d1: ReturnType<typeof createSqliteD1>) =>
  (d1.raw.prepare('SELECT COUNT(*) AS n FROM app_logs WHERE archived_at IS NULL').get() as { n: number }).n

describe('archivePendingAppLogMonths', () => {
  it('archives every complete month not yet archived, in order, and records the watermark', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'a', '2026-06-15T00:00:00.000Z')
    insertLog(d1, 'b', '2026-07-02T00:00:00.000Z')
    insertLog(d1, 'c', '2026-09-03T00:00:00.000Z') // 当前月，不归档
    const bucket = createMockR2Bucket()

    const result = await archivePendingAppLogMonths(d1, bucket, new Date('2026-09-16T03:00:00.000Z'))
    expect(result.ok).toBe(true)
    expect(result.archived.map(r => r.yyyyMm)).toEqual(['2026-06', '2026-07', '2026-08'])
    expect(await getAppSetting(d1, APP_LOG_ARCHIVED_THROUGH_KEY)).toBe('2026-08')
    expect(await bucket.head(archiveObjectKey('2026-06'))).not.toBeNull()
    expect(await bucket.head(archiveObjectKey('2026-07'))).not.toBeNull()
    // 归档不再删除热库行
    expect(count(d1)).toBe(3)
    expect(unarchived(d1)).toBe(1)
  })

  it('a failed month is retried on a later day (not only on the 1st) and stops the watermark', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'a', '2026-08-10T00:00:00.000Z')
    const bucket = createMockR2Bucket()
    const undo = bucket.failOn('put', key => key === archiveObjectKey('2026-08'))

    const first = await archivePendingAppLogMonths(d1, bucket, new Date('2026-09-01T03:00:00.000Z'))
    expect(first.ok).toBe(false)
    expect(first.failed?.yyyyMm).toBe('2026-08')
    expect(await getAppSetting(d1, APP_LOG_ARCHIVED_THROUGH_KEY)).toBeNull()
    expect(unarchived(d1)).toBe(1)

    undo()
    const retry = await archivePendingAppLogMonths(d1, bucket, new Date('2026-09-05T03:00:00.000Z'))
    expect(retry.ok).toBe(true)
    expect(await getAppSetting(d1, APP_LOG_ARCHIVED_THROUGH_KEY)).toBe('2026-08')
    expect(unarchived(d1)).toBe(0)
    expect(count(d1)).toBe(1)
  })

  it('nothing to archive → watermark advances to the previous month', async () => {
    const d1 = createSqliteD1()
    const result = await archivePendingAppLogMonths(d1, createMockR2Bucket(), new Date('2026-09-16T03:00:00.000Z'))
    expect(result.ok).toBe(true)
    expect(await getAppSetting(d1, APP_LOG_ARCHIVED_THROUGH_KEY)).toBe('2026-08')
  })
})

describe('pruneHotAppLogs only deletes archived rows', () => {
  const mark = (d1: ReturnType<typeof createSqliteD1>, id: string) =>
    d1.raw.prepare(`UPDATE app_logs SET archived_at = '2026-06-01T03:00:00.000Z' WHERE id = ?`).run(id)

  it('keeps rows that have not been archived even past the hot retention', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'old-archived', '2026-05-10T00:00:00.000Z')
    insertLog(d1, 'old-unarchived', '2026-06-10T00:00:00.000Z')
    insertLog(d1, 'recent', '2026-09-10T00:00:00.000Z')
    mark(d1, 'old-archived')

    const { deleted } = await pruneHotAppLogs(d1, Date.parse('2026-09-16T00:00:00.000Z'))
    expect(deleted).toBe(1)
    const ids = (d1.raw.prepare('SELECT id FROM app_logs ORDER BY id').all() as Array<{ id: string }>).map(r => r.id)
    expect(ids).toEqual(['old-unarchived', 'recent'])
  })

  it('nothing archived → deletes nothing', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'old', '2026-01-10T00:00:00.000Z')
    expect((await pruneHotAppLogs(d1, Date.parse('2026-09-16T00:00:00.000Z'))).deleted).toBe(0)
  })
})

describe('the hot store keeps 45 days across the monthly archive', () => {
  const ids = (d1: ReturnType<typeof createSqliteD1>) =>
    (d1.raw.prepare('SELECT id FROM app_logs ORDER BY ts').all() as Array<{ id: string }>).map(r => r.id)

  it('on the 1st, yesterday\'s logs are archived and still queryable; they leave only after 45 days', async () => {
    const d1 = createSqliteD1()
    const bucket = createMockR2Bucket()
    insertLog(d1, 'aug-10', '2026-08-10T00:00:00.000Z')
    insertLog(d1, 'aug-31', '2026-08-31T23:00:00.000Z')
    insertLog(d1, 'sep-01', '2026-09-01T01:00:00.000Z')

    // 9 月 1 日的 Cron：归档 8 月，随后修剪
    const day1 = new Date('2026-09-01T03:00:00.000Z')
    expect((await archivePendingAppLogMonths(d1, bucket, day1)).archived).toEqual([
      { yyyyMm: '2026-08', key: archiveObjectKey('2026-08'), rowCount: 2 },
    ])
    expect((await pruneHotAppLogs(d1, day1.getTime())).deleted).toBe(0)
    expect(ids(d1)).toEqual(['aug-10', 'aug-31', 'sep-01'])

    // 第二天不会把 8 月再归档一遍
    const day2 = new Date('2026-09-02T03:00:00.000Z')
    expect((await archivePendingAppLogMonths(d1, bucket, day2)).archived).toEqual([])

    // 8 月 10 日 00:00 + 45 天 = 9 月 24 日 00:00
    expect((await pruneHotAppLogs(d1, Date.parse('2026-09-23T03:00:00.000Z'))).deleted).toBe(0)
    expect((await pruneHotAppLogs(d1, Date.parse('2026-09-24T03:00:00.000Z'))).deleted).toBe(1)
    expect(ids(d1)).toEqual(['aug-31', 'sep-01'])
    // 当月的行未归档，再久也不删
    expect((await pruneHotAppLogs(d1, Date.parse('2026-12-25T03:00:00.000Z'))).deleted).toBe(1)
    expect(ids(d1)).toEqual(['sep-01'])
  })
})

describe('late rows for an already archived month', () => {
  it('re-archiving merges with the existing archive instead of overwriting it', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'early-1', '2026-11-03T00:00:00.000Z')
    insertLog(d1, 'early-2', '2026-11-20T00:00:00.000Z')
    const bucket = createMockR2Bucket()
    const first = await archivePendingAppLogMonths(d1, bucket, new Date('2026-12-02T03:00:00.000Z'))
    expect(first.archived.map(r => r.yyyyMm)).toEqual(['2026-11'])
    expect(unarchived(d1)).toBe(0)

    // 水位线之后才落库的 11 月迟到行
    insertLog(d1, 'late', '2026-11-30T23:59:59.000Z')
    const second = await archivePendingAppLogMonths(d1, bucket, new Date('2026-12-03T03:00:00.000Z'))
    expect(second.ok).toBe(true)
    expect(second.archived).toEqual([{ yyyyMm: '2026-11', key: archiveObjectKey('2026-11'), rowCount: 1 }])

    const obj = await bucket.get(archiveObjectKey('2026-11'))
    const ids = gunzipSync(Buffer.from(await obj!.arrayBuffer())).toString('utf8').trim().split('\n').map(l => JSON.parse(l).msg as string)
    expect(ids).toEqual(['msg-early-1', 'msg-early-2', 'msg-late'])
    expect(unarchived(d1)).toBe(0)
    expect(count(d1)).toBe(3)
    expect(await getAppSetting(d1, APP_LOG_ARCHIVED_THROUGH_KEY)).toBe('2026-11')
  })
})

describe('archiveAppLogsMonth pages rows', () => {
  it('archives more rows than one page and the gzip contains them all in order', async () => {
    const d1 = createSqliteD1()
    const total = 2_345
    for (let i = 0; i < total; i++) {
      const sec = String(i % 60).padStart(2, '0')
      const min = String(Math.floor(i / 60) % 60).padStart(2, '0')
      insertLog(d1, `id-${String(i).padStart(5, '0')}`, `2026-08-01T10:${min}:${sec}.000Z`)
    }
    const bucket = createMockR2Bucket()
    const result = await archiveAppLogsMonth(d1, bucket, '2026-08', {
      startIso: '2026-08-01T00:00:00.000Z',
      endIso: '2026-09-01T00:00:00.000Z',
    }, { pageSize: 500 })
    expect(result.ok).toBe(true)
    expect(result.rowCount).toBe(total)
    const obj = await bucket.get(result.key)
    const lines = gunzipSync(Buffer.from(await obj!.arrayBuffer())).toString('utf8').trim().split('\n')
    expect(lines).toHaveLength(total)
    const tss = lines.map(l => JSON.parse(l).ts as string)
    expect([...tss].sort()).toEqual(tss)
    expect(unarchived(d1)).toBe(0)
    expect(count(d1)).toBe(total)
  })
})

describe('archive retry does not duplicate rows', () => {
  const RANGE = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }
  const archivedMsgs = async (bucket: ReturnType<typeof createMockR2Bucket>) => {
    const obj = await bucket.get(archiveObjectKey('2026-11'))
    return gunzipSync(Buffer.from(await obj!.arrayBuffer())).toString('utf8').trim().split('\n').map(l => JSON.parse(l).msg as string)
  }
  /** 让 app_logs 的「标记已归档」失败 n 次：模拟「R2 已写、D1 更新失败」。 */
  function failingMarks(d1: ReturnType<typeof createSqliteD1>, times: number): D1Database {
    let left = times
    return new Proxy(d1, {
      get(target, prop, receiver) {
        if (prop !== 'prepare')
          return Reflect.get(target, prop, receiver)
        return (sql: string) => {
          if (/UPDATE app_logs/.test(sql) && left > 0) {
            left--
            throw new Error('D1 mark failed')
          }
          return target.prepare(sql)
        }
      },
    }) as unknown as D1Database
  }

  it('R2 written, D1 mark failed, then retried: every row appears exactly once and all rows end up marked', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'a', '2026-11-03T00:00:00.000Z')
    insertLog(d1, 'b', '2026-11-20T00:00:00.000Z')
    const bucket = createMockR2Bucket()

    const first = await archiveAppLogsMonth(failingMarks(d1, 1), bucket, '2026-11', RANGE)
    expect(first.ok).toBe(false)
    expect(unarchived(d1)).toBe(2)
    expect(await archivedMsgs(bucket)).toEqual(['msg-a', 'msg-b'])

    const retry = await archiveAppLogsMonth(d1, bucket, '2026-11', RANGE)
    expect(retry.ok).toBe(true)
    expect(await archivedMsgs(bucket)).toEqual(['msg-a', 'msg-b'])
    expect(unarchived(d1)).toBe(0)
    expect(count(d1)).toBe(2)
  })

  it('a retry that also sees new late rows appends only those', async () => {
    const d1 = createSqliteD1()
    insertLog(d1, 'a', '2026-11-03T00:00:00.000Z')
    const bucket = createMockR2Bucket()
    await archiveAppLogsMonth(failingMarks(d1, 1), bucket, '2026-11', RANGE, { pageSize: 1 })
    insertLog(d1, 'late', '2026-11-30T00:00:00.000Z')

    const retry = await archiveAppLogsMonth(d1, bucket, '2026-11', RANGE, { pageSize: 1 })
    expect(retry).toMatchObject({ ok: true, rowCount: 1 })
    expect(await archivedMsgs(bucket)).toEqual(['msg-a', 'msg-late'])
    expect(unarchived(d1)).toBe(0)
  })

  it('archive lines in the older format (no id) are kept as they are', async () => {
    const d1 = createSqliteD1()
    const bucket = createMockR2Bucket()
    const { gzipSync } = await import('node:zlib')
    await bucket.put(archiveObjectKey('2026-11'), gzipSync(`${JSON.stringify({ v: 2, ts: '2026-11-01T00:00:00.000Z', msg: 'msg-legacy' })}\n`))
    insertLog(d1, 'new', '2026-11-05T00:00:00.000Z')
    expect((await archiveAppLogsMonth(d1, bucket, '2026-11', RANGE)).ok).toBe(true)
    expect(await archivedMsgs(bucket)).toEqual(['msg-legacy', 'msg-new'])
  })
})
