import {
  isProxyCoreProtocol,
  ProxyNodeError,
  resolveProxyCoreConfig,
  type ProxyCoreProfileConfig,
  type ProxyCoreProtocol,
  type ProxyEndpointProfileConfig,
  type ProxyProfileConfig,
  type ProxyProfileGrant,
  type ProxyProfileInput,
  type ProxyProfileKind,
  type ProxyProfileSummary,
  type ProxyProfileUpdateInput,
} from '@mb-browser/shared'
import { decryptSecret, encryptSecret } from './secret-crypto.js'

/**
 * ADR-021 §1：代理档案的校验、加密存取与脱敏视图。
 * 完整配置（含 UUID/密码）只以密文落库；列表接口只读 display_* 列。
 */

const KINDS = new Set<ProxyProfileKind>(['endpoint', 'core'])
const MAX_NAME = 100
const MAX_TEXT = 500

export class ProxyProfileValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyProfileValidationError'
  }
}

interface ProxyProfileRow {
  id: string
  name: string
  kind: string
  config_json_enc: string
  display_server: string | null
  protocol: string | null
  has_secret: number
  created_by_user_id: string | null
  owner_user_id: string | null
  /** 列表查询 JOIN users 带出；单行查询时不存在 */
  owner_username?: string | null
  created_at: string
  updated_at: string
}

/** 每个用户最多能建的私有档案数（防止把档案表当成无限的加密存储）。 */
export const MAX_PRIVATE_PROXY_PROFILES = 50

export interface NormalizedProxyProfile {
  name: string
  kind: ProxyProfileKind
  config: ProxyProfileConfig
}

function requireText(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== 'string')
    throw new ProxyProfileValidationError(`${field} must be a string`)
  const trimmed = value.trim()
  if (!trimmed)
    throw new ProxyProfileValidationError(`${field} is required`)
  if (trimmed.length > max)
    throw new ProxyProfileValidationError(`${field} is too long`)
  return trimmed
}

