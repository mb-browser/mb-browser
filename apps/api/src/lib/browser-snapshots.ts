import {
  isBundleManifestVersion,
  LOG_EVENTS,
  MAX_SNAPSHOT_MAX_COUNT,
  type BrowserManifest,
  type BrowserSnapshot,
  type BrowserSyncHead,
  type BrowserSyncVersion,
} from '@mb-browser/shared'
import { getSnapshotMaxCount } from './snapshot-settings.js'
import { insertSyncLog } from './sync-log.js'
import { deleteStagingBundle, promoteStagingBundle } from './bundle-staging.js'
import {
  bundleKey,
  bundleStagingKey,
  manifestKey,
  readSyncHead,
  readSyncHeadWithEtag,
  snapshotObjectKey,
  storageStateKey,
  syncVersionKey,
  writeSyncHeadCas,
  writeSyncVersion,
} from './sync-keys.js'
import { acquireServerSyncLock, releaseServerSyncLock, type ServerLockOp } from './sync-lock-holder.js'
import { materializeBundleFromVersion, type MaterializeResult } from './sync-materialize.js'
import { apiLogger } from './logger.js'
import { STALE_HEARTBEAT_MS } from './metrics.js'
import type { ObjectStore } from '../ports/object-store.js'
import { sqlDateTime } from './sql-time.js'

function rowToBrowserSnapshot(row: Record<string, unknown>): BrowserSnapshot {
  return {
    id: row.id as string,
    browserId: row.browser_id as string,
    sizeBytes: (row.size_bytes as number | null) ?? null,
    createdAt: row.created_at as string,
  }
}

