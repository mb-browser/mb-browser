import type { BrowserManifest } from '@mb-browser/shared'
import {
  bundleKey,
  bundleStagingKey,
  bundleStagingPrefix,
  manifestKey,
  readSyncHead,
  storageStateKey,
  storageStateStagingKey,
  storageStateStagingPrefix,
  onlyIfAbsent,
} from './sync-keys.js'
import type { ObjectStore } from '../ports/object-store.js'

/**
 * 全量上传两阶段。
 * 客户端先把 bundle 传到 `browsers/<id>/bundle-staging/<versionId>.tar.gz`，
 * push 的 head CAS 成功后才由服务端提升为正式 `bundle.tar.gz`；push 失败则删除暂存。
 * 这样并发 push 的输家不会覆盖正式 bundle。
 */
export const BUNDLE_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000

export async function writeBundleManifest(bucket: ObjectStore, browserId: string, bundleSize: number): Promise<BrowserManifest> {
  const now = new Date().toISOString()
  const manifest: BrowserManifest = {
    browserId,
    bundleKey: bundleKey(browserId),
    storageStateKey: storageStateKey(browserId),
    bundleSize,
    bundleUpdatedAt: now,
    storageStateUpdatedAt: null,
    updatedAt: now,
  }
  const existing = await bucket.get(manifestKey(browserId))
  if (existing) {
    const prev = await existing.json() as BrowserManifest
    manifest.storageStateUpdatedAt = prev.storageStateUpdatedAt
  }
  await bucket.put(manifestKey(browserId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  })
  return manifest
}

export async function hasStagingBundle(bucket: ObjectStore, browserId: string, versionId: string): Promise<boolean> {
  return (await bucket.head(bundleStagingKey(browserId, versionId))) !== null
}

export type BundleReplaceResult =
  | { ok: true, bundleSize: number }
  | { ok: false, reason: 'head_moved' | 'source_missing' | 'bundle_contended' }

const BUNDLE_REPLACE_ATTEMPTS = 3

/**
 * 正式 bundle 的唯一写入口。只有 head 仍指向 `versionId` 时才把 `sourceKey` 复制成正式 bundle。
 *
 * 读取顺序不能换：**先**记下 bundle 的 etag，**再**读 head，最后带着 etag 条件写。
 * 若 head 在第二步之后被推进（恢复、另一次 push），对方写 bundle 一定晚于本次记下 etag：
 * 它先写则本次的条件写失败，重试时发现 head 已变而放弃；它后写则直接覆盖本次结果。
 * 两种情况下最终 bundle 都属于最新的 head，不会出现「head 是 R、bundle 是更早版本」。
 */
export async function replaceBundleIfHead(
  bucket: ObjectStore,
  browserId: string,
  versionId: string,
  sourceKey: string,
): Promise<BundleReplaceResult> {
  for (let attempt = 0; attempt < BUNDLE_REPLACE_ATTEMPTS; attempt++) {
    const existing = await bucket.head(bundleKey(browserId))
    const head = await readSyncHead(bucket, browserId)
    if (head?.version !== versionId)
      return { ok: false, reason: 'head_moved' }
    const source = await bucket.get(sourceKey)
    if (!source)
      return { ok: false, reason: 'source_missing' }
    const written = await bucket.put(bundleKey(browserId), source.body, {
      httpMetadata: { contentType: 'application/gzip' },
      customMetadata: { syncVersion: versionId },
      onlyIf: existing ? { etagMatches: existing.etag } : onlyIfAbsent(),
    })
    if (written) {
      await writeBundleManifest(bucket, browserId, source.size)
      return { ok: true, bundleSize: source.size }
    }
  }
  return { ok: false, reason: 'bundle_contended' }
}

/**
 * 把暂存 bundle 提升为正式 bundle（带 syncVersion 标记）并删除暂存。
 * 暂存不存在、或 head 已不是该版本时返回 null，后一种情况暂存一并删除。
 */
