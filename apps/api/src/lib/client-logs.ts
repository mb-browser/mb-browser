import type { ClientLogUpload } from '@mb-browser/shared'
import type { ObjectStore, StoredObject } from '../ports/object-store.js'

export const CLIENT_LOG_PREFIX = 'client-logs/'
export const CLIENT_LOG_RETENTION_DAYS = 30
export const CLIENT_LOG_MAX_BYTES = 20 * 1024 * 1024
/** multipart 边界/字段的允许开销；先按 Content-Length 拒绝明显超限的请求。 */
export const CLIENT_LOG_MAX_BODY_BYTES = CLIENT_LOG_MAX_BYTES + 1024 * 1024
export const CLIENT_LOG_MAX_PER_DAY = 5
export const CLIENT_LOG_WINDOW_MS = 24 * 60 * 60 * 1000

/** userId 只作为 key 片段：只保留安全字符，避免逃出前缀、`..` 或响应头注入。 */
function safeUserSegment(userId: string): string {
  return userId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'unknown'
}

export function clientLogKey(userId: string, now: Date, suffix: string): string {
  const day = now.toISOString().slice(0, 10).replace(/-/g, '')
  const safeSuffix = suffix.replace(/[^A-Za-z0-9]/g, '').slice(0, 16) || 'x'
  return `${CLIENT_LOG_PREFIX}${day}/${safeUserSegment(userId)}/${now.getTime()}-${safeSuffix}.zip`
}

export function exceedsClientLogBodyLimit(contentLength: string | undefined): boolean {
  // NaN 比较为 false；Infinity 等异常值按超限处理。
  return Number(contentLength) > CLIENT_LOG_MAX_BODY_BYTES
}

/** 只接受 ZIP 魔数，避免把任意二进制当诊断包存进 R2。 */
export function isZipBundle(data: ArrayBuffer): boolean {
  if (data.byteLength < 4)
    return false
  const bytes = new Uint8Array(data, 0, 4)
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4B)
    return false
  // local file header / empty archive / spanned archive
  return (bytes[2] === 0x03 && bytes[3] === 0x04)
    || (bytes[2] === 0x05 && bytes[3] === 0x06)
    || (bytes[2] === 0x07 && bytes[3] === 0x08)
}

/** 只接受本服务生成的 key 形状，避免下载任意对象或构造异常文件名。 */
export function isClientLogKey(key: string): boolean {
  return /^client-logs\/\d{8}\/[A-Za-z0-9_-]+\/\d+-[A-Za-z0-9]+\.zip$/.test(key)
    && key.length <= 512
}

function toUpload(obj: StoredObject): ClientLogUpload {
  const meta = obj.customMetadata ?? {}
  return {
    key: obj.key,
    size: obj.size,
    uploadedAt: obj.uploaded.toISOString(),
    reason: meta.reason ?? null,
    userId: meta.userId ?? null,
    machineId: meta.machineId ?? null,
    appVersion: meta.appVersion ?? null,
    platform: meta.platform ?? null,
  }
}

export async function listClientLogUploads(
  bucket: ObjectStore,
  limit = 100,
  maxObjects = 10_000,
): Promise<ClientLogUpload[]> {
  // R2 按 key 升序返回；只取第一页会始终看到最旧的一批，必须翻页后按时间倒序截断。
  const objects: StoredObject[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({
      prefix: CLIENT_LOG_PREFIX,
      cursor,
      limit: 1000,
      include: ['customMetadata'],
    })
    objects.push(...page.objects)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor && objects.length < maxObjects)

  return objects
    .filter(obj => isClientLogKey(obj.key))
    .map(toUpload)
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    .slice(0, limit)
}

/** 删除超过保留期的诊断包；收集完 key 再批量删，避免 cursor 失效。 */
export async function pruneClientLogUploads(
  bucket: ObjectStore,
  nowMs: number = Date.now(),
): Promise<{ deleted: number }> {
  const cutoff = new Date(nowMs - CLIENT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: CLIENT_LOG_PREFIX, cursor, limit: 1000 })
    for (const obj of page.objects) {
      if (obj.uploaded.getTime() < cutoff.getTime())
        keys.push(obj.key)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  // R2 单次 delete 最多 1000 个 key；超过时分批，避免整批失败。
  let deleted = 0
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000)
    await bucket.delete(batch)
    deleted += batch.length
  }
  return { deleted }
}