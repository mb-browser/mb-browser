import { describe, expect, it } from 'vitest'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { createTestD1, type TestD1 } from '../test/sqlite-d1.js'
import type { AlertPayload } from './alerts.js'
import { setAppSetting } from './app-settings.js'
import { BROWSER_PURGE_MIN_AGE_MS, ORPHAN_SWEEP_ENABLED_KEY, purgeBrowserObjects, sweepOrphanBrowserPrefixes } from './browser-purge.js'

async function seedBrowser(bucket: ReturnType<typeof createMockObjectStore>, id: string, count = 3) {
  for (let i = 0; i < count; i++)
    await bucket.put(`browsers/${id}/sync/objects/${i}`, 'x')
  await bucket.put(`browsers/${id}/bundle.tar.gz`, 'x')
  await bucket.put(`browsers/${id}/storage-state.json`, 'x')
  await bucket.put(`extensions-staging/${id}/abc.zip`, 'x')
}

/** 真实 SQL：清扫要读 browsers 行数与 app_settings 开关。 */
function dbWith(existingIds: string[]): TestD1 {
  const d1 = createTestD1()
  for (const id of existingIds)
    d1.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES (?, ?, ?, '', '')`).run(id, id, `browsers/${id}/`)
  return d1
}

function recorder() {
  const alerts: AlertPayload[] = []
  const infos: Array<{ event: string, ctx?: Record<string, unknown> }> = []
  const warns: Array<{ event: string, ctx?: Record<string, unknown> }> = []
  return {
    alerts,
    infos,
    warns,
    options: {
      alert: async (payload: AlertPayload) => { alerts.push(payload) },
      log: {
        info: (event: string, _msg: string, ctx?: Record<string, unknown>) => { infos.push({ event, ctx }) },
        warn: (event: string, _msg: string, ctx?: Record<string, unknown>) => { warns.push({ event, ctx }) },
        error: () => {},
      },
    },
  }
}

describe('purgeBrowserObjects', () => {
  it('removes every object under the browser prefixes and nothing else', async () => {
    const bucket = createMockObjectStore()
    await seedBrowser(bucket, 'b1', 1500)
    await seedBrowser(bucket, 'b10')
    const deleted = await purgeBrowserObjects(bucket, 'b1')
    expect(deleted).toBe(1503)
    expect(bucket.allKeys('browsers/b1/')).toEqual([])
    expect(bucket.allKeys('extensions-staging/b1/')).toEqual([])
    expect(bucket.allKeys('browsers/b10/').length).toBe(5)
    expect(bucket.allKeys('extensions-staging/b10/').length).toBe(1)
  })

  it.each(['', 'a/b', '..', '../x'])('refuses unsafe browser id %j', async (id) => {
    const bucket = createMockObjectStore()
    await seedBrowser(bucket, 'b1')
    await expect(purgeBrowserObjects(bucket, id)).rejects.toThrow()
    expect(bucket.allKeys().length).toBe(6)
  })
})

describe('sweepOrphanBrowserPrefixes', () => {
  it('purges only browsers missing from D1 whose objects are older than the minimum age', async () => {
    const now = Date.parse('2026-06-01T00:00:00Z')
    let clock = now - BROWSER_PURGE_MIN_AGE_MS - 60_000
    const bucket = createMockObjectStore({ now: () => new Date(clock) })
    await seedBrowser(bucket, 'gone-old')
    await seedBrowser(bucket, 'alive')
    clock = now - 60_000
    await seedBrowser(bucket, 'gone-recent')

    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(['alive']), now)
    expect(result.purged).toEqual(['gone-old'])
    expect(bucket.allKeys('browsers/gone-old/')).toEqual([])
    expect(bucket.allKeys('browsers/alive/').length).toBe(5)
    expect(bucket.allKeys('browsers/gone-recent/').length).toBe(5)
  })

  it('honours the per-run limit', async () => {
    const bucket = createMockObjectStore({ now: () => new Date(0) })
    for (const id of ['g1', 'g2', 'g3'])
      await seedBrowser(bucket, id)
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(['alive']), Date.now(), { maxBrowsers: 2 })
    expect(result.purged).toHaveLength(2)
  })
})

describe('sweepOrphanBrowserPrefixes safeguards', () => {
  const NOW = Date.parse('2026-06-01T00:00:00Z')
  const DAY = 24 * 60 * 60 * 1000

  async function seedMany(bucket: ReturnType<typeof createMockObjectStore>, ids: string[]) {
    for (const id of ids)
      await seedBrowser(bucket, id, 1)
  }
  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

  it('minimum age is 7 days: a 6-day-old orphan is kept, an 8-day-old one is purged', async () => {
    expect(BROWSER_PURGE_MIN_AGE_MS).toBe(7 * DAY)
    let clock = NOW - 8 * DAY
    const bucket = createMockObjectStore({ now: () => new Date(clock) })
    await seedBrowser(bucket, 'gone-8d')
    clock = NOW - 6 * DAY
    await seedBrowser(bucket, 'gone-6d')
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(['alive']), NOW)
    expect(result.purged).toEqual(['gone-8d'])
    expect(bucket.allKeys('browsers/gone-6d/').length).toBe(5)
  })

  it('empty browsers table: nothing is deleted and an alert is raised', async () => {
    const bucket = createMockObjectStore({ now: () => new Date(0) })
    await seedMany(bucket, ids('b', 10))
    const before = bucket.allKeys().length
    const rec = recorder()
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith([]), NOW, rec.options)
    expect(result.status).toBe('skipped_empty_table')
    expect(result.purged).toEqual([])
    expect(bucket.allKeys().length).toBe(before)
    expect(rec.alerts).toHaveLength(1)
    expect(rec.alerts[0]!.kind).toBe('orphan_sweep_skipped')
  })

  it('5 orphans out of 10 prefixes: nothing is deleted, one alert carries the counts', async () => {
    const bucket = createMockObjectStore({ now: () => new Date(0) })
    await seedMany(bucket, [...ids('alive', 5), ...ids('gone', 5)])
    const before = bucket.allKeys().length
    const rec = recorder()
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(ids('alive', 5)), NOW, rec.options)
    expect(result).toMatchObject({ status: 'skipped_anomaly', purged: [], scanned: 10, orphans: 5 })
    expect(bucket.allKeys().length).toBe(before)
    expect(rec.alerts).toHaveLength(1)
    expect(rec.alerts[0]!.ctx).toMatchObject({ reason: 'orphan_ratio', scanned: 10, orphans: 5 })
  })

  it('the ratio is judged on the whole scan: orphans sorted first are not deleted before later pages are seen', async () => {
    // 60 个孤儿排在字典序最前（跨多页，每页 50），存活的排在后面；边扫边删会在看到全貌前删掉前 20 个
    const bucket = createMockObjectStore({ now: () => new Date(0) })
    await seedMany(bucket, [...ids('a-gone-', 60), ...ids('z-alive-', 100)])
    const before = bucket.allKeys().length
    const rec = recorder()
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(ids('z-alive-', 100)), NOW, rec.options)
    expect(result).toMatchObject({ status: 'skipped_anomaly', scanned: 160, orphans: 60 })
    expect(bucket.allKeys().length).toBe(before)
  })

  it('1 old orphan out of 10: purged, with one info log carrying browserId and object count', async () => {
    const bucket = createMockObjectStore({ now: () => new Date(NOW - 8 * DAY) })
    await seedMany(bucket, [...ids('alive', 9), 'gone'])
    const rec = recorder()
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(ids('alive', 9)), NOW, rec.options)
    expect(result).toMatchObject({ status: 'ok', purged: ['gone'], scanned: 10, orphans: 1 })
    expect(bucket.allKeys('browsers/gone/')).toEqual([])
    expect(bucket.allKeys('browsers/alive0/').length).toBe(3)
    expect(rec.alerts).toEqual([])
    expect(rec.infos).toEqual([{ event: 'browser.purge', ctx: { browserId: 'gone', deleted: 4, orphanSweep: true } }])
  })

  it('4 orphans out of 5 (below the absolute floor of 5) are still purged', async () => {
    const bucket = createMockObjectStore({ now: () => new Date(0) })
    await seedMany(bucket, ['alive', ...ids('gone', 4)])
    const result = await sweepOrphanBrowserPrefixes(bucket, dbWith(['alive']), NOW)
    expect(result.purged).toHaveLength(4)
  })

  it('app setting switch: default on; "0" disables the sweep without alerting', async () => {
    const bucket = createMockObjectStore({ now: () => new Date(0) })
    await seedMany(bucket, ['alive', 'gone'])
    const d1 = dbWith(['alive'])
    await setAppSetting(d1, ORPHAN_SWEEP_ENABLED_KEY, '0')
    const rec = recorder()
    const off = await sweepOrphanBrowserPrefixes(bucket, d1, NOW, rec.options)
    expect(off).toMatchObject({ status: 'disabled', purged: [], scanned: 0 })
    expect(bucket.allKeys('browsers/gone/').length).toBe(3)
    expect(rec.alerts).toEqual([])

    await setAppSetting(d1, ORPHAN_SWEEP_ENABLED_KEY, '1')
    expect((await sweepOrphanBrowserPrefixes(bucket, d1, NOW)).purged).toEqual(['gone'])
  })
})