export async function promoteStagingBundle(
  bucket: ObjectStore,
  browserId: string,
  versionId: string,
): Promise<{ bundleSize: number } | null> {
  const stagingKey = bundleStagingKey(browserId, versionId)
  const result = await replaceBundleIfHead(bucket, browserId, versionId, stagingKey)
  if (!result.ok) {
    if (result.reason === 'bundle_contended')
      throw new Error(`Bundle of ${browserId} kept changing while promoting ${versionId}`)
    if (result.reason === 'head_moved')
      await bucket.delete(stagingKey)
    return null
  }
  await bucket.delete(stagingKey)
  return { bundleSize: result.bundleSize }
}

export async function deleteStagingBundle(bucket: ObjectStore, browserId: string, versionId: string): Promise<void> {
  await bucket.delete(bundleStagingKey(browserId, versionId))
}

/** storage-state 落盘后更新 manifest 里的时间戳；没有 manifest 时新建。 */
export async function markStorageStateUpdated(bucket: ObjectStore, browserId: string, now: string): Promise<void> {
  const existing = await bucket.get(manifestKey(browserId))
  const manifest: BrowserManifest = existing
    ? { ...(await existing.json<BrowserManifest>()), storageStateUpdatedAt: now, updatedAt: now }
    : {
        browserId,
        bundleKey: bundleKey(browserId),
        storageStateKey: storageStateKey(browserId),
        bundleSize: null,
        bundleUpdatedAt: null,
        storageStateUpdatedAt: now,
        updatedAt: now,
      }
  await bucket.put(manifestKey(browserId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  })
}

/**
 * push 的 head CAS 成功后，把随该版本暂存的 storage-state 提升为正式对象。
 * 没有暂存（客户端本次没传）返回 false，正式 storage-state 保持不变。
 */
export async function promoteStagingStorageState(bucket: ObjectStore, browserId: string, versionId: string): Promise<boolean> {
  const stagingKey = storageStateStagingKey(browserId, versionId)
  const staged = await bucket.get(stagingKey)
  if (!staged)
    return false
  await bucket.put(storageStateKey(browserId), staged.body, {
    httpMetadata: { contentType: 'application/json' },
  })
  await markStorageStateUpdated(bucket, browserId, new Date().toISOString())
  await bucket.delete(stagingKey)
  return true
}

export async function deleteStagingStorageState(bucket: ObjectStore, browserId: string, versionId: string): Promise<void> {
  await bucket.delete(storageStateStagingKey(browserId, versionId))
}

/** 删除某 Browser 下超过最大存活期的暂存（客户端上传后崩溃、未 push 留下的）。 */
export async function cleanupStaleStaging(bucket: ObjectStore, browserId: string, nowMs = Date.now()): Promise<number> {
  const stale: string[] = []
  // storage-state 的暂存与 bundle 暂存同一套存活期
  for (const prefix of [bundleStagingPrefix(browserId), storageStateStagingPrefix(browserId)]) {
    let cursor: string | undefined
    do {
      const page = await bucket.list({ prefix, cursor })
      for (const obj of page.objects) {
        if (nowMs - obj.uploaded.getTime() >= BUNDLE_STAGING_MAX_AGE_MS)
          stale.push(obj.key)
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
  for (let i = 0; i < stale.length; i += 1000)
    await bucket.delete(stale.slice(i, i + 1000))
  return stale.length
}

/**
 * 每日 Cron：随机抽一批 Browser 清理过期暂存（每个 Browser 一次 list，受子请求上限约束）。
 * 有 push 的 Browser 还会在 push 后台任务里顺带清理，所以抽样足够。
 */
export async function sweepStaleStaging(
  bucket: ObjectStore,
  db: D1Database,
  nowMs = Date.now(),
  options: { maxBrowsers?: number } = {},
): Promise<{ browsers: number, deleted: number }> {
  const max = options.maxBrowsers ?? 200
  const { results } = await db.prepare('SELECT id FROM browsers ORDER BY random() LIMIT ?').bind(max).all<{ id: string }>()
  let deleted = 0
  for (const row of results ?? [])
    deleted += await cleanupStaleStaging(bucket, row.id, nowMs)
  return { browsers: results?.length ?? 0, deleted }
}