export async function listBrowserSnapshots(
  db: D1Database,
  browserId: string,
): Promise<BrowserSnapshot[]> {
  // 列表上限与 snapshot_max_count 夹紧上限一致，避免配置 100 时只能看到 50 条
  const rows = await db.prepare(
    `SELECT id, browser_id, size_bytes, created_at
     FROM browser_snapshots
     WHERE browser_id = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  ).bind(browserId, MAX_SNAPSHOT_MAX_COUNT).all()

  return (rows.results ?? []).map(row => rowToBrowserSnapshot(row as Record<string, unknown>))
}

/**
 * Admin 快照 / 恢复 / 克隆被拒的原因。路由层按 code 映射成 409，
 * 界面据此区分「先停实例」与「等同步结束（或强制释放锁）」。
 */
export class BrowserBusyError extends Error {
  constructor(readonly code: 'browser_running' | 'sync_in_progress') {
    super(code === 'browser_running'
      ? 'Browser has running instances; stop them before this operation'
      : 'Browser has a sync in progress; wait for it to finish before this operation')
    this.name = 'BrowserBusyError'
  }
}

/** 恢复期间 head 被别人推进，恢复作废。 */
export class SnapshotRestoreConflictError extends Error {
  constructor() {
    super('Sync head changed during restore; retry')
    this.name = 'SnapshotRestoreConflictError'
  }
}

async function assertNoRunningInstances(db: D1Database, browserId: string, now: number): Promise<void> {
  // 心跳已 stale 的「running」行是崩溃残留，不再阻塞 Admin 快照 / 恢复 / 克隆
  const freshSince = new Date(now - STALE_HEARTBEAT_MS).toISOString()
  const row = await db.prepare(
    `SELECT id FROM instances
     WHERE browser_id = ? AND status NOT IN ('stopped', 'error') AND last_heartbeat_at >= ?
     LIMIT 1`,
  ).bind(browserId, freshSince).first()
  if (row)
    throw new BrowserBusyError('browser_running')
}

export async function assertNoActiveBrowserInstances(
  db: D1Database,
  browserId: string,
): Promise<void> {
  const now = Date.now()
  await assertNoRunningInstances(db, browserId, now)
  // 客户端 Stop 先停心跳再上传，上传期间只有锁在续期；
  // 只看心跳会在长上传中途放行，恢复与 push 交错
  const lock = await db.prepare(
    'SELECT browser_id FROM sync_locks WHERE browser_id = ? AND expires_at > ? LIMIT 1',
  ).bind(browserId, new Date(now).toISOString()).first()
  if (lock)
    throw new BrowserBusyError('sync_in_progress')
}

/**
 * 在「没有运行中的实例、且服务端持有同步锁」的前提下执行 `fn`。
 * 相比先查后做的 assertNoActiveBrowserInstances，锁是原子抢到的，
 * 执行期间客户端既抢不到锁启动，也写不了同步数据。
 */
export async function withBrowserQuiesced<T>(
  db: D1Database,
  browserId: string,
  op: ServerLockOp,
  fn: () => Promise<T>,
): Promise<T> {
  const now = Date.now()
  await assertNoRunningInstances(db, browserId, now)
  const holder = await acquireServerSyncLock(db, browserId, op, now)
  if (!holder)
    throw new BrowserBusyError('sync_in_progress')
  try {
    return await fn()
  }
  finally {
    await releaseServerSyncLock(db, browserId, holder).catch(() => {})
  }
}

/** bundle 落后于 head 且无法就地补齐；克隆 / 快照据此拒绝（409 bundle_stale）。 */
export class BundleStaleError extends Error {
  constructor(readonly headVersion: string, readonly bundleVersion: string | null, readonly reason: string) {
    super(`Bundle is behind sync head (${reason}); run the browser once or retry later`)
    this.name = 'BundleStaleError'
  }
}

/**
 * 复制 bundle 之前确认它就是 head 的内容。落后时（物化失败 / 被杀 / 提升失败 / 尚未跑完）
 * 就地同步物化一次；head 以 bundle 为准或物化不成则抛 BundleStaleError。
 * 没有 head 的 Browser 没有可比对的版本，直接放行。调用方须已持有服务端锁。
 */
export async function ensureBundleMatchesHead(bucket: ObjectStore, browserId: string, env?: Env): Promise<void> {
  const head = await readSyncHead(bucket, browserId)
  if (!head)
    return
  const bundle = await bucket.head(bundleKey(browserId))
  const bundleVersion = bundle?.customMetadata?.syncVersion ?? null
  if (bundle && bundleVersion === head.version)
    return

  const versionObj = await bucket.get(syncVersionKey(browserId, head.version))
  if (!versionObj)
    throw new BundleStaleError(head.version, bundleVersion, 'version_not_found')
  const version = await versionObj.json<BrowserSyncVersion>()
  // 以 bundle 为准的版本没有可用来重建的文件清单
  if (isBundleManifestVersion(version))
    throw new BundleStaleError(head.version, bundleVersion, 'bundle_authoritative')
  let result: MaterializeResult
  try {
    result = await materializeBundleFromVersion(bucket, browserId, version, env)
  }
  catch (err) {
    // 「做不到」统一成 409：调用方看到的是可重试的状态，而不是一个 500
    apiLogger.error(LOG_EVENTS.syncMaterializeFail, 'on-demand materialize threw', { phase: 'materialize', browserId, err })
    throw new BundleStaleError(head.version, bundleVersion, 'exception')
  }
  if (!result.ok)
    throw new BundleStaleError(head.version, bundleVersion, result.reason ?? 'materialize_failed')
}

async function pruneOldSnapshots(
  bucket: ObjectStore,
  db: D1Database,
  browserId: string,
): Promise<void> {
  const max = await getSnapshotMaxCount(db)
  const rows = await db.prepare(
    `SELECT id, r2_key FROM browser_snapshots
     WHERE browser_id = ?
     ORDER BY created_at DESC`,
  ).bind(browserId).all<{ id: string, r2_key: string }>()

  const stale = rows.results?.slice(max) ?? []
  for (const entry of stale) {
    await bucket.delete(entry.r2_key).catch(() => {})
    await db.prepare('DELETE FROM browser_snapshots WHERE id = ?').bind(entry.id).run()
  }
}

export async function createSnapshotFromCurrentBundle(
  bucket: ObjectStore,
  db: D1Database,
  browserId: string,
  bundleKeyPath: string,
  instanceId: string,
  bundleSize: number | null,
): Promise<void> {
  const source = await bucket.get(bundleKeyPath)
  if (!source)
    return

  const snapshotId = crypto.randomUUID()
  const r2Key = snapshotObjectKey(browserId, snapshotId)
  const size = bundleSize ?? source.size ?? null

  await bucket.put(r2Key, source.body, {
    httpMetadata: { contentType: 'application/gzip' },
  })

  await db.prepare(
    `INSERT INTO browser_snapshots (id, browser_id, r2_key, size_bytes, source_instance_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(snapshotId, browserId, r2Key, size, instanceId, sqlDateTime()).run()

  await pruneOldSnapshots(bucket, db, browserId)
}

export async function createManualSnapshotFromBundle(
  bucket: ObjectStore,
  db: D1Database,
  browserId: string,
  env?: Env,
): Promise<BrowserSnapshot | null> {
  await ensureBundleMatchesHead(bucket, browserId, env)
  const key = bundleKey(browserId)
  const source = await bucket.get(key)
  if (!source)
    return null

  const snapshotId = crypto.randomUUID()
  const r2Key = snapshotObjectKey(browserId, snapshotId)
  const size = source.size ?? null

  await bucket.put(r2Key, source.body, {
    httpMetadata: { contentType: 'application/gzip' },
  })

  await db.prepare(
    `INSERT INTO browser_snapshots (id, browser_id, r2_key, size_bytes, source_instance_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(snapshotId, browserId, r2Key, size, 'admin-manual', sqlDateTime()).run()

  await pruneOldSnapshots(bucket, db, browserId)

  const row = await db.prepare(
    'SELECT id, browser_id, size_bytes, created_at FROM browser_snapshots WHERE id = ?',
  ).bind(snapshotId).first()
  if (!row)
    return null
  return rowToBrowserSnapshot(row as Record<string, unknown>)
}

export async function deleteBrowserSnapshot(
  bucket: ObjectStore,
  db: D1Database,
  browserId: string,
  snapshotId: string,
): Promise<boolean> {
  const row = await db.prepare(
    'SELECT r2_key FROM browser_snapshots WHERE id = ? AND browser_id = ?',
  ).bind(snapshotId, browserId).first<{ r2_key: string }>()
  if (!row)
    return false

  await bucket.delete(row.r2_key).catch(() => {})
  await db.prepare('DELETE FROM browser_snapshots WHERE id = ?').bind(snapshotId).run()
  return true
}

/** 删除 storage-state 并清掉 manifest 里的时间戳（没有 manifest 时不新建）。 */
export async function invalidateStorageState(bucket: ObjectStore, browserId: string): Promise<void> {
  await bucket.delete(storageStateKey(browserId))
  const existing = await bucket.get(manifestKey(browserId))
  if (!existing)
    return
  const manifest = await existing.json<BrowserManifest>()
  if (manifest.storageStateUpdatedAt === null)
    return
  manifest.storageStateUpdatedAt = null
  manifest.updatedAt = new Date().toISOString()
  await bucket.put(manifestKey(browserId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  })
}

export async function restoreBrowserSnapshotToCloud(
  bucket: ObjectStore,
  db: D1Database,
  browserId: string,
  snapshotId: string,
): Promise<void> {
  const row = await db.prepare(
    'SELECT r2_key FROM browser_snapshots WHERE id = ? AND browser_id = ?',
  ).bind(snapshotId, browserId).first<{ r2_key: string }>()
  if (!row)
    throw new Error('Snapshot not found')

  const snapshotObj = await bucket.get(row.r2_key)
  if (!snapshotObj)
    throw new Error('Snapshot bundle missing in storage')

  // 与 push 相同的两阶段——先写暂存，head CAS 成功后才提升为正式 bundle，
  // 这样 CAS 失败时正式 bundle 从未被改写，不需要「写回旧 bundle」这种本身也会失败的回滚
  const current = await readSyncHeadWithEtag(bucket, browserId)
  const currentHead = current?.head ?? null
  const versionId = crypto.randomUUID()
  const now = new Date().toISOString()
  const uploadedBytes = snapshotObj.size ?? 0

  const version: BrowserSyncVersion = {
    version: versionId,
    parentVersion: currentHead?.version ?? null,
    type: 'full',
    browserId,
    lastFullVersion: versionId,
    lastFullAt: now,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes,
    createdAt: now,
    files: {},
    deleted: [],
    // 内容以 bundle 为准，files 不是权威 manifest，客户端须走全量拉取
    manifestSource: 'bundle',
  }

  const head: BrowserSyncHead = {
    browserId,
    version: versionId,
    type: 'full',
    lastFullVersion: versionId,
    lastFullAt: now,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    updatedAt: now,
  }

  const discard = async () => {
    await bucket.delete(syncVersionKey(browserId, versionId)).catch(() => {})
    await deleteStagingBundle(bucket, browserId, versionId).catch(() => {})
  }
  let advanced: boolean
  try {
    await bucket.put(bundleStagingKey(browserId, versionId), snapshotObj.body, {
      httpMetadata: { contentType: 'application/gzip' },
    })
    await writeSyncVersion(bucket, browserId, version)
    advanced = await writeSyncHeadCas(bucket, head, current?.etag ?? null)
  }
  catch (err) {
    await discard()
    throw err
  }
  if (!advanced) {
    await discard()
    throw new SnapshotRestoreConflictError()
  }
  // head 已生效：提升失败时不回滚 head（与 push 一致），抛错让 Admin 重试恢复
  if (!await promoteStagingBundle(bucket, browserId, versionId))
    throw new Error('Restored bundle could not be promoted; retry the restore')

  // storage-state 属于恢复前的最后一次会话，不能再作为跨 OS 登录的权威来源
  await invalidateStorageState(bucket, browserId)

  await insertSyncLog(
    db,
    browserId,
    'admin-restore',
    'upload',
    `snapshot_restore_${snapshotId}`,
  )
}
