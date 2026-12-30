import type {
  BrowserConfigPublic,
  BrowserConfigAuditEntry,
  BrowserGeoMode,
  ProxyProfileKind,
  UpdateBrowserConfigInput,
} from '@mb-browser/shared'
import { decryptSecret, encryptSecret } from './secret-crypto.js'
import { canBindProxyProfile, proxyProfileExists } from './proxy-profiles.js'

const GEO_MODES = new Set<BrowserGeoMode>(['auto_lookup', 'manual', 'cloakbrowser_geoip'])

export interface BrowserConfigRow {
  id: string
  name?: string
  user_agent: string | null
  proxy_server: string | null
  proxy_username: string | null
  proxy_password_enc: string | null
  proxy_bypass: string | null
  proxy_profile_id: string | null
  fingerprint_seed: string | null
  geo_mode: string
  timezone: string | null
  locale: string | null
  geo_lookup_template_id: string | null
  geo_resolved_at: string | null
  geo_resolved_ip: string | null
  humanize: number
  viewport_json: string | null
  config_version: number
  updated_at: string
}

/** 非 admin 绑定了没有分配给自己的代理档案。 */
export class ProxyProfileNotGrantedError extends Error {
  constructor() {
    super('Proxy profile is not assigned to you')
    this.name = 'ProxyProfileNotGrantedError'
  }
}

export interface AuthActor {
  sub: string
  username: string
  role: string
}

function parseViewport(raw: string | null): { width: number, height: number } | null {
  if (!raw)
    return null
  try {
    const parsed = JSON.parse(raw) as { width?: number, height?: number }
    if (typeof parsed.width === 'number' && typeof parsed.height === 'number')
      return { width: parsed.width, height: parsed.height }
  }
  catch {
    // ignore
  }
  return null
}

export interface BoundProxyProfile {
  id: string
  name: string
  kind: ProxyProfileKind
}

export function rowToBrowserConfigPublic(
  row: BrowserConfigRow,
  proxyProfile: BoundProxyProfile | null = null,
): BrowserConfigPublic {
  const server = row.proxy_server
  const username = row.proxy_username
  const hasPassword = Boolean(row.proxy_password_enc)

  const geoMode = GEO_MODES.has(row.geo_mode as BrowserGeoMode)
    ? row.geo_mode as BrowserGeoMode
    : 'auto_lookup'

  return {
    browserId: row.id,
    userAgent: row.user_agent,
    fingerprintSeed: row.fingerprint_seed,
    proxy: {
      server,
      username,
      bypass: row.proxy_bypass,
      hasPassword,
    },
    // ADR-021：启动链优先使用绑定的代理档案；legacy proxy_* 字段保留以便回退
    proxyProfile,
    geoMode,
    timezone: row.timezone,
    locale: row.locale,
    geoLookupTemplateId: row.geo_lookup_template_id,
    geoResolvedAt: row.geo_resolved_at,
    geoResolvedIp: row.geo_resolved_ip,
    humanize: row.humanize === 1,
    viewport: parseViewport(row.viewport_json),
    configVersion: row.config_version,
    updatedAt: row.updated_at,
  }
}

export function redactBrowserConfigForAudit(
  config: BrowserConfigPublic,
): Record<string, unknown> {
  return {
    userAgent: config.userAgent,
    fingerprintSeed: config.fingerprintSeed,
    proxy: {
      server: config.proxy.server,
      username: config.proxy.username,
      bypass: config.proxy.bypass,
      hasPassword: config.proxy.hasPassword,
    },
    proxyProfileId: config.proxyProfile?.id ?? null,
    geoMode: config.geoMode,
    timezone: config.timezone,
    locale: config.locale,
    geoLookupTemplateId: config.geoLookupTemplateId,
    humanize: config.humanize,
    viewport: config.viewport,
    configVersion: config.configVersion,
  }
}

export function computeChangedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed: string[] = []
  for (const key of keys) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      changed.push(key)
  }
  return changed.sort()
}

function assertGeoMode(value: string | undefined): BrowserGeoMode | undefined {
  if (value === undefined)
    return undefined
  if (!GEO_MODES.has(value as BrowserGeoMode))
    throw new Error(`Invalid geoMode: ${value}`)
  return value as BrowserGeoMode
}

