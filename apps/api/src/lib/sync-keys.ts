import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'

export function syncHeadKey(browserId: string): string {
  return `browsers/${browserId}/sync/head.json`
}

export function syncVersionKey(browserId: string, versionId: string): string {
  return `browsers/${browserId}/sync/versions/${versionId}.json`
}

export function syncObjectKey(browserId: string, hash: string): string {
  const normalized = hash.toLowerCase()
  return `browsers/${browserId}/sync/objects/${normalized.slice(0, 2)}/${normalized.slice(2, 4)}/${normalized}`
}

export function bundleKey(browserId: string): string {
  return `browsers/${browserId}/bundle.tar.gz`
}

/** 全量上传暂存，push 成功后提升为正式 bundle。 */
export function bundleStagingKey(browserId: string, versionId: string): string {
  return `browsers/${browserId}/bundle-staging/${versionId}.tar.gz`
}

/**
 * 服务端物化的落脚点。放在暂存前缀下，isolate 中途被杀留下的残件由暂存清扫回收；
 * 文件名不是纯 UUID，客户端的暂存路由 / 预签名白名单写不到它。
 */
export function materializeStagingKey(browserId: string, versionId: string): string {
  return `browsers/${browserId}/bundle-staging/materialize-${versionId}.tar.gz`
}

export function bundleStagingPrefix(browserId: string): string {
  return `browsers/${browserId}/bundle-staging/`
}

/** 随版本暂存的 storage-state，push 的 head CAS 成功后提升为正式 storage-state.json。 */
export function storageStateStagingKey(browserId: string, versionId: string): string {
  return `browsers/${browserId}/storage-state-staging/${versionId}.json`
}

export function storageStateStagingPrefix(browserId: string): string {
  return `browsers/${browserId}/storage-state-staging/`
}

export function storageStateKey(browserId: string): string {
  return `browsers/${browserId}/storage-state.json`
}

export function manifestKey(browserId: string): string {
  return `browsers/${browserId}/manifest.json`
}

export function snapshotObjectKey(browserId: string, snapshotId: string): string {
  return `browsers/${browserId}/snapshots/${snapshotId}.tar.gz`
}

export function syncObjectsPrefix(browserId: string): string {
  return `browsers/${browserId}/sync/objects/`
}

export function syncVersionsPrefix(browserId: string): string {
  return `browsers/${browserId}/sync/versions/`
}

export async function readSyncHead(
  bucket: R2Bucket,
  browserId: string,
): Promise<BrowserSyncHead | null> {
  const obj = await bucket.get(syncHeadKey(browserId))
  if (!obj)
    return null
  return obj.json() as Promise<BrowserSyncHead>
}

/** 同时返回 etag，供 head 条件写（CAS）使用。 */
export async function readSyncHeadWithEtag(
  bucket: R2Bucket,
  browserId: string,
): Promise<{ head: BrowserSyncHead, etag: string } | null> {
  const obj = await bucket.get(syncHeadKey(browserId))
  if (!obj)
    return null
  return { head: await obj.json() as BrowserSyncHead, etag: obj.etag }
}

/**
 * 「对象必须还不存在」的条件写。
 * R2 文档里 `R2Conditional.etagDoesNotMatch` 是字面字符串比较，没有说明 `*` 是通配；
 * 文档明确支持的是以 Headers 形式传 `If-None-Match: *`（除 If-Range 外的条件头都支持）。
 */
export function onlyIfAbsent(): Headers {
  return new Headers({ 'If-None-Match': '*' })
}

/**
 * head 推进的 CAS。expectedEtag 为 null 表示「head 必须还不存在」。
 * 条件不满足返回 false（R2 put 在 onlyIf 失败时返回 null）。
 */
export async function writeSyncHeadCas(
  bucket: R2Bucket,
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
export async function writeSyncHead(bucket: R2Bucket, head: BrowserSyncHead): Promise<void> {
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
  bucket: R2Bucket,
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
  bucket: R2Bucket,
  browserId: string,
): Promise<string | null> {
  const key = bundleKey(browserId)
  if (await bucket.head(key))
    return key
  return null
}
