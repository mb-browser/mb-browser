import type { BrowserSyncVersion } from '@mb-browser/shared'
import { LOG_EVENTS } from '@mb-browser/shared'
import { alertEnv, notifyAlert } from './alerts.js'
import { apiLogger } from './logger.js'
import { replaceBundleIfHead } from './bundle-staging.js'
import { tarGzipStream, type TarStreamEntry } from './tar-gzip.js'
import { materializeStagingKey, readSyncHead, syncObjectKey, syncVersionKey } from './sync-keys.js'
import type { MultipartUpload, ObjectStore, UploadedPart } from '../ports/object-store.js'

/** Worker 物化硬上限（与 core FORCE_FULL_BEFORE_MATERIALIZE_BYTES=80MiB 配对） */
export { SERVER_MATERIALIZE_MAX_BYTES } from '@mb-browser/shared'
import { SERVER_MATERIALIZE_MAX_BYTES } from '@mb-browser/shared'

/**
 * 物化未产出 bundle 的原因：写入 sync_log 与告警，Admin 据此看到「bundle 落后于 head」。
 * `superseded`不是失败：head 已被恢复或更新的 push 推进，这份 bundle 不该再写。
 */
export type MaterializeFailReason = 'too_large' | 'object_missing' | 'no_objects' | 'version_not_found' | 'superseded'

export interface MaterializeResult {
  ok: boolean
  bundleSize: number
  reason?: MaterializeFailReason
  totalBytes?: number
  missingCount?: number
}

/**
 * 分片大小。gzip 输出长度事先未知，R2 的单次 put 需要已知长度的 body，
 * 所以攒满一片传一片；R2 要求除最后一片外各片等长。内存里同时只有这一片。
 */
export const MATERIALIZE_PART_BYTES = 8 * 1024 * 1024

export interface MaterializeOptions {
  /** 仅测试用：缩小分片以便用小数据走到分片路径。 */
  partBytes?: number
}

/** 把字节流写到 `key`：不足一片直接 put，否则走分片上传。返回写入的总字节数。 */
async function uploadStream(
  bucket: ObjectStore,
  key: string,
  stream: ReadableStream<Uint8Array>,
  partBytes: number,
): Promise<number> {
  const httpMetadata = { contentType: 'application/gzip' }
  const reader = stream.getReader()
  const buffer = new Uint8Array(partBytes)
  const parts: UploadedPart[] = []
  let upload: MultipartUpload | null = null
  let filled = 0
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      let offset = 0
      while (offset < value.byteLength) {
        const take = Math.min(partBytes - filled, value.byteLength - offset)
        buffer.set(value.subarray(offset, offset + take), filled)
        filled += take
        offset += take
        if (filled === partBytes) {
          upload ??= await bucket.createMultipartUpload(key, { httpMetadata })
          parts.push(await upload.uploadPart(parts.length + 1, buffer))
          total += filled
          filled = 0
        }
      }
    }
    const tail = buffer.subarray(0, filled)
    if (!upload) {
      await bucket.put(key, tail, { httpMetadata })
      return filled
    }
    if (filled > 0)
      parts.push(await upload.uploadPart(parts.length + 1, tail))
    await upload.complete(parts)
    return total + filled
  }
  catch (err) {
    await reader.cancel(err).catch(() => {})
    await upload?.abort().catch(() => {})
    throw err
  }
}