async function ensureGeoTemplateExists(db: D1Database, templateId: string | null): Promise<void> {
  if (!templateId)
    return
  const row = await db.prepare('SELECT id FROM geo_lookup_templates WHERE id = ?').bind(templateId).first()
  if (!row)
    throw new Error('Geo lookup template not found')
}

async function loadBoundProfile(
  db: D1Database,
  profileId: string | null,
): Promise<BoundProxyProfile | null> {
  if (!profileId)
    return null
  const row = await db.prepare('SELECT id, name, kind FROM proxy_profiles WHERE id = ?')
    .bind(profileId)
    .first<{ id: string, name: string, kind: string }>()
  return row ? { id: row.id, name: row.name, kind: row.kind as ProxyProfileKind } : null
}

export async function getBrowserConfig(
  db: D1Database,
  browserId: string,
): Promise<BrowserConfigPublic | null> {
  const row = await db.prepare('SELECT * FROM browsers WHERE id = ?').bind(browserId).first<BrowserConfigRow>()
  if (!row)
    return null
  return rowToBrowserConfigPublic(row, await loadBoundProfile(db, row.proxy_profile_id))
}

export async function updateBrowserConfig(
  db: D1Database,
  browserId: string,
  input: UpdateBrowserConfigInput,
  actor: AuthActor,
  encryptionKey: string,
  options?: { instanceId?: string },
): Promise<BrowserConfigPublic> {
  const existingRow = await db.prepare('SELECT * FROM browsers WHERE id = ?').bind(browserId).first<BrowserConfigRow>()
  if (!existingRow)
    throw new Error('Browser not found')

  const beforePublic = rowToBrowserConfigPublic(
    existingRow,
    await loadBoundProfile(db, existingRow.proxy_profile_id),
  )
  const beforeAudit = redactBrowserConfigForAudit(beforePublic)

  const sets: string[] = []
  const binds: unknown[] = []

  if (input.userAgent !== undefined) {
    sets.push('user_agent = ?')
    binds.push(input.userAgent)
  }
  if (input.fingerprintSeed !== undefined) {
    sets.push('fingerprint_seed = ?')
    binds.push(input.fingerprintSeed)
  }
  if (input.geoMode !== undefined) {
    sets.push('geo_mode = ?')
    binds.push(assertGeoMode(input.geoMode))
  }
  if (input.timezone !== undefined) {
    sets.push('timezone = ?')
    binds.push(input.timezone)
  }
  if (input.locale !== undefined) {
    sets.push('locale = ?')
    binds.push(input.locale)
  }
  if (input.geoLookupTemplateId !== undefined) {
    await ensureGeoTemplateExists(db, input.geoLookupTemplateId)
    sets.push('geo_lookup_template_id = ?')
    binds.push(input.geoLookupTemplateId)
  }
  if (input.humanize !== undefined) {
    sets.push('humanize = ?')
    binds.push(input.humanize ? 1 : 0)
  }
  if (input.viewport !== undefined) {
    sets.push('viewport_json = ?')
    binds.push(input.viewport ? JSON.stringify(input.viewport) : null)
  }

  if (input.proxy !== undefined) {
    if (input.proxy === null) {
      sets.push('proxy_server = ?', 'proxy_username = ?', 'proxy_password_enc = ?', 'proxy_bypass = ?')
      binds.push(null, null, null, null)
    }
    else {
      if (input.proxy.server !== undefined) {
        sets.push('proxy_server = ?')
        binds.push(input.proxy.server)
      }
      if (input.proxy.username !== undefined) {
        sets.push('proxy_username = ?')
        binds.push(input.proxy.username)
      }
      if (input.proxy.bypass !== undefined) {
        sets.push('proxy_bypass = ?')
        binds.push(input.proxy.bypass)
      }
      if (input.proxy.password !== undefined) {
        if (input.proxy.password === '') {
          sets.push('proxy_password_enc = ?')
          binds.push(null)
        }
        else if (input.proxy.password) {
          sets.push('proxy_password_enc = ?')
          binds.push(await encryptSecret(input.proxy.password, encryptionKey))
        }
      }
    }
  }

  if (input.proxyProfileId !== undefined) {
    if (input.proxyProfileId === null) {
      sets.push('proxy_profile_id = ?')
      binds.push(null)
    }
    else {
      if (typeof input.proxyProfileId !== 'string')
        throw new Error('Proxy profile not found')
      // 只在「换成另一个档案」时校验分配。配置表单每次保存都带着当前的 proxyProfileId，
      // 分配被撤销后若连原值也拒绝，这个 Browser 的其他配置就再也存不了；
      // 已绑定的档案保持可用，但撤销后不能再绑到别的 Browser 上。
      const rebinding = input.proxyProfileId !== existingRow.proxy_profile_id
      if (rebinding && actor.role !== 'admin') {
        // 自己的私有档案或分配给自己的团队档案才能绑；
        // 不存在与无权对非 admin 是同一个结果，不透露档案 id 是否存在
        if (!await canBindProxyProfile(db, input.proxyProfileId, actor.sub))
          throw new ProxyProfileNotGrantedError()
      }
      else if (!await proxyProfileExists(db, input.proxyProfileId)) {
        throw new Error('Proxy profile not found')
      }
      sets.push('proxy_profile_id = ?')
      binds.push(input.proxyProfileId)
    }
  }

  if (sets.length === 0)
    return beforePublic

  const now = new Date().toISOString()
  sets.push('config_version = config_version + 1', 'updated_at = ?')
  binds.push(now, browserId)

  await db.prepare(
    `UPDATE browsers SET ${sets.join(', ')} WHERE id = ?`,
  ).bind(...binds).run()

  const updatedRow = await db.prepare('SELECT * FROM browsers WHERE id = ?').bind(browserId).first<BrowserConfigRow>()
  const afterPublic = rowToBrowserConfigPublic(
    updatedRow!,
    await loadBoundProfile(db, updatedRow!.proxy_profile_id),
  )
  const afterAudit = redactBrowserConfigForAudit(afterPublic)
  const changedFields = computeChangedFields(beforeAudit, afterAudit)

  if (changedFields.length > 0) {
    await db.prepare(
      `INSERT INTO browser_config_audit (
        id, browser_id, browser_name, user_id, username, action, changed_fields_json,
        before_json, after_json, client, instance_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      browserId,
      existingRow.name ?? '',
      actor.sub,
      actor.username,
      'browser_config_update',
      JSON.stringify(changedFields),
      JSON.stringify(beforeAudit),
      JSON.stringify(afterAudit),
      input.client ?? null,
      options?.instanceId ?? null,
    ).run()
  }

  return afterPublic
}

export async function listBrowserConfigAudit(
  db: D1Database,
  browserId: string,
  actor: AuthActor,
  limit = 50,
): Promise<BrowserConfigAuditEntry[]> {
  const browser = await db.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return []

  const capped = Math.min(Math.max(limit, 1), 200)
  const query = actor.role === 'admin'
    ? `SELECT * FROM browser_config_audit WHERE browser_id = ? ORDER BY created_at DESC LIMIT ?`
    : `SELECT * FROM browser_config_audit WHERE browser_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?`

  const stmt = actor.role === 'admin'
    ? db.prepare(query).bind(browserId, capped)
    : db.prepare(query).bind(browserId, actor.sub, capped)

  const { results } = await stmt.all()
  return (results ?? []).map(rowToAuditEntry)
}

function rowToAuditEntry(row: Record<string, unknown>): BrowserConfigAuditEntry {
  return {
    id: row.id as string,
    browserId: row.browser_id as string,
    userId: row.user_id as string,
    username: row.username as string,
    action: row.action as string,
    changedFields: JSON.parse(row.changed_fields_json as string) as string[],
    before: row.before_json ? JSON.parse(row.before_json as string) as Record<string, unknown> : null,
    after: row.after_json ? JSON.parse(row.after_json as string) as Record<string, unknown> : null,
    client: (row.client as string | null) ?? null,
    instanceId: (row.instance_id as string | null) ?? null,
    createdAt: row.created_at as string,
  }
}

/** 内部：为启动管道解密代理密码。 */
export async function decryptBrowserProxyPassword(
  row: BrowserConfigRow,
  encryptionKey: string,
): Promise<string | null> {
  if (!row.proxy_password_enc)
    return null
  return decryptSecret(row.proxy_password_enc, encryptionKey)
}