function optionalText(value: unknown, field: string, max = MAX_TEXT): string | null {
  if (value === undefined || value === null || value === '')
    return null
  if (typeof value !== 'string')
    throw new ProxyProfileValidationError(`${field} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length > max)
    throw new ProxyProfileValidationError(`${field} is too long`)
  return trimmed || null
}

function normalizeEndpointConfig(raw: unknown): ProxyEndpointProfileConfig {
  if (!raw || typeof raw !== 'object')
    throw new ProxyProfileValidationError('config must be an object')
  const obj = raw as Record<string, unknown>
  const server = requireText(obj.server, 'server')
  // 安全：endpoint 的 server 不允许内嵌 userinfo（凭证应走 username/password 字段）
  if (server.includes('@'))
    throw new ProxyProfileValidationError('server must not embed credentials (use username/password)')
  return {
    server,
    username: optionalText(obj.username, 'username'),
    password: optionalText(obj.password, 'password'),
    bypass: optionalText(obj.bypass, 'bypass'),
  }
}

/**
 * core 档案：协议、链接与节点的完整校验在 shared/proxy-nodes.ts（与 Desktop 生成内核配置同源），
 * 保存时就把坏链接挡住，而不是等到启动。link 原样保存，node 保存白名单化后的字段。
 */
function normalizeCoreConfig(raw: unknown): ProxyCoreProfileConfig {
  if (!raw || typeof raw !== 'object')
    throw new ProxyProfileValidationError('config must be an object')
  const obj = raw as Record<string, unknown>
  const protocol = requireText(obj.protocol, 'protocol', 20)
  if (!isProxyCoreProtocol(protocol))
    throw new ProxyProfileValidationError(`unsupported protocol: ${protocol}`)
  try {
    const parsed = resolveProxyCoreConfig({ protocol, link: obj.link as string | undefined, node: obj.node as never })
    return typeof obj.link === 'string' && obj.link.trim()
      ? { protocol, link: obj.link.trim() }
      : { protocol, node: parsed.node }
  }
  catch (err) {
    if (err instanceof ProxyNodeError)
      throw new ProxyProfileValidationError(err.message)
    throw err
  }
}

export function validateProxyProfileInput(input: ProxyProfileInput): NormalizedProxyProfile {
  const name = requireText(input?.name, 'name', MAX_NAME)
  const kind = input?.kind
  if (!KINDS.has(kind))
    throw new ProxyProfileValidationError(`unsupported kind: ${String(kind)}`)
  const config = kind === 'endpoint'
    ? normalizeEndpointConfig(input.config)
    : normalizeCoreConfig(input.config)
  return { name, kind, config }
}

/** 更新：name/config 均可选；config 若提供则整体替换（不做字段级合并）。 */
export function validateProxyProfileUpdate(
  input: ProxyProfileUpdateInput,
  existing: NormalizedProxyProfile,
): NormalizedProxyProfile {
  const name = input?.name === undefined
    ? existing.name
    : requireText(input.name, 'name', MAX_NAME)
  const kind = existing.kind
  const config = input?.config === undefined
    ? existing.config
    : kind === 'endpoint'
      ? normalizeEndpointConfig(input.config)
      : normalizeCoreConfig(input.config)
  return { name, kind, config }
}

/** 展示用：剥离 server 中的 userinfo（理论上已被校验拦截）。 */
export function maskProfileServer(server: string | null): string | null {
  if (!server)
    return server
  const at = server.lastIndexOf('@')
  return at >= 0 ? `***@${server.slice(at + 1)}` : server
}

function displayFields(profile: NormalizedProxyProfile): {
  displayServer: string | null
  protocol: string | null
  hasSecret: boolean
} {
  if (profile.kind === 'endpoint') {
    const cfg = profile.config as ProxyEndpointProfileConfig
    return {
      displayServer: maskProfileServer(cfg.server),
      protocol: null,
      hasSecret: Boolean(cfg.password),
    }
  }
  return {
    displayServer: null,
    protocol: (profile.config as ProxyCoreProfileConfig).protocol,
    hasSecret: true,
  }
}

function toSummary(row: ProxyProfileRow): ProxyProfileSummary {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as ProxyProfileKind,
    server: row.display_server,
    protocol: (row.protocol as ProxyCoreProtocol | null) ?? null,
    hasSecret: row.has_secret === 1,
    createdByUserId: row.created_by_user_id,
    ownerUserId: row.owner_user_id ?? null,
    ownerUsername: row.owner_user_id ? (row.owner_username ?? null) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const LIST_SELECT = `SELECT p.*, o.username AS owner_username
  FROM proxy_profiles p
  LEFT JOIN users o ON o.id = p.owner_user_id`

/** Admin 列表：团队档案与所有用户的私有档案。 */
export async function listProxyProfiles(db: D1Database): Promise<ProxyProfileSummary[]> {
  const { results } = await db.prepare(
    `${LIST_SELECT} ORDER BY p.created_at ASC`,
  ).all<ProxyProfileRow>()
  return (results ?? []).map(toSummary)
}

/** 非 admin 的列表：分配给该用户的团队档案 + 自己的私有档案。 */
export async function listProxyProfilesForUser(db: D1Database, userId: string): Promise<ProxyProfileSummary[]> {
  const { results } = await db.prepare(
    `${LIST_SELECT}
     WHERE p.owner_user_id = ?
        OR (p.owner_user_id IS NULL AND EXISTS (
          SELECT 1 FROM proxy_profile_grants g WHERE g.profile_id = p.id AND g.user_id = ?))
     ORDER BY p.created_at ASC`,
  ).bind(userId, userId).all<ProxyProfileRow>()
  return (results ?? []).map(toSummary)
}

/** 非 admin 能否把档案绑到自己可管理的 Browser：自己的私有档案，或分配给自己的团队档案。 */
export async function canBindProxyProfile(db: D1Database, profileId: string, userId: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS ok FROM proxy_profiles p
     WHERE p.id = ?
       AND (p.owner_user_id = ?
         OR (p.owner_user_id IS NULL AND EXISTS (
           SELECT 1 FROM proxy_profile_grants g WHERE g.profile_id = p.id AND g.user_id = ?)))`,
  ).bind(profileId, userId, userId).first()
  return Boolean(row)
}

