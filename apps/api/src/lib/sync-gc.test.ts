import { describe, expect, it } from 'vitest'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { gcOrphanSyncObjects, pruneOldVersionManifests, SYNC_OBJECT_MIN_AGE_MS } from './sync-gc.js'
import { syncObjectKey, syncVersionKey, writeSyncHead, writeSyncVersion } from './sync-keys.js'

const BROWSER = 'b-gc'
const hashOf = (i: number) => i.toString(16).padStart(64, '0')

function version(id: string, parent: string | null, type: 'full' | 'delta', fileHash: string, createdAt = new Date().toISOString()): BrowserSyncVersion {
  return {
    version: id,
    parentVersion: parent,
    type,
    browserId: BROWSER,
    lastFullVersion: id,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes: 0,
    createdAt,
    files: { [`f/${fileHash.slice(-4)}`]: { hash: fileHash, size: 1 } },
    deleted: [],
  }
}

/** 200 个随机 UUID 版本、uploaded 递增；每 50 个一个 full，head = 最后一个。 */
async function seed(options: { fullEvery?: number, legacy?: boolean } = {}) {
  const fullEvery = options.fullEvery ?? 50
  let clock = Date.parse('2026-01-01T00:00:00Z')
  const bucket = createMockObjectStore({ now: () => new Date(clock) })
  const ids: string[] = []
  let parent: string | null = null
  for (let i = 0; i < 200; i++) {
    clock += 60_000
    const id = crypto.randomUUID()
    const record = version(id, parent, i % fullEvery === 0 ? 'full' : 'delta', hashOf(i), new Date(clock).toISOString())
    // legacy：早期写入的版本 JSON 没有 customMetadata.createdAt
    if (options.legacy)
      await bucket.put(syncVersionKey(BROWSER, id), JSON.stringify(record))
    else
      await writeSyncVersion(bucket, BROWSER, record)
    await bucket.put(syncObjectKey(BROWSER, hashOf(i)), String(i))
    ids.push(id)
    parent = id
  }
  const head = ids[ids.length - 1]!
  await writeSyncHead(bucket, {
    browserId: BROWSER,
    version: head,
    type: 'delta',
    lastFullVersion: ids[150]!,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 49,
    updatedAt: new Date(clock).toISOString(),
  })
  return { bucket, ids, head, now: () => clock, advance: (ms: number) => { clock += ms } }
}

describe('pruneOldVersionManifests (D1)', () => {
  it('deletes exactly the 50 oldest versions by uploaded time and keeps head', async () => {
    const { bucket, ids, head } = await seed()
    expect(await pruneOldVersionManifests(bucket, BROWSER)).toBe(50)
    const remaining = new Set(bucket.allKeys(`browsers/${BROWSER}/sync/versions/`))
    ids.forEach((id, i) => {
      expect(remaining.has(syncVersionKey(BROWSER, id)), `version #${i}`).toBe(i >= 50)
    })
    expect(remaining.has(syncVersionKey(BROWSER, head))).toBe(true)
  })

  it('keeps head and its chain back to the last full even when they look oldest', async () => {
    const { bucket, ids, head } = await seed()
    // 模拟时间异常：head 链（150..199）的 uploaded 全部早于其他版本
    ids.slice(150).forEach((id, i) => bucket.setUploaded(syncVersionKey(BROWSER, id), new Date(i)))
    await pruneOldVersionManifests(bucket, BROWSER)
    const remaining = new Set(bucket.allKeys(`browsers/${BROWSER}/sync/versions/`))
    for (const id of ids.slice(150))
      expect(remaining.has(syncVersionKey(BROWSER, id))).toBe(true)
    expect(remaining.has(syncVersionKey(BROWSER, head))).toBe(true)
  })
})

describe('gcOrphanSyncObjects (D1)', () => {
  it('only deletes objects of pruned versions older than the minimum age; head objects survive', async () => {
    const { bucket, ids, now, advance } = await seed()
    await pruneOldVersionManifests(bucket, BROWSER)
    advance(SYNC_OBJECT_MIN_AGE_MS + 60_000)
    await gcOrphanSyncObjects(bucket, BROWSER, now())
    const objects = new Set(bucket.allKeys(`browsers/${BROWSER}/sync/objects/`))
    ids.forEach((_, i) => {
      expect(objects.has(syncObjectKey(BROWSER, hashOf(i))), `object #${i}`).toBe(i >= 50)
    })
  })

  it('never deletes freshly uploaded objects that no version references yet', async () => {
    const { bucket, now } = await seed()
    const fresh = 'f'.repeat(64)
    await bucket.put(syncObjectKey(BROWSER, fresh), 'pending')
    // 老孤儿：超过存活期且无引用 → 删除
    const old = 'e'.repeat(64)
    await bucket.put(syncObjectKey(BROWSER, old), 'old')
    bucket.setUploaded(syncObjectKey(BROWSER, old), new Date(0))
    await gcOrphanSyncObjects(bucket, BROWSER, now())
    expect(await bucket.head(syncObjectKey(BROWSER, fresh))).not.toBeNull()
    expect(await bucket.head(syncObjectKey(BROWSER, old))).toBeNull()
  })
})

describe('retention is not affected by rewrites', () => {
  /** 模拟运维脚本 --apply：保留原 metadata 的 PUT 改写，uploaded 被刷新为「现在」。 */
  async function rewrite(bucket: Awaited<ReturnType<typeof seed>>['bucket'], key: string) {
    const obj = (await bucket.get(key))!
    await bucket.put(key, await obj.text(), { customMetadata: obj.customMetadata })
  }

  it('rewriting the 50 oldest versions refreshes uploaded but they are still the ones pruned', async () => {
    const { bucket, ids, advance } = await seed()
    advance(24 * 60 * 60 * 1000)
    for (const id of ids.slice(0, 50))
      await rewrite(bucket, syncVersionKey(BROWSER, id))
    expect(await pruneOldVersionManifests(bucket, BROWSER)).toBe(50)
    const remaining = new Set(bucket.allKeys(`browsers/${BROWSER}/sync/versions/`))
    ids.forEach((id, i) => {
      expect(remaining.has(syncVersionKey(BROWSER, id)), `version #${i}`).toBe(i >= 50)
    })
  })

  it('versions without the metadata fall back to uploaded', async () => {
    const { bucket, ids } = await seed({ legacy: true })
    expect(await pruneOldVersionManifests(bucket, BROWSER)).toBe(50)
    const remaining = new Set(bucket.allKeys(`browsers/${BROWSER}/sync/versions/`))
    ids.forEach((id, i) => {
      expect(remaining.has(syncVersionKey(BROWSER, id)), `version #${i}`).toBe(i >= 50)
    })
  })

  it('metadata keys round-tripped through the S3 API (lower-cased) are still honoured', async () => {
    const { bucket, ids, advance } = await seed()
    advance(24 * 60 * 60 * 1000)
    for (const id of ids.slice(0, 50)) {
      const key = syncVersionKey(BROWSER, id)
      const obj = (await bucket.get(key))!
      await bucket.put(key, await obj.text(), { customMetadata: { createdat: obj.customMetadata!.createdAt! } })
    }
    await pruneOldVersionManifests(bucket, BROWSER)
    const remaining = new Set(bucket.allKeys(`browsers/${BROWSER}/sync/versions/`))
    expect(ids.slice(0, 50).some(id => remaining.has(syncVersionKey(BROWSER, id)))).toBe(false)
  })
})
