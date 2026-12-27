import { isSafeSyncRelPath } from '@mb-browser/shared'
import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import { syncObjectKey, syncVersionKey } from './sync-keys.js'
import type { ObjectStore } from '../ports/object-store.js'

export type SyncPushCheckResult =
  | { ok: true }
  | { ok: false, error: string, status: 400 | 409, code?: string, headVersion?: string }

/**
 * push 版本校验：
 * - 运行时校验 type，避免伪造 type 同时跳过 delta/full 分支；
 * - 正常路径要求 parentVersion 与当前 head 一致（冲突的判定点）；
 * - force 仅允许 full（delta 依赖旧 baseline，物化可能缺对象），并跳过 parent 校验。
 */
export function validateSyncPush(
  version: BrowserSyncVersion,
  currentHead: BrowserSyncHead | null,
  force: boolean,
): SyncPushCheckResult {
  const type = version.type as string
  if (type !== 'full' && type !== 'delta')
    return { ok: false, error: `Unsupported version type: ${type}`, status: 400 }

  if (force) {
    if (type !== 'full')
      return { ok: false, error: 'Force push requires a full version', status: 400 }
    return { ok: true }
  }

  if (type === 'delta') {
    if (!currentHead)
      return { ok: false, error: 'Cannot push delta without existing head', status: 409, code: 'sync_conflict' }
    if (version.parentVersion !== currentHead.version) {
      return {
        ok: false,
        error: 'parentVersion does not match head',
        status: 409,
        code: 'sync_conflict',
        headVersion: currentHead.version,
      }
    }
  }

  if (type === 'full' && currentHead && version.parentVersion !== currentHead.version) {
    return {
      ok: false,
      error: 'parentVersion does not match head',
      status: 409,
      code: 'sync_conflict',
      headVersion: currentHead.version,
    }
  }

  return { ok: true }
}

// ---- 版本记录结构校验（路径 / hash / size / version id）----

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH_RE = /^[a-f0-9]{64}$/
/** 单个版本记录的文件条目上限，防止超大 JSON 拖垮 Worker。 */
export const SYNC_PUSH_MAX_FILES = 200_000
/** 单次 push 最多对多少个「变化对象」做 R2 head 确认；超出部分交给物化阶段发现缺失（子请求上限）。 */
export const SYNC_PUSH_MAX_OBJECT_CHECKS = 500

export type SyncPushPayloadResult =
  | { ok: true, version: BrowserSyncVersion }
  | { ok: false, error: string, status: 400, code: 'invalid_body' }

function invalid(error: string): SyncPushPayloadResult {
  return { ok: false, error, status: 400, code: 'invalid_body' }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** push 请求体的运行时结构校验：TS 类型对恶意客户端无约束力。 */
export function validateSyncPushPayload(body: unknown, browserId: string): SyncPushPayloadResult {
  if (!isPlainObject(body))
    return invalid('Request body must be a version object')
  if (body.browserId !== browserId)
    return invalid('browserId mismatch')
  if (typeof body.version !== 'string' || !UUID_RE.test(body.version))
    return invalid('version must be a UUID')
  if (body.parentVersion !== null && typeof body.parentVersion !== 'string')
    return invalid('parentVersion must be a string or null')

  const files = body.files
  if (!isPlainObject(files))
    return invalid('files must be an object')
  const keys = Object.keys(files)
  if (keys.length > SYNC_PUSH_MAX_FILES)
    return invalid('Too many files in version')
  for (const key of keys) {
    if (!isSafeSyncRelPath(key))
      return invalid('Unsafe file path in version')
    const entry = files[key]
    if (!isPlainObject(entry))
      return invalid('Invalid file entry')
    if (typeof entry.hash !== 'string' || !HASH_RE.test(entry.hash))
      return invalid('Invalid file hash')
    if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0)
      return invalid('Invalid file size')
  }

  const deleted = body.deleted
  if (!Array.isArray(deleted) || !deleted.every(isSafeSyncRelPath))
    return invalid('deleted must be an array of safe paths')

  return { ok: true, version: body as unknown as BrowserSyncVersion }
}

export type SyncPushStorageResult =
  | { ok: true }
  | { ok: false, error: string, status: 400, code: 'invalid_body' | 'sync_object_missing' }

/**
 * 存储侧校验：version id 不得覆盖已有记录；delta 中相对父版本新增/变化的对象必须已上传。
 * 只看变化部分，避免大 manifest 触发子请求上限。
 */
export async function checkSyncPushStorage(
  bucket: ObjectStore,
  browserId: string,
  version: BrowserSyncVersion,
): Promise<SyncPushStorageResult> {
  if (await bucket.head(syncVersionKey(browserId, version.version)))
    return { ok: false, error: 'Version already exists', status: 400, code: 'invalid_body' }

  if (version.type !== 'delta')
    return { ok: true }

  let parentFiles: BrowserSyncVersion['files'] = {}
  if (version.parentVersion) {
    const parent = await bucket.get(syncVersionKey(browserId, version.parentVersion))
    if (parent)
      parentFiles = (await parent.json<BrowserSyncVersion>()).files ?? {}
  }

  const hashes = new Set<string>()
  for (const [path, entry] of Object.entries(version.files)) {
    if (parentFiles[path]?.hash !== entry.hash)
      hashes.add(entry.hash)
  }

  const toCheck = [...hashes].slice(0, SYNC_PUSH_MAX_OBJECT_CHECKS)
  for (let i = 0; i < toCheck.length; i += 20) {
    const batch = toCheck.slice(i, i + 20)
    const heads = await Promise.all(batch.map(hash => bucket.head(syncObjectKey(browserId, hash))))
    const missing = batch.find((_, idx) => !heads[idx])
    if (missing)
      return { ok: false, error: `Sync object missing: ${missing}`, status: 400, code: 'sync_object_missing' }
  }
  return { ok: true }
}
