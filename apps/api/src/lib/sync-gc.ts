import type { BrowserSyncVersion } from '@mb-browser/shared'
import { readSyncHead, syncObjectsPrefix, syncVersionKey, syncVersionsPrefix } from './sync-keys.js'
import type { ObjectStore, StoredObject } from '../ports/object-store.js'

const MAX_VERSION_JSON_RETAINED = 150
/** 对象最小存活期：已上传、尚未被 push 引用的对象不能被 GC 抢先删掉。 */
export const SYNC_OBJECT_MIN_AGE_MS = 24 * 60 * 60 * 1000
/** head 链回溯上限，防止损坏的 parent 环导致死循环。 */
const MAX_HEAD_CHAIN_DEPTH = 1000

interface ListedKey {
  key: string
  uploaded: Date
  /** 版本 JSON 的排序时间：customMetadata.createdAt，缺失回落 uploaded（仅 withCreatedAt 时填充）。 */
  createdAtMs: number
}

/**
 * 版本的新旧以写入时记下的 createdAt 为准。
 * 键名按大小写不敏感匹配——经 S3 API 改写（运维脚本）后，自定义 metadata 的键会变成小写。
 */
function createdAtMs(item: StoredObject): number {
  for (const [name, value] of Object.entries(item.customMetadata ?? {})) {
    if (name.toLowerCase() !== 'createdat')
      continue
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed))
      return parsed
  }
  return item.uploaded.getTime()
}

async function listAllKeys(bucket: ObjectStore, prefix: string, options: { withCreatedAt?: boolean } = {}): Promise<ListedKey[]> {
  const keys: ListedKey[] = []
  let cursor: string | undefined

  do {
    // list 默认不带 customMetadata，需要显式 include（带上后单页可能不足 limit，按 truncated 翻页）
    const page = await bucket.list({
      prefix,
      cursor,
      limit: 1000,
      ...(options.withCreatedAt ? { include: ['customMetadata' as const] } : {}),
    })
    for (const item of page.objects)
      keys.push({ key: item.key, uploaded: item.uploaded, createdAtMs: options.withCreatedAt ? createdAtMs(item) : item.uploaded.getTime() })
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  return keys
}

function hashFromObjectKey(key: string): string | null {
  const parts = key.split('/')
  const hash = parts[parts.length - 1]
  return hash && /^[a-f0-9]{64}$/.test(hash) ? hash : null
}

async function readVersion(bucket: ObjectStore, key: string): Promise<BrowserSyncVersion | null> {
  const obj = await bucket.get(key)
  if (!obj)
    return null
  return obj.json() as Promise<BrowserSyncVersion>
}

/**
 * 版本保留集（D1）：按写入时间（createdAt，缺失回落 uploaded）最新的 N 个 ∪ head ∪ head 沿 parent 回溯到最近 full 的整条链。
 * version id 是随机 UUID，不能按 key 字典序判断新旧。prune 与对象 GC 共用此函数。
 */
export async function computeRetainedVersionKeys(
  bucket: ObjectStore,
  browserId: string,
): Promise<{ all: ListedKey[], retained: Set<string> }> {
  const all = await listAllKeys(bucket, syncVersionsPrefix(browserId), { withCreatedAt: true })
  const byTime = [...all].sort((a, b) => a.createdAtMs - b.createdAtMs || a.key.localeCompare(b.key))
  const retained = new Set(byTime.slice(-MAX_VERSION_JSON_RETAINED).map(item => item.key))

  const existing = new Set(all.map(item => item.key))
  const head = await readSyncHead(bucket, browserId)
  let currentId: string | null = head?.version ?? null
  for (let depth = 0; currentId && depth < MAX_HEAD_CHAIN_DEPTH; depth++) {
    const key = syncVersionKey(browserId, currentId)
    if (!existing.has(key))
      break
    retained.add(key)
    const record = await readVersion(bucket, key)
    if (!record || record.type === 'full')
      break
    currentId = record.parentVersion
  }

  return { all, retained }
}

export async function collectReferencedHashes(
  bucket: ObjectStore,
  browserId: string,
  retainedKeys?: Set<string>,
): Promise<Set<string>> {
  const retained = retainedKeys ?? (await computeRetainedVersionKeys(bucket, browserId)).retained
  const referenced = new Set<string>()
  for (const key of retained) {
    const version = await readVersion(bucket, key)
    if (!version)
      continue
    for (const entry of Object.values(version.files ?? {}))
      referenced.add(entry.hash)
  }
  return referenced
}

export async function gcOrphanSyncObjects(
  bucket: ObjectStore,
  browserId: string,
  nowMs: number = Date.now(),
): Promise<{ deleted: number, retained: number }> {
  const referenced = await collectReferencedHashes(bucket, browserId)
  const objectKeys = await listAllKeys(bucket, syncObjectsPrefix(browserId))

  let deleted = 0
  for (const { key, uploaded } of objectKeys) {
    const hash = hashFromObjectKey(key)
    if (!hash || referenced.has(hash))
      continue
    if (nowMs - uploaded.getTime() < SYNC_OBJECT_MIN_AGE_MS)
      continue
    await bucket.delete(key)
    deleted++
  }

  return { deleted, retained: referenced.size }
}

export async function pruneOldVersionManifests(
  bucket: ObjectStore,
  browserId: string,
): Promise<number> {
  const { all, retained } = await computeRetainedVersionKeys(bucket, browserId)
  const stale = all.filter(item => !retained.has(item.key))
  for (const { key } of stale)
    await bucket.delete(key)
  return stale.length
}
