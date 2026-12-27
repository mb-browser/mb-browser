import type { BrowserSyncVersion } from '@mb-browser/shared'
import { bundleKey, readSyncHead, syncVersionKey } from './sync-keys.js'
import { assertTrialBrowserQuota, getTrialSettings, TrialLimitError, trialOwnerOf } from './trial.js'
import type { ObjectStore } from '../ports/object-store.js'

/**
 * ADR-023 §5：试用账号的 R2 存储量。
 *
 * 只认 R2 list 返回的对象大小（服务端记录），不信客户端在 manifest 里声明的 size。
 * 统计的是「当前可用数据」：
 * - sync/objects 下被当前 head（或即将提交的版本）引用的对象；
 * - 正式 bundle、storage-state、manifest、head 与版本记录；
 * 不统计：暂存（bundle-staging / storage-state-staging，提交前不算）、未被当前版本引用的历史对象、
 * 快照（snapshots/，由全局快照保留数约束）、全局共享的扩展包（extensions/）。
 * 这些缺口让 R2 实际占用可能高于配额，见 docs/security.md「试用配额」。
 */

const STAGING_SEGMENTS = ['bundle-staging/', 'storage-state-staging/', 'snapshots/']

export interface StorageProjection {
  /** 正在提交的 Browser；它的引用集合用 files 而不是当前 head。 */
  browserId: string
  files: BrowserSyncVersion['files']
  /** full push 会把这个暂存 bundle 提升为正式 bundle：计它的大小，不计旧 bundle。 */
  stagedBundleKey?: string
}

function hashFromObjectKey(key: string): string | null {
  const last = key.slice(key.lastIndexOf('/') + 1)
  return /^[a-f0-9]{64}$/.test(last) ? last : null
}

async function liveHashesFromHead(bucket: ObjectStore, browserId: string): Promise<Set<string>> {
  const head = await readSyncHead(bucket, browserId)
  if (!head)
    return new Set()
  const obj = await bucket.get(syncVersionKey(browserId, head.version))
  if (!obj)
    return new Set()
  const version = await obj.json<BrowserSyncVersion>()
  return new Set(Object.values(version.files ?? {}).map(entry => entry.hash.toLowerCase()))
}

export async function measureBrowserStorageBytes(
  bucket: ObjectStore,
  browserId: string,
  projection?: StorageProjection,
): Promise<number> {
  const prefix = `browsers/${browserId}/`
  const useProjection = projection?.browserId === browserId
  const liveHashes = useProjection
    ? new Set(Object.values(projection.files ?? {}).map(entry => entry.hash.toLowerCase()))
    : await liveHashesFromHead(bucket, browserId)
  const currentBundle = bundleKey(browserId)

  let total = 0
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    for (const item of page.objects) {
      const rel = item.key.slice(prefix.length)
      if (useProjection && projection.stagedBundleKey) {
        if (item.key === projection.stagedBundleKey) {
          total += item.size
          continue
        }
        if (item.key === currentBundle)
          continue
      }
      if (STAGING_SEGMENTS.some(segment => rel.startsWith(segment)))
        continue
      if (rel.startsWith('sync/objects/')) {
        const hash = hashFromObjectKey(item.key)
        if (hash && liveHashes.has(hash))
          total += item.size
        continue
      }
      total += item.size
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return total
}

/** owner 名下全部 Browser 的存储量之和。 */
export async function measureOwnerStorageBytes(
  bucket: ObjectStore,
  db: D1Database,
  ownerUserId: string,
  projection?: StorageProjection,
): Promise<number> {
  const { results } = await db
    .prepare('SELECT id FROM browsers WHERE owner_user_id = ?')
    .bind(ownerUserId)
    .all<{ id: string }>()
  let total = 0
  for (const row of results ?? [])
    total += await measureBrowserStorageBytes(bucket, row.id, projection)
  return total
}

/**
 * owner 是试用账号时校验存储配额；超限抛 TrialLimitError('quota_exceeded')。
 * extraBytes：本次操作还会新增、但尚不在 owner 名下的字节（例如克隆要复制的源 bundle）。
 */
export async function assertTrialStorageQuota(
  bucket: ObjectStore,
  db: D1Database,
  ownerUserId: string | null,
  options: { projection?: StorageProjection, extraBytes?: number } = {},
): Promise<void> {
  if (!ownerUserId || !(await trialOwnerOf(db, ownerUserId)))
    return
  const { maxStorageBytes } = await getTrialSettings(db)
  const used = await measureOwnerStorageBytes(bucket, db, ownerUserId, options.projection) + (options.extraBytes ?? 0)
  if (used > maxStorageBytes) {
    throw new TrialLimitError('quota_exceeded', `Trial storage limit exceeded (${used} of ${maxStorageBytes} bytes)`, {
      quota: 'storage',
      limit: maxStorageBytes,
      used,
    })
  }
}

/** 把已有 Browser 转给 target（转交 / Admin 改 owner）之前：数量与存储都按转入后计算。 */
export async function assertTrialTransferQuota(
  bucket: ObjectStore,
  db: D1Database,
  targetUserId: string,
  browserId: string,
): Promise<void> {
  if (!(await trialOwnerOf(db, targetUserId)))
    return
  await assertTrialBrowserQuota(db, targetUserId)
  const extraBytes = await measureBrowserStorageBytes(bucket, browserId)
  await assertTrialStorageQuota(bucket, db, targetUserId, { extraBytes })
}
