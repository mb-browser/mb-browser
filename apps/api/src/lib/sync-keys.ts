import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import type { ObjectStore, PutCondition } from '../ports/object-store.js'

/**
 * 每个 Browser 的对象都在 `browsers/<id>/` 下。服务端读写（STORAGE 绑定 / 本地目录）与直传预签名共用这一个根，
 * 存储目标的 prefix 不可配置——两边一旦不同，客户端直传的对象服务端就读不到。
 */
export const BROWSER_OBJECT_ROOT = 'browsers/'

export function syncHeadKey(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/sync/head.json`
}

export function syncVersionKey(browserId: string, versionId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/sync/versions/${versionId}.json`
}

export function syncObjectKey(browserId: string, hash: string): string {
  const normalized = hash.toLowerCase()
  return `${BROWSER_OBJECT_ROOT}${browserId}/sync/objects/${normalized.slice(0, 2)}/${normalized.slice(2, 4)}/${normalized}`
}

export function bundleKey(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/bundle.tar.gz`
}

/** 全量上传暂存，push 成功后提升为正式 bundle。 */
export function bundleStagingKey(browserId: string, versionId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/bundle-staging/${versionId}.tar.gz`
}

/**
 * 服务端物化的落脚点。放在暂存前缀下，isolate 中途被杀留下的残件由暂存清扫回收；
 * 文件名不是纯 UUID，客户端的暂存路由 / 预签名白名单写不到它。
 */
export function materializeStagingKey(browserId: string, versionId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/bundle-staging/materialize-${versionId}.tar.gz`
}

export function bundleStagingPrefix(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/bundle-staging/`
}

/** 随版本暂存的 storage-state，push 的 head CAS 成功后提升为正式 storage-state.json。 */
export function storageStateStagingKey(browserId: string, versionId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/storage-state-staging/${versionId}.json`
}

export function storageStateStagingPrefix(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/storage-state-staging/`
}

export function storageStateKey(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/storage-state.json`
}

export function manifestKey(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/manifest.json`
}

export function snapshotObjectKey(browserId: string, snapshotId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/snapshots/${snapshotId}.tar.gz`
}

export function syncObjectsPrefix(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/sync/objects/`
}

export function syncVersionsPrefix(browserId: string): string {
  return `${BROWSER_OBJECT_ROOT}${browserId}/sync/versions/`
}

export async function readSyncHead(
  bucket: ObjectStore,
  browserId: string,
): Promise<BrowserSyncHead | null> {
  const obj = await bucket.get(syncHeadKey(browserId))
  if (!obj)
    return null
  return obj.json() as Promise<BrowserSyncHead>
}

/** 同时返回 etag，供 head 条件写（CAS）使用。 */
export async function readSyncHeadWithEtag(
  bucket: ObjectStore,
  browserId: string,
): Promise<{ head: BrowserSyncHead, etag: string } | null> {
  const obj = await bucket.get(syncHeadKey(browserId))
  if (!obj)
    return null
  return { head: await obj.json() as BrowserSyncHead, etag: obj.etag }
}

/** 「对象必须还不存在」的条件写（各适配器负责映射到自己存储的原语，见 ports/object-store.ts）。 */
export function onlyIfAbsent(): PutCondition {
  return { absent: true }
}

/**
 * head 推进的 CAS。expectedEtag 为 null 表示「head 必须还不存在」。
 * 条件不满足返回 false（端口约定：onlyIf 不满足时 put 返回 null）。
 */
export async function writeSyncHeadCas(
  bucket: ObjectStore,
  head: BrowserSyncHead,
  expectedEtag: string | null,
): Promise<boolean> {
  const written = await bucket.put(syncHeadKey(head.browserId), JSON.stringify(head), {
    httpMetadata: { contentType: 'application/json' },
    onlyIf: expectedEtag === null ? onlyIfAbsent() : { etagMatches: expectedEtag },
  })
  return written !== null
}

/** 服务端内部（Admin 恢复 / 克隆）无条件写 head：不经过客户端并发路径。 */
export async function writeSyncHead(bucket: ObjectStore, head: BrowserSyncHead): Promise<void> {
  await bucket.put(syncHeadKey(head.browserId), JSON.stringify(head), {
    httpMetadata: { contentType: 'application/json' },
  })
}

/**
 * 写版本 JSON。返回 false 表示 `onlyIfAbsent` 条件不满足（该 version id 已有记录），没有写入任何东西。
 * - push 用 onlyIfAbsent，保证「写入成功」等价于「这份记录是本请求写的」，失败清理才不会删到别人的。
 * - customMetadata.createdAt 记服务端写入时间。对象的 uploaded 会被运维改写刷新，
 *   版本保留排序不能依赖它。
 */
export async function writeSyncVersion(
  bucket: ObjectStore,
  browserId: string,
  version: BrowserSyncVersion,
  options: { onlyIfAbsent?: boolean } = {},
): Promise<boolean> {
  const written = await bucket.put(syncVersionKey(browserId, version.version), JSON.stringify(version), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { createdAt: version.createdAt },
    ...(options.onlyIfAbsent ? { onlyIf: onlyIfAbsent() } : {}),
  })
  return written !== null
}

export async function resolveBundleKey(
  bucket: ObjectStore,
  browserId: string,
): Promise<string | null> {
  const key = bundleKey(browserId)
  if (await bucket.head(key))
    return key
  return null
}
