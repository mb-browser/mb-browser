import type { ObjectStore } from '../ports/object-store.js'
/**
 * ADR-020 §3：扩展对象回收。
 * - final：`extensions/<sha256>.zip`，只保留仍被 browser_extensions 引用、或写入未满 1h（防登记窗口竞态）的对象；
 * - staging：`extensions-staging/<browserId>/<originalSha>.zip`，commit 前崩溃的残留，超过 24h 删除；
 * - 前缀下不符合约定命名的对象一律不动（避免误删他人数据）。
 */

const FINAL_PREFIX = 'extensions/'
const STAGING_PREFIX = 'extensions-staging/'
const FINAL_MIN_AGE_MS = 60 * 60 * 1000
const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_DELETIONS_PER_RUN = 500
const SHA_RE = /^[a-f0-9]{64}$/

interface ListedObject {
  key: string
  uploaded: Date
}

async function listAllObjects(bucket: ObjectStore, prefix: string): Promise<ListedObject[]> {
  const objects: ListedObject[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    for (const item of page.objects)
      objects.push({ key: item.key, uploaded: item.uploaded })
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return objects
}

async function collectReferencedShas(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare(
    'SELECT DISTINCT sha256 FROM browser_extensions',
  ).all<{ sha256: string }>()
  return new Set((results ?? []).map(row => row.sha256))
}

export interface ExtensionGcResult {
  finalDeleted: number
  stagingDeleted: number
  retainedFinal: number
  scannedFinal: number
}

export async function gcOrphanExtensions(
  bucket: ObjectStore,
  db: D1Database,
  nowMs: number = Date.now(),
): Promise<ExtensionGcResult> {
  const referenced = await collectReferencedShas(db)
  const result: ExtensionGcResult = { finalDeleted: 0, stagingDeleted: 0, retainedFinal: 0, scannedFinal: 0 }

  for (const obj of await listAllObjects(bucket, FINAL_PREFIX)) {
    result.scannedFinal++
    const name = obj.key.slice(FINAL_PREFIX.length)
    const sha = name.endsWith('.zip') ? name.slice(0, -4) : ''
    if (!SHA_RE.test(sha))
      continue
    if (referenced.has(sha)) {
      result.retainedFinal++
      continue
    }
    if (nowMs - obj.uploaded.getTime() < FINAL_MIN_AGE_MS) {
      result.retainedFinal++
      continue
    }
    if (result.finalDeleted >= MAX_DELETIONS_PER_RUN)
      break
    await bucket.delete(obj.key)
    result.finalDeleted++
  }

  for (const obj of await listAllObjects(bucket, STAGING_PREFIX)) {
    if (nowMs - obj.uploaded.getTime() < STAGING_MAX_AGE_MS)
      continue
    if (result.stagingDeleted >= MAX_DELETIONS_PER_RUN)
      break
    await bucket.delete(obj.key)
    result.stagingDeleted++
  }

  return result
}