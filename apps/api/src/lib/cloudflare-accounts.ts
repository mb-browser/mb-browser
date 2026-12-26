import type { CloudflareAccountInput, CloudflareAccountPublic } from '@mb-browser/shared'
import { decryptSecret, encryptSecret } from './secret-crypto.js'

export interface CloudflareAccountRow {
  id: string
  name: string
  account_id: string
  r2_bucket: string
  r2_endpoint: string | null
  r2_prefix: string
  access_key_id: string
  secret_access_key: string
  is_default: number
  use_worker_proxy: number
  status: string
  created_at: string
  updated_at: string
}

/**
 * r2_prefix 会拼进预签名 URL 的路径。只允许 `[A-Za-z0-9._/-]`，
 * 且不含空段 / `.` / `..` / 前导 `/`——其余字符在 URL 解析与 S3 签名里的编码规则不一致。
 */
export function isValidR2Prefix(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(value))
    return false
  const segments = (value.endsWith('/') ? value.slice(0, -1) : value).split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

export function rowToPublic(row: CloudflareAccountRow): CloudflareAccountPublic {
  return {
    id: row.id,
    name: row.name,
    accountId: row.account_id,
    r2Bucket: row.r2_bucket,
    r2Endpoint: row.r2_endpoint,
    r2Prefix: row.r2_prefix,
    isDefault: row.is_default === 1,
    useWorkerProxy: row.use_worker_proxy === 1,
    status: row.status as 'active' | 'disabled',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function listCloudflareAccounts(db: D1Database): Promise<CloudflareAccountPublic[]> {
  const { results } = await db.prepare(
    'SELECT * FROM cloudflare_accounts ORDER BY is_default DESC, created_at ASC',
  ).all()
  return (results ?? []).map(row => rowToPublic(row as unknown as CloudflareAccountRow))
}

export async function getCloudflareAccountById(db: D1Database, id: string): Promise<CloudflareAccountRow | null> {
  const row = await db.prepare('SELECT * FROM cloudflare_accounts WHERE id = ?').bind(id).first()
  return row ? row as unknown as CloudflareAccountRow : null
}

export async function getDefaultCloudflareAccount(db: D1Database): Promise<CloudflareAccountRow | null> {
  const row = await db.prepare(
    'SELECT * FROM cloudflare_accounts WHERE is_default = 1 AND status = ? LIMIT 1',
  ).bind('active').first()
  return row ? row as unknown as CloudflareAccountRow : null
}

export async function decryptAccountRow(
  row: CloudflareAccountRow,
  encryptionKey?: string,
): Promise<CloudflareAccountRow> {
  return {
    ...row,
    access_key_id: await decryptSecret(row.access_key_id, encryptionKey ?? ''),
    secret_access_key: await decryptSecret(row.secret_access_key, encryptionKey ?? ''),
  }
}

export async function resolveAccountForBrowser(
  db: D1Database,
  _browserId: string,
  encryptionKey?: string,
): Promise<CloudflareAccountRow | null> {
  const account = await getDefaultCloudflareAccount(db)
  if (!account)
    return null

  return decryptAccountRow(account, encryptionKey)
}

export async function clearOtherDefaults(db: D1Database, exceptId?: string): Promise<void> {
  if (exceptId) {
    await db.prepare('UPDATE cloudflare_accounts SET is_default = 0 WHERE id != ?').bind(exceptId).run()
  }
  else {
    await db.prepare('UPDATE cloudflare_accounts SET is_default = 0').run()
  }
}

export async function insertCloudflareAccount(
  db: D1Database,
  input: CloudflareAccountInput,
  encryptionKey?: string,
): Promise<CloudflareAccountPublic> {
  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  if (input.isDefault)
    await clearOtherDefaults(db)

  const accessKeyId = await encryptSecret(input.accessKeyId ?? '', encryptionKey ?? '')
  const secretAccessKey = await encryptSecret(input.secretAccessKey ?? '', encryptionKey ?? '')

  await db.prepare(
    `INSERT INTO cloudflare_accounts (
      id, name, account_id, r2_bucket, r2_endpoint, r2_prefix,
      access_key_id, secret_access_key, is_default, use_worker_proxy, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    input.name,
    input.accountId,
    input.r2Bucket,
    input.r2Endpoint ?? null,
    input.r2Prefix ?? 'browsers/',
    accessKeyId,
    secretAccessKey,
    input.isDefault ? 1 : 0,
    input.useWorkerProxy ? 1 : 0,
    input.status ?? 'active',
    now,
    now,
  ).run()

  const row = await getCloudflareAccountById(db, id)
  if (!row)
    throw new Error('Failed to create cloudflare account')
  return rowToPublic(row)
}

export async function updateCloudflareAccount(
  db: D1Database,
  id: string,
  input: Partial<CloudflareAccountInput>,
  encryptionKey?: string,
): Promise<CloudflareAccountPublic | null> {
  const existing = await getCloudflareAccountById(db, id)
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

  const now = new Date().toISOString()
  await db.prepare(
    `UPDATE cloudflare_accounts SET
      name = COALESCE(?, name),
      account_id = COALESCE(?, account_id),
      r2_bucket = COALESCE(?, r2_bucket),
      r2_endpoint = COALESCE(?, r2_endpoint),
      r2_prefix = COALESCE(?, r2_prefix),
      access_key_id = CASE WHEN ? IS NOT NULL THEN ? ELSE access_key_id END,
      secret_access_key = CASE WHEN ? IS NOT NULL THEN ? ELSE secret_access_key END,
      is_default = COALESCE(?, is_default),
      use_worker_proxy = COALESCE(?, use_worker_proxy),
      status = COALESCE(?, status),
      updated_at = ?
     WHERE id = ?`,
  ).bind(
    input.name ?? null,
    input.accountId ?? null,
    input.r2Bucket ?? null,
    input.r2Endpoint ?? null,
    input.r2Prefix ?? null,
    encryptedAccessKeyId,
    encryptedAccessKeyId,
    encryptedSecretKey,
    encryptedSecretKey,
    input.isDefault === undefined ? null : (input.isDefault ? 1 : 0),
    input.useWorkerProxy === undefined ? null : (input.useWorkerProxy ? 1 : 0),
    input.status ?? null,
    now,
    id,
  ).run()

  const row = await getCloudflareAccountById(db, id)
  return row ? rowToPublic(row) : null
}

export async function deleteCloudflareAccount(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM cloudflare_accounts WHERE id = ?').bind(id).run()
  return result.meta.changes > 0
}
