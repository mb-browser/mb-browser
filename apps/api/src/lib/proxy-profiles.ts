import type {
  ProxyCoreProfileConfig,
  ProxyCoreProtocol,
  ProxyEndpointProfileConfig,
  ProxyProfileConfig,
  ProxyProfileGrant,
  ProxyProfileInput,
  ProxyProfileKind,
  ProxyProfileSummary,
  ProxyProfileUpdateInput,
  ProxyVlessNode,
} from '@mb-browser/shared'
import { decryptSecret, encryptSecret } from './secret-crypto.js'

/**
 * ADR-021 §1：代理档案的校验、加密存取与脱敏视图。
 * 完整配置（含 UUID/密码）只以密文落库；列表接口只读 display_* 列。
 */

const KINDS = new Set<ProxyProfileKind>(['endpoint', 'core'])
const CORE_PROTOCOLS = new Set<ProxyCoreProtocol>(['vless', 'vmess', 'trojan', 'ss', 'hysteria2'])
const MAX_NAME = 100
const MAX_TEXT = 500
const MAX_LINK = 4000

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
  created_at: string
  updated_at: string
}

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

function optionalBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null)
    return undefined
  if (typeof value !== 'boolean')
    throw new ProxyProfileValidationError(`${field} must be a boolean`)
  return value
}

/** ADR-021：YAML 节点白名单化；未知字段一律丢弃，防止把 mihomo 配置注入面带进来。 */
function normalizeVlessNode(raw: unknown): ProxyVlessNode {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new ProxyProfileValidationError('node must be an object')
  const obj = raw as Record<string, unknown>
  const server = requireText(obj.server, 'node.server', 255)
  if (/\s/.test(server))
    throw new ProxyProfileValidationError('node.server must not contain whitespace')
  const uuid = requireText(obj.uuid, 'node.uuid', 200)
  if (/\s/.test(uuid))
    throw new ProxyProfileValidationError('node.uuid must not contain whitespace')
  const port = Number(obj.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new ProxyProfileValidationError('node.port must be an integer between 1 and 65535')

  const networkRaw = obj.network === undefined || obj.network === null
    ? 'tcp'
    : requireText(obj.network, 'node.network', 10)
  if (networkRaw !== 'tcp' && networkRaw !== 'ws' && networkRaw !== 'grpc')
    throw new ProxyProfileValidationError(`unsupported node.network: ${networkRaw}`)

  const tls = optionalBool(obj.tls, 'node.tls')
  const realityPublicKey = optionalText(obj.realityPublicKey, 'node.realityPublicKey', 200)
  if (realityPublicKey && tls !== true)
    throw new ProxyProfileValidationError('node reality requires tls=true')

  const wsPath = optionalText(obj.wsPath, 'node.wsPath', 500)
  if (wsPath && !wsPath.startsWith('/'))
    throw new ProxyProfileValidationError('node.wsPath must start with /')

  return {
    server,
    port,
    uuid,
    name: optionalText(obj.name, 'node.name', 100),
    tls,
    servername: optionalText(obj.servername, 'node.servername', 255),
    network: networkRaw,
    flow: optionalText(obj.flow, 'node.flow', 60),
    wsPath,
    wsHost: optionalText(obj.wsHost, 'node.wsHost', 255),
    grpcServiceName: optionalText(obj.grpcServiceName, 'node.grpcServiceName', 200),
    realityPublicKey,
    realityShortId: optionalText(obj.realityShortId, 'node.realityShortId', 100),
    clientFingerprint: optionalText(obj.clientFingerprint, 'node.clientFingerprint', 32),
    skipCertVerify: optionalBool(obj.skipCertVerify, 'node.skipCertVerify'),
  }
}

function normalizeCoreConfig(raw: unknown): ProxyCoreProfileConfig {
  if (!raw || typeof raw !== 'object')
    throw new ProxyProfileValidationError('config must be an object')
  const obj = raw as Record<string, unknown>
  const protocol = requireText(obj.protocol, 'protocol', 20) as ProxyCoreProtocol
  if (!CORE_PROTOCOLS.has(protocol))
    throw new ProxyProfileValidationError(`unsupported protocol: ${protocol}`)

  const hasLink = typeof obj.link === 'string' && Boolean(obj.link.trim())
  const hasNode = obj.node !== undefined && obj.node !== null
  if (hasLink && hasNode)
    throw new ProxyProfileValidationError('provide either link or node, not both')
  if (!hasLink && !hasNode)
    throw new ProxyProfileValidationError('link or node is required')

  if (hasNode) {
    if (protocol !== 'vless')
      throw new ProxyProfileValidationError('node input is only supported for vless in v1')
    return { protocol, node: normalizeVlessNode(obj.node) }
  }

  const link = requireText(obj.link, 'link', MAX_LINK)
  if (!link.startsWith(`${protocol}://`))
    throw new ProxyProfileValidationError(`link must start with ${protocol}://`)
  return { protocol, link }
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function listProxyProfiles(db: D1Database): Promise<ProxyProfileSummary[]> {
  const { results } = await db.prepare(
    'SELECT * FROM proxy_profiles ORDER BY created_at ASC',
  ).all<ProxyProfileRow>()
  return (results ?? []).map(toSummary)
}

/** 非 admin 的列表——只有分配给该用户的档案。 */
export async function listProxyProfilesForUser(db: D1Database, userId: string): Promise<ProxyProfileSummary[]> {
  const { results } = await db.prepare(
    `SELECT p.* FROM proxy_profiles p
     JOIN proxy_profile_grants g ON g.profile_id = p.id
     WHERE g.user_id = ?
     ORDER BY p.created_at ASC`,
  ).bind(userId).all<ProxyProfileRow>()
  return (results ?? []).map(toSummary)
}

export async function isProxyProfileGranted(db: D1Database, profileId: string, userId: string): Promise<boolean> {
  const row = await db.prepare(
    'SELECT 1 AS granted FROM proxy_profile_grants WHERE profile_id = ? AND user_id = ?',
  ).bind(profileId, userId).first()
  return Boolean(row)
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
  const row = await db.prepare('SELECT * FROM proxy_profiles WHERE id = ?').bind(id).first<ProxyProfileRow>()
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

export async function createProxyProfile(
  db: D1Database,
  input: ProxyProfileInput,
  actor: { sub: string },
  encryptionKey: string,
): Promise<ProxyProfileSummary> {
  const profile = validateProxyProfileInput(input)
  const display = displayFields(profile)
  const id = crypto.randomUUID()
  const encrypted = await encryptSecret(JSON.stringify(profile.config), encryptionKey)
  await db.prepare(
    `INSERT INTO proxy_profiles
      (id, name, kind, config_json_enc, display_server, protocol, has_secret, created_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    profile.name,
    profile.kind,
    encrypted,
    display.displayServer,
    display.protocol,
    display.hasSecret ? 1 : 0,
    actor.sub,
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