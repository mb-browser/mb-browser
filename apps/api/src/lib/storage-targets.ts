import type { StorageTargetInput, StorageTargetPublic, StorageUploadMode } from '@mb-browser/shared'
import { decryptSecret, encryptSecret } from './secret-crypto.js'

/**
 * ADR-025：存储目标——客户端访问对象存储的方式（direct 预签名直传 / proxy 经服务端中转）。
 * 服务端自身读写哪种存储由入口注入的 ObjectStore 端口决定，不在这张表里。
 */
export interface StorageTargetRow {
  id: string
  name: string
  endpoint: string | null
  region: string
  bucket: string
  prefix: string
  access_key_id: string
  secret_access_key: string
  upload_mode: StorageUploadMode
  is_default: number
  status: string
  created_at: string
  updated_at: string
}

/**
 * prefix 会拼进预签名 URL 的路径。只允许 `[A-Za-z0-9._/-]`，
 * 且不含空段 / `.` / `..` / 前导 `/`——其余字符在 URL 解析与 S3 签名里的编码规则不一致。
 */
export function isValidStoragePrefix(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(value))
    return false
  const segments = (value.endsWith('/') ? value.slice(0, -1) : value).split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

/** endpoint 用于拼预签名 URL：只接受不带查询串 / 片段 / 凭据的 http(s) 地址。 */
export function isValidStorageEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '')
    return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && url.search === '' && url.hash === '' && url.username === '' && url.password === ''
  }
  catch {
    return false
  }
}

export function isStorageUploadMode(value: unknown): value is StorageUploadMode {
  return value === 'direct' || value === 'proxy'
}

export function rowToPublic(row: StorageTargetRow): StorageTargetPublic {
  return {
    id: row.id,
    name: row.name,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    prefix: row.prefix,
    uploadMode: row.upload_mode,
    hasCredentials: row.access_key_id !== '' && row.secret_access_key !== '',
    isDefault: row.is_default === 1,
    status: row.status as 'active' | 'disabled',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function listStorageTargets(db: D1Database): Promise<StorageTargetPublic[]> {
  const { results } = await db.prepare(
    'SELECT * FROM storage_targets ORDER BY is_default DESC, created_at ASC',
  ).all()
  return (results ?? []).map(row => rowToPublic(row as unknown as StorageTargetRow))
}

export async function getStorageTargetById(db: D1Database, id: string): Promise<StorageTargetRow | null> {
  const row = await db.prepare('SELECT * FROM storage_targets WHERE id = ?').bind(id).first()
  return row ? row as unknown as StorageTargetRow : null
}

export async function getDefaultStorageTarget(db: D1Database): Promise<StorageTargetRow | null> {
  const row = await db.prepare(
    'SELECT * FROM storage_targets WHERE is_default = 1 AND status = ? LIMIT 1',
  ).bind('active').first()
  return row ? row as unknown as StorageTargetRow : null
}

export async function decryptStorageTarget(
  row: StorageTargetRow,
  encryptionKey?: string,
): Promise<StorageTargetRow> {
  return {
    ...row,
    access_key_id: await decryptSecret(row.access_key_id, encryptionKey ?? ''),
    secret_access_key: await decryptSecret(row.secret_access_key, encryptionKey ?? ''),
  }
}

/** 某个 Browser 用哪个存储目标（目前统一用默认目标），密钥已解密。 */
export async function resolveStorageTargetForBrowser(
  db: D1Database,
  _browserId: string,
  encryptionKey?: string,
): Promise<StorageTargetRow | null> {
  const target = await getDefaultStorageTarget(db)
  if (!target)
    return null
  return decryptStorageTarget(target, encryptionKey)
}

async function clearOtherDefaults(db: D1Database, exceptId?: string): Promise<void> {
  if (exceptId)
    await db.prepare('UPDATE storage_targets SET is_default = 0 WHERE id != ?').bind(exceptId).run()
  else
    await db.prepare('UPDATE storage_targets SET is_default = 0').run()
}

export async function insertStorageTarget(
  db: D1Database,
  input: StorageTargetInput,
  encryptionKey?: string,
): Promise<StorageTargetPublic> {
  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  if (input.isDefault)
    await clearOtherDefaults(db)

  const accessKeyId = await encryptSecret(input.accessKeyId ?? '', encryptionKey ?? '')
  const secretAccessKey = await encryptSecret(input.secretAccessKey ?? '', encryptionKey ?? '')

  await db.prepare(
    `INSERT INTO storage_targets (
      id, name, endpoint, region, bucket, prefix,
      access_key_id, secret_access_key, upload_mode, is_default, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    input.name,
    input.endpoint ?? null,
    input.region || 'auto',
    input.bucket,
    input.prefix ?? 'browsers/',
    accessKeyId,
    secretAccessKey,
    input.uploadMode ?? 'proxy',
    input.isDefault ? 1 : 0,
    input.status ?? 'active',
    now,
    now,
  ).run()

  const row = await getStorageTargetById(db, id)
  if (!row)
    throw new Error('Failed to create storage target')
  return rowToPublic(row)
}

export async function updateStorageTarget(
  db: D1Database,
  id: string,
  input: Partial<StorageTargetInput>,
  encryptionKey?: string,
): Promise<StorageTargetPublic | null> {
  const existing = await getStorageTargetById(db, id)
  if (!existing)
    return null

  if (input.isDefault)
    await clearOtherDefaults(db, id)

  const encryptedAccessKeyId = input.accessKeyId !== undefined
    ? await encryptSecret(input.accessKeyId, encryptionKey ?? '')
    : null
  const encryptedSecretKey = input.secretAccessKey !== undefined
    ? await encryptSecret(input.secretAccessKey, encryptionKey ?? '')
    : null

  // endpoint 可显式清空（null），所以单独判断「是否提供」而不是 COALESCE
  const endpointProvided = input.endpoint !== undefined
  const now = new Date().toISOString()
  await db.prepare(
    `UPDATE storage_targets SET
      name = COALESCE(CAST(? AS TEXT), name),
      endpoint = CASE WHEN ? = 1 THEN CAST(? AS TEXT) ELSE endpoint END,
      region = COALESCE(CAST(? AS TEXT), region),
      bucket = COALESCE(CAST(? AS TEXT), bucket),
      prefix = COALESCE(CAST(? AS TEXT), prefix),
      access_key_id = CASE WHEN CAST(? AS TEXT) IS NOT NULL THEN CAST(? AS TEXT) ELSE access_key_id END,
      secret_access_key = CASE WHEN CAST(? AS TEXT) IS NOT NULL THEN CAST(? AS TEXT) ELSE secret_access_key END,
      upload_mode = COALESCE(CAST(? AS TEXT), upload_mode),
      is_default = COALESCE(CAST(? AS BIGINT), is_default),
      status = COALESCE(CAST(? AS TEXT), status),
      updated_at = ?
     WHERE id = ?`,
  ).bind(
    input.name ?? null,
    endpointProvided ? 1 : 0,
    endpointProvided ? (input.endpoint || null) : null,
    input.region || null,
    input.bucket ?? null,
    input.prefix ?? null,
    encryptedAccessKeyId,
    encryptedAccessKeyId,
    encryptedSecretKey,
    encryptedSecretKey,
    input.uploadMode ?? null,
    input.isDefault === undefined ? null : (input.isDefault ? 1 : 0),
    input.status ?? null,
    now,
    id,
  ).run()

  const row = await getStorageTargetById(db, id)
  return row ? rowToPublic(row) : null
}

export async function deleteStorageTarget(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM storage_targets WHERE id = ?').bind(id).run()
  return result.meta.changes > 0
}