export async function materializeBundleFromVersion(
  bucket: ObjectStore,
  browserId: string,
  version: BrowserSyncVersion,
  env?: Env,
  options: MaterializeOptions = {},
): Promise<MaterializeResult> {
  const fileEntries = Object.entries(version.files)
  const totalBytes = fileEntries.reduce((n, [, f]) => n + f.size, 0)
  const log = apiLogger.child({ phase: 'materialize', browserId })

  if (totalBytes > SERVER_MATERIALIZE_MAX_BYTES) {
    const reason = 'too_large'
    await reportMaterializeFail(browserId, totalBytes, reason, env)
    return { ok: false, bundleSize: 0, reason, totalBytes }
  }

  if (fileEntries.length === 0) {
    const reason = 'no_objects'
    await reportMaterializeFail(browserId, totalBytes, reason, env)
    return { ok: false, bundleSize: 0, reason, totalBytes }
  }

  const superseded = (): MaterializeResult => {
    log.info(LOG_EVENTS.syncMaterializeSuperseded, 'head moved; bundle left to the newer version', { version: version.version })
    return { ok: false, bundleSize: 0, reason: 'superseded', totalBytes }
  }
  // head 已不是这个版本就不必读对象；真正的保护在 replaceBundleIfHead 的条件写
  if ((await readSyncHead(bucket, browserId))?.version !== version.version)
    return superseded()

  // 错误对象穿过 CompressionStream 后不保证还是同一个实例，缺失信息单独带出来
  let missing: { path: string, hash: string } | null = null
  async function* entries(): AsyncGenerator<TarStreamEntry> {
    for (const [path, entry] of fileEntries) {
      const obj = await bucket.get(syncObjectKey(browserId, entry.hash))
      if (!obj) {
        missing = { path, hash: entry.hash }
        throw new Error(`sync object missing: ${entry.hash}`)
      }
      // 头里写 R2 的实际大小：与 manifest 不一致时也能产出自洽的归档
      yield { path, size: obj.size, body: obj.body }
    }
  }

  const stagingKey = materializeStagingKey(browserId, version.version)
  try {
    try {
      await uploadStream(bucket, stagingKey, tarGzipStream(entries()), options.partBytes ?? MATERIALIZE_PART_BYTES)
    }
    catch (err) {
      const lost = missing as { path: string, hash: string } | null
      if (!lost)
        throw err
      // 任一对象缺失即失败，绝不用残缺文件集覆盖 bundle。流式读取在第一个缺失处就停
      log.warn(LOG_EVENTS.syncMaterializeMissingObject, 'missing object', lost)
      const reason = 'object_missing'
      await reportMaterializeFail(browserId, totalBytes, reason, env, { missingCount: 1 })
      return { ok: false, bundleSize: 0, reason, totalBytes, missingCount: 1 }
    }

    const replaced = await replaceBundleIfHead(bucket, browserId, version.version, stagingKey)
    if (!replaced.ok) {
      if (replaced.reason === 'head_moved')
        return superseded()
      throw new Error(`materialized bundle not written: ${replaced.reason}`)
    }
    log.info(LOG_EVENTS.syncMaterializeSuccess, 'materialized', { version: version.version, bytes: replaced.bundleSize })
    return { ok: true, bundleSize: replaced.bundleSize, totalBytes }
  }
  finally {
    await bucket.delete(stagingKey).catch(() => {})
  }
}

export async function materializeFromHead(
  bucket: ObjectStore,
  browserId: string,
  versionId: string,
  env?: Env,
  options: MaterializeOptions = {},
): Promise<MaterializeResult> {
  const obj = await bucket.get(syncVersionKey(browserId, versionId))
  if (!obj) {
    const reason = 'version_not_found'
    await reportMaterializeFail(browserId, 0, reason, env)
    return { ok: false, bundleSize: 0, reason, totalBytes: 0 }
  }

  const version = await obj.json() as BrowserSyncVersion
  return materializeBundleFromVersion(bucket, browserId, version, env, options)
}

async function reportMaterializeFail(
  browserId: string,
  totalBytes: number,
  reason: MaterializeFailReason,
  env?: Env,
  extra?: { missingCount?: number },
): Promise<void> {
  apiLogger.error(LOG_EVENTS.syncMaterializeFail, 'materialize failed', { phase: 'materialize', browserId, totalBytes, reason, ...extra })
  if (!env)
    return
  await notifyAlert(alertEnv(env), {
    kind: 'materialize_fail',
    title: 'Sync materialize failed',
    body: reason,
    at: new Date().toISOString(),
    ctx: { browserId, totalBytes, reason, ...extra },
  })
}
