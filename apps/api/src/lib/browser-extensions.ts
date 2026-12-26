import type { BrowserExtensionRiskFlag, BrowserExtensionSummary } from '@mb-browser/shared'
import { EXTENSION_RISK_FLAGS } from '@mb-browser/shared'

/**
 * ADR-020：browser_extensions 登记表读写与对象键约定。
 * R2：final = `extensions/<sha256>.zip`（全局共享），staging = `extensions-staging/<browserId>/<originalSha>.zip`。
 */

interface BrowserExtensionRow {
  id: string
  browser_id: string
  name: string
  version: string
  sha256: string
  original_sha256: string
  public_key_b64: string | null
  chromium_extension_id: string
  size_bytes: number
  created_at: string
  created_by_user_id: string | null
  permissions_json?: string | null
  optional_permissions_json?: string | null
  host_permissions_json?: string | null
  content_script_matches_json?: string | null
  risk_flags_json?: string | null
}

export function extensionObjectKey(sha256: string): string {
  return `extensions/${sha256}.zip`
}

export function extensionStagingKey(browserId: string, originalSha256: string): string {
  return `extensions-staging/${browserId}/${originalSha256}.zip`
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value)
    return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 64)
      : []
  }
  catch {
    return []
  }
}

function parseRiskFlags(value: string | null | undefined): BrowserExtensionRiskFlag[] {
  const allowed = new Set<string>(EXTENSION_RISK_FLAGS)
  return parseStringArray(value).filter(
    (item): item is BrowserExtensionRiskFlag => allowed.has(item),
  )
}

function toSummary(row: BrowserExtensionRow): BrowserExtensionSummary {
  return {
    id: row.id,
    browserId: row.browser_id,
    name: row.name,
    version: row.version,
    sha256: row.sha256,
    originalSha256: row.original_sha256,
    chromiumExtensionId: row.chromium_extension_id,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    createdByUserId: row.created_by_user_id,
    permissions: parseStringArray(row.permissions_json),
    optionalPermissions: parseStringArray(row.optional_permissions_json),
    hostPermissions: parseStringArray(row.host_permissions_json),
    contentScriptMatches: parseStringArray(row.content_script_matches_json),
    riskFlags: parseRiskFlags(row.risk_flags_json),
  }
}

export async function listBrowserExtensions(
  db: D1Database,
  browserId: string,
): Promise<BrowserExtensionSummary[]> {
  const { results } = await db.prepare(
    'SELECT * FROM browser_extensions WHERE browser_id = ? ORDER BY created_at ASC',
  ).bind(browserId).all<BrowserExtensionRow>()
  return (results ?? []).map(toSummary)
}

export async function getBrowserExtension(
  db: D1Database,
  browserId: string,
  extensionId: string,
): Promise<BrowserExtensionSummary | null> {
  const row = await db.prepare(
    'SELECT * FROM browser_extensions WHERE browser_id = ? AND id = ?',
  ).bind(browserId, extensionId).first<BrowserExtensionRow>()
  return row ? toSummary(row) : null
}

/** 同一 original_sha256 若曾由服务端注入过 key，则复用，避免再上传导致 ID 漂移。 */
export async function findReusableExtensionKey(
  db: D1Database,
  originalSha256: string,
): Promise<string | null> {
  const row = await db.prepare(
    'SELECT public_key_b64 FROM browser_extensions WHERE original_sha256 = ? AND public_key_b64 IS NOT NULL LIMIT 1',
  ).bind(originalSha256).first<{ public_key_b64: string }>()
  return row?.public_key_b64 ?? null
}

/**
 * 同名扩展（升级）复用已注入的 key：版本演进时保持 Chromium ID 稳定。
 * 只看服务端注入过的 key（public_key_b64 非空）；用户自带 key 的包以新包为准。
 */
export async function findReusableExtensionKeyByName(
  db: D1Database,
  browserId: string,
  name: string,
): Promise<string | null> {
  const row = await db.prepare(
    'SELECT public_key_b64 FROM browser_extensions WHERE browser_id = ? AND name = ? AND public_key_b64 IS NOT NULL LIMIT 1',
  ).bind(browserId, name).first<{ public_key_b64: string }>()
  return row?.public_key_b64 ?? null
}

