import type { BrowserSyncHead, BrowserSyncStatus } from '@mb-browser/shared'
import { bundleKey, readSyncHead, syncObjectsPrefix, syncVersionsPrefix } from './sync-keys.js'
import type { ObjectStore, StoredObject } from '../ports/object-store.js'

async function countPrefix(bucket: ObjectStore, prefix: string): Promise<number> {
  let count = 0
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    count += page.objects.length
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return count
}

export async function buildBrowserSyncStatus(
  bucket: ObjectStore,
  browserId: string,
): Promise<BrowserSyncStatus> {
  const head = await readSyncHead(bucket, browserId)
  const bundle = await bucket.head(bundleKey(browserId))
  const [objectCount, versionCount] = await Promise.all([
    countPrefix(bucket, syncObjectsPrefix(browserId)),
    countPrefix(bucket, syncVersionsPrefix(browserId)),
  ])

  const bundleVersion = bundle?.customMetadata?.syncVersion ?? null
  return {
    browserId,
    head,
    bundleSize: bundle?.size ?? null,
    bundleUpdatedAt: bundle?.uploaded?.toISOString() ?? null,
    objectCount,
    versionCount,
    materialized: bundle != null,
    bundleVersion,
    bundleStale: isBundleStale(head, bundle, bundleVersion),
  }
}

/**
 * 有版本标记时直接比对 head；无标记（或 'unknown'）的 bundle 来自客户端全量上传（先传 bundle 再 push，拿不到版本号）：
 * head 为 full 视为同步，head 为 delta 且 bundle 早于 head 则落后。
 */
function isBundleStale(head: BrowserSyncHead | null, bundle: StoredObject | null, bundleVersion: string | null): boolean {
  if (!head)
    return false
  if (!bundle)
    return true
  // 旧客户端经 deprecated PUT /bundle 写入的标记为 'unknown'，按无标记处理
  if (bundleVersion && bundleVersion !== 'unknown')
    return bundleVersion !== head.version
  if (head.type === 'full')
    return false
  return bundle.uploaded.getTime() < Date.parse(head.updatedAt)
}

export function emptySyncStatus(browserId: string): BrowserSyncStatus {
  return {
    browserId,
    head: null,
    bundleSize: null,
    bundleUpdatedAt: null,
    objectCount: 0,
    versionCount: 0,
    materialized: false,
    bundleVersion: null,
    bundleStale: false,
  }
}