/** 档案的归属：null = 不存在；ownerUserId 为 null = 团队档案。 */
export async function getProxyProfileOwner(db: D1Database, id: string): Promise<{ ownerUserId: string | null } | null> {
  const row = await db.prepare('SELECT owner_user_id FROM proxy_profiles WHERE id = ?')
    .bind(id)
    .first<{ owner_user_id: string | null }>()
  return row ? { ownerUserId: row.owner_user_id ?? null } : null
}

export async function countPrivateProxyProfiles(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM proxy_profiles WHERE owner_user_id = ?')
    .bind(userId)
    .first<{ n: number }>()
  return Number(row?.n ?? 0)
}

const GRANT_SELECT = `SELECT g.profile_id, g.user_id, g.created_at, g.created_by,
         u.username, u.nickname, a.username AS created_by_username
  FROM proxy_profile_grants g
  JOIN users u ON u.id = g.user_id
  LEFT JOIN users a ON a.id = g.created_by`

function toGrant(row: Record<string, unknown>): ProxyProfileGrant {
  return {
    profileId: row.profile_id as string,
    userId: row.user_id as string,
    username: row.username as string,
    nickname: (row.nickname as string | null) ?? null,
    createdAt: row.created_at as string,
    createdByUserId: (row.created_by as string | null) ?? null,
    createdByUsername: (row.created_by_username as string | null) ?? null,
  }
}

export async function listProxyProfileGrants(db: D1Database, profileId: string): Promise<ProxyProfileGrant[]> {
  const { results } = await db.prepare(
    `${GRANT_SELECT} WHERE g.profile_id = ? ORDER BY g.created_at ASC, u.username ASC`,
  ).bind(profileId).all<Record<string, unknown>>()
  return (results ?? []).map(toGrant)
}