export interface InsertBrowserExtensionInput {
  id: string
  browserId: string
  name: string
  version: string
  sha256: string
  originalSha256: string
  publicKeyB64: string | null
  chromiumExtensionId: string
  sizeBytes: number
  createdByUserId: string | null
  permissions: string[]
  optionalPermissions: string[]
  hostPermissions: string[]
  contentScriptMatches: string[]
  riskFlags: BrowserExtensionRiskFlag[]
}

export async function insertBrowserExtension(
  db: D1Database,
  input: InsertBrowserExtensionInput,
): Promise<BrowserExtensionSummary> {
  await db.prepare(
    `INSERT INTO browser_extensions
      (id, browser_id, name, version, sha256, original_sha256, public_key_b64,
       chromium_extension_id, size_bytes, created_by_user_id,
       permissions_json, optional_permissions_json, host_permissions_json,
       content_script_matches_json, risk_flags_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.id,
      input.browserId,
      input.name,
      input.version,
      input.sha256,
      input.originalSha256,
      input.publicKeyB64,
      input.chromiumExtensionId,
      input.sizeBytes,
      input.createdByUserId,
      JSON.stringify(input.permissions),
      JSON.stringify(input.optionalPermissions),
      JSON.stringify(input.hostPermissions),
      JSON.stringify(input.contentScriptMatches),
      JSON.stringify(input.riskFlags),
    )
    .run()
  const summary = await getBrowserExtension(db, input.browserId, input.id)
  if (!summary)
    throw new Error('browser extension insert failed')
  return summary
}

/**
 * ADR-020 更新语义：同名扩展（同一 Browser）只保留一个版本。
 * 同一 D1 batch 内「删同名旧版本 + 插新行」，保证不会出现两版并存。
 */
export async function insertBrowserExtensionReplacingName(
  db: D1Database,
  input: InsertBrowserExtensionInput,
): Promise<BrowserExtensionSummary> {
  const removeOld = db.prepare(
    'DELETE FROM browser_extensions WHERE browser_id = ? AND name = ? AND sha256 != ?',
  ).bind(input.browserId, input.name, input.sha256)
  const insert = db.prepare(
    `INSERT INTO browser_extensions
      (id, browser_id, name, version, sha256, original_sha256, public_key_b64,
       chromium_extension_id, size_bytes, created_by_user_id,
       permissions_json, optional_permissions_json, host_permissions_json,
       content_script_matches_json, risk_flags_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.id,
    input.browserId,
    input.name,
    input.version,
    input.sha256,
    input.originalSha256,
    input.publicKeyB64,
    input.chromiumExtensionId,
    input.sizeBytes,
    input.createdByUserId,
    JSON.stringify(input.permissions),
    JSON.stringify(input.optionalPermissions),
    JSON.stringify(input.hostPermissions),
    JSON.stringify(input.contentScriptMatches),
    JSON.stringify(input.riskFlags),
  )
  await db.batch([removeOld, insert])
  const summary = await getBrowserExtension(db, input.browserId, input.id)
  if (!summary)
    throw new Error('browser extension insert failed')
  return summary
}

export async function findBrowserExtensionBySha(
  db: D1Database,
  browserId: string,
  sha256: string,
): Promise<BrowserExtensionSummary | null> {
  const row = await db.prepare(
    'SELECT * FROM browser_extensions WHERE browser_id = ? AND sha256 = ?',
  ).bind(browserId, sha256).first<BrowserExtensionRow>()
  return row ? toSummary(row) : null
}

export async function deleteBrowserExtension(
  db: D1Database,
  browserId: string,
  extensionId: string,
): Promise<boolean> {
  const { meta } = await db.prepare(
    'DELETE FROM browser_extensions WHERE browser_id = ? AND id = ?',
  ).bind(browserId, extensionId).run()
  return (meta.changes ?? 0) > 0
}