/** 幂等：已分配时保留原记录（原分配人与时间），created 为 false。 */
export async function grantProxyProfile(
  db: D1Database,
  profileId: string,
  userId: string,
  actorUserId: string,
): Promise<{ grant: ProxyProfileGrant, created: boolean }> {
  const inserted = await db.prepare(
    `INSERT INTO proxy_profile_grants (profile_id, user_id, created_at, created_by)
     VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
  ).bind(profileId, userId, new Date().toISOString(), actorUserId).run()
  const row = await db.prepare(
    `${GRANT_SELECT} WHERE g.profile_id = ? AND g.user_id = ?`,
  ).bind(profileId, userId).first<Record<string, unknown>>()
  if (!row)
    throw new Error('proxy profile grant insert failed')
  return { grant: toGrant(row), created: Number(inserted.meta.changes ?? 0) > 0 }
}

export async function revokeProxyProfileGrant(db: D1Database, profileId: string, userId: string): Promise<boolean> {
  const { meta } = await db.prepare(
    'DELETE FROM proxy_profile_grants WHERE profile_id = ? AND user_id = ?',
  ).bind(profileId, userId).run()
  return (meta.changes ?? 0) > 0
}

export async function getProxyProfile(
  db: D1Database,
  id: string,
): Promise<ProxyProfileSummary | null> {
  const row = await db.prepare(`${LIST_SELECT} WHERE p.id = ?`).bind(id).first<ProxyProfileRow>()
  return row ? toSummary(row) : null
}

export async function proxyProfileExists(db: D1Database, id: string): Promise<boolean> {
  const row = await db.prepare('SELECT id FROM proxy_profiles WHERE id = ?').bind(id).first()
  return Boolean(row)
}

/** 启动链专用（batch 2）：解密完整配置。永不写入日志。 */
export async function readProxyProfileConfig(
  db: D1Database,
  id: string,
  encryptionKey: string,
): Promise<NormalizedProxyProfile | null> {
  const row = await db.prepare('SELECT * FROM proxy_profiles WHERE id = ?').bind(id).first<ProxyProfileRow>()
  if (!row)
    return null
  const plaintext = row.config_json_enc.startsWith('enc:v1:')
    ? await decryptSecret(row.config_json_enc, encryptionKey)
    : row.config_json_enc
  const config = JSON.parse(plaintext) as ProxyProfileConfig
  return { name: row.name, kind: row.kind as ProxyProfileKind, config }
}

/**
 * 启动链用：读取某 Browser 绑定的代理档案完整配置（含密钥）。
 * 仅在被 use 权限守卫的 `/api/browsers/:id/proxy-profile` 中使用。
 * 这里不看分配——档案一旦绑在 Browser 上，对该 Browser 有 use 权限的人都要能拿到凭据才能启动；
 * 分配只管「谁能看到档案、谁能把它绑到 Browser 上」。调用方负责写取凭据审计。
 */
export async function readProxyProfileForBrowser(
  db: D1Database,
  browserId: string,
  encryptionKey: string,
): Promise<{ id: string, name: string, kind: ProxyProfileKind, config: ProxyProfileConfig } | null> {
  const row = await db.prepare('SELECT proxy_profile_id FROM browsers WHERE id = ?')
    .bind(browserId)
    .first<{ proxy_profile_id: string | null }>()
  if (!row?.proxy_profile_id)
    return null
  const profile = await readProxyProfileConfig(db, row.proxy_profile_id, encryptionKey)
  if (!profile)
    return null
  return { id: row.proxy_profile_id, name: profile.name, kind: profile.kind, config: profile.config }
}

/** `ownerUserId` 非空即建成该用户的私有档案（不参与分配）；Admin 建团队档案时为 null。 */
export async function createProxyProfile(
  db: D1Database,
  input: ProxyProfileInput,
  actor: { sub: string },
  encryptionKey: string,
  ownerUserId: string | null = null,
): Promise<ProxyProfileSummary> {
  const profile = validateProxyProfileInput(input)
  const display = displayFields(profile)
  const id = crypto.randomUUID()
  const encrypted = await encryptSecret(JSON.stringify(profile.config), encryptionKey)
  await db.prepare(
    `INSERT INTO proxy_profiles
      (id, name, kind, config_json_enc, display_server, protocol, has_secret, created_by_user_id, owner_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    profile.name,
    profile.kind,
    encrypted,
    display.displayServer,
    display.protocol,
    display.hasSecret ? 1 : 0,
    actor.sub,
    ownerUserId,
  ).run()
  const summary = await getProxyProfile(db, id)
  if (!summary)
    throw new Error('proxy profile insert failed')
  return summary
}

export async function updateProxyProfile(
  db: D1Database,
  id: string,
  input: ProxyProfileUpdateInput,
  encryptionKey: string,
): Promise<ProxyProfileSummary | null> {
  const row = await db.prepare('SELECT * FROM proxy_profiles WHERE id = ?').bind(id).first<ProxyProfileRow>()
  if (!row)
    return null
  const existingConfig = row.config_json_enc.startsWith('enc:v1:')
    ? JSON.parse(await decryptSecret(row.config_json_enc, encryptionKey)) as ProxyProfileConfig
    : JSON.parse(row.config_json_enc) as ProxyProfileConfig
  const existing: NormalizedProxyProfile = {
    name: row.name,
    kind: row.kind as ProxyProfileKind,
    config: existingConfig,
  }
  const next = validateProxyProfileUpdate(input, existing)
  const display = displayFields(next)
  const encrypted = await encryptSecret(JSON.stringify(next.config), encryptionKey)
  await db.prepare(
    `UPDATE proxy_profiles SET
      name = ?, config_json_enc = ?, display_server = ?, protocol = ?, has_secret = ?,
      updated_at = ?
     WHERE id = ?`,
  ).bind(
    next.name,
    encrypted,
    display.displayServer,
    display.protocol,
    display.hasSecret ? 1 : 0,
    new Date().toISOString(),
    id,
  ).run()
  return getProxyProfile(db, id)
}

export async function deleteProxyProfile(db: D1Database, id: string): Promise<boolean> {
  const { meta } = await db.prepare('DELETE FROM proxy_profiles WHERE id = ?').bind(id).run()
  return (meta.changes ?? 0) > 0
}