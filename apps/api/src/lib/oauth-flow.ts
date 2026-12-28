import {
  computePkceChallenge,
  generateOAuthRandom,
  OAUTH_LOGIN_CODE_TTL_SECONDS,
  OAUTH_STATE_TTL_SECONDS,
  type OAuthClient,
  type OAuthProvider,
  type TrialSettings,
  type UserIdentityPublic,
} from '@mb-browser/shared'
import { adminOrigins, isLocalDev } from './env.js'
import type { OAuthProviderUser } from './oauth-providers.js'
import { hashToken, UNUSABLE_PASSWORD_HASH } from './password.js'
import { constantTimeEqual } from './rate-limit.js'
import { rolePermissions } from './users.js'

/**
 * ADR-023 §4：OAuth 短期状态（oauth_flows）与账号 / 身份的读写。
 * - state 行：start 写入，callback 原子消费一次；
 * - code 行：callback 写入（id 存 SHA-256，不存明文），exchange / link/complete 原子消费一次。
 */

export type OAuthIntent = 'login' | 'link'

export interface OAuthFlowRow {
  id: string
  kind: 'state' | 'code'
  provider: string
  client: OAuthClient
  intent: OAuthIntent
  redirect_uri: string
  client_state: string
  code_challenge: string
  provider_verifier: string | null
  callback_uri: string | null
  user_id: string | null
  identity_json: string | null
  expires_at: number
  consumed_at: number | null
  created_at: number
}

const MAX_REDIRECT_URI_LENGTH = 2048
/** 客户端 state 原样回传；限制为可见 ASCII，避免拼进 URL 时出意外。 */
const CLIENT_STATE_RE = /^[\x21-\x7E]{8,512}$/

export function isValidClientState(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_STATE_RE.test(value)
}

/**
 * redirect_uri 白名单：
 * - desktop：只允许回环 `http://127.0.0.1:<port>/…`（RFC 8252 §7.3），必须显式端口；
 * - admin：只允许 ADMIN_ORIGIN 配置的来源；本地开发（ENVIRONMENT=local）额外允许 localhost / 127.0.0.1。
 * 两者都拒绝 userinfo 与 fragment（登录码会以查询参数附加）。
 */
export function validateRedirectUri(client: OAuthClient, value: unknown, env: Env): string | null {
  if (typeof value !== 'string' || !value || value.length > MAX_REDIRECT_URI_LENGTH)
    return null
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return null
  }
  if (url.username || url.password || url.hash || value.includes('#'))
    return null
  if (client === 'desktop') {
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port)
      return null
    return url.toString()
  }
  if (adminOrigins(env).includes(url.origin))
    return url.toString()
  if (isLocalDev(env) && url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))
    return url.toString()
  return null
}

/** 把参数附加到客户端 redirect_uri（保留其原有查询参数）。 */
export function buildClientRedirect(redirectUri: string, params: Record<string, string>): string {
  const url = new URL(redirectUri)
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value)
  return url.toString()
}

export async function createStateRecord(
  db: D1Database,
  input: {
    provider: OAuthProvider
    client: OAuthClient
    intent: OAuthIntent
    redirectUri: string
    clientState: string
    codeChallenge: string
    callbackUri: string
    userId?: string | null
  },
  nowMs: number = Date.now(),
): Promise<{ state: string, providerChallenge: string }> {
  const state = generateOAuthRandom()
  const providerVerifier = generateOAuthRandom()
  await db.prepare(
    `INSERT INTO oauth_flows
       (id, kind, provider, client, intent, redirect_uri, client_state, code_challenge,
        provider_verifier, callback_uri, user_id, expires_at, created_at)
     VALUES (?, 'state', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    state,
    input.provider,
    input.client,
    input.intent,
    input.redirectUri,
    input.clientState,
    input.codeChallenge,
    providerVerifier,
    input.callbackUri,
    input.userId ?? null,
    nowMs + OAUTH_STATE_TTL_SECONDS * 1000,
    nowMs,
  ).run()
  return { state, providerChallenge: await computePkceChallenge(providerVerifier) }
}

/** 单条条件 UPDATE … RETURNING：并发两次 callback 只有一次拿到记录。 */
export async function consumeStateRecord(
  db: D1Database,
  state: string,
  provider: string,
  nowMs: number = Date.now(),
): Promise<OAuthFlowRow | null> {
  return await db.prepare(
    `UPDATE oauth_flows SET consumed_at = ?
     WHERE id = ? AND kind = 'state' AND provider = ? AND consumed_at IS NULL AND expires_at > ?
     RETURNING *`,
  ).bind(nowMs, state, provider, nowMs).first<OAuthFlowRow>()
}

export async function createLoginCode(
  db: D1Database,
  input: {
    provider: string
    client: OAuthClient
    intent: OAuthIntent
    redirectUri: string
    clientState: string
    codeChallenge: string
    userId: string
    identity?: OAuthProviderUser
  },
  nowMs: number = Date.now(),
): Promise<string> {
  const code = generateOAuthRandom()
  await db.prepare(
    `INSERT INTO oauth_flows
       (id, kind, provider, client, intent, redirect_uri, client_state, code_challenge,
        user_id, identity_json, expires_at, created_at)
     VALUES (?, 'code', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    await hashToken(code),
    input.provider,
    input.client,
    input.intent,
    input.redirectUri,
    input.clientState,
    input.codeChallenge,
    input.userId,
    input.identity ? JSON.stringify(input.identity) : null,
    nowMs + OAUTH_LOGIN_CODE_TTL_SECONDS * 1000,
    nowMs,
  ).run()
  return code
}

/**
 * 校验并消费一次性登录码：先核对 PKCE（错误的 verifier 不会烧掉别人手里的码），再原子消费。
 * 码不存在 / 已过期 / 已用 / intent 不符 / verifier 不匹配一律返回 null。
 */
/** 校验登录码与 PKCE 但不消费；用于在消费之前先做不依赖结果的拒绝（如客户端版本过旧）。 */
export async function peekLoginCode(
  db: D1Database,
  code: string,
  codeVerifier: string,
  intent: OAuthIntent,
  nowMs: number = Date.now(),
): Promise<OAuthFlowRow | null> {
  const id = await hashToken(code)
  const row = await db.prepare(
    `SELECT * FROM oauth_flows
     WHERE id = ? AND kind = 'code' AND intent = ? AND consumed_at IS NULL AND expires_at > ?`,
  ).bind(id, intent, nowMs).first<OAuthFlowRow>()
  if (!row)
    return null
  if (!constantTimeEqual(await computePkceChallenge(codeVerifier), row.code_challenge))
    return null
  return row
}

export async function redeemLoginCode(
  db: D1Database,
  code: string,
  codeVerifier: string,
  intent: OAuthIntent,
  nowMs: number = Date.now(),
): Promise<OAuthFlowRow | null> {
  const row = await peekLoginCode(db, code, codeVerifier, intent, nowMs)
  if (!row)
    return null
  const id = row.id
  return await db.prepare(
    `UPDATE oauth_flows SET consumed_at = ?
     WHERE id = ? AND consumed_at IS NULL AND expires_at > ?
     RETURNING *`,
  ).bind(nowMs, id, nowMs).first<OAuthFlowRow>()
}

// ---------------------------------------------------------------------------
// 身份与账号
// ---------------------------------------------------------------------------

interface IdentityRow {
  provider: string
  provider_user_id: string
  user_id: string
  login: string | null
  avatar_url: string | null
  created_at: string
  last_login_at: string | null
}

function identityToPublic(row: IdentityRow): UserIdentityPublic {
  return {
    provider: row.provider as OAuthProvider,
    providerUserId: row.provider_user_id,
    login: row.login,
    avatarUrl: row.avatar_url,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  }
}

export async function findIdentity(db: D1Database, provider: string, providerUserId: string): Promise<IdentityRow | null> {
  return await db.prepare('SELECT * FROM user_identities WHERE provider = ? AND provider_user_id = ?')
    .bind(provider, providerUserId)
    .first<IdentityRow>()
}

export async function findUserIdentity(db: D1Database, userId: string, provider: string): Promise<IdentityRow | null> {
  return await db.prepare('SELECT * FROM user_identities WHERE user_id = ? AND provider = ?')
    .bind(userId, provider)
    .first<IdentityRow>()
}

export async function listUserIdentities(db: D1Database, userId: string): Promise<UserIdentityPublic[]> {
  const { results } = await db.prepare('SELECT * FROM user_identities WHERE user_id = ? ORDER BY provider')
    .bind(userId)
    .all<IdentityRow>()
  return (results ?? []).map(identityToPublic)
}

export async function touchIdentity(db: D1Database, provider: string, user: OAuthProviderUser): Promise<void> {
  await db.prepare(
    `UPDATE user_identities SET login = ?, avatar_url = ?, last_login_at = ?
     WHERE provider = ? AND provider_user_id = ?`,
  ).bind(user.login, user.avatarUrl, new Date().toISOString(), provider, user.id).run()
}

/** 已绑定到别的账号 / 当前账号已有该提供方的另一个身份 → 对应错误码；可绑定返回 null。 */
export async function identityLinkConflict(
  db: D1Database,
  userId: string,
  provider: string,
  providerUserId: string,
): Promise<'oauth_identity_in_use' | 'oauth_identity_exists' | null> {
  const owner = await findIdentity(db, provider, providerUserId)
  if (owner && owner.user_id !== userId)
    return 'oauth_identity_in_use'
  const mine = await findUserIdentity(db, userId, provider)
  if (mine && mine.provider_user_id !== providerUserId)
    return 'oauth_identity_exists'
  return null
}

export async function linkIdentity(
  db: D1Database,
  userId: string,
  provider: string,
  user: OAuthProviderUser,
): Promise<UserIdentityPublic> {
  const now = new Date().toISOString()
  // 已是同一绑定时幂等（只刷新展示字段）
  await db.prepare(
    `INSERT INTO user_identities (provider, provider_user_id, user_id, login, avatar_url, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(provider, provider_user_id) DO UPDATE SET login = excluded.login, avatar_url = excluded.avatar_url
     WHERE user_identities.user_id = excluded.user_id`,
  ).bind(provider, user.id, userId, user.login, user.avatarUrl, now).run()
  const row = await findIdentity(db, provider, user.id)
  if (!row || row.user_id !== userId)
    throw new Error('UNIQUE constraint failed: user_identities')
  return identityToPublic(row)
}

export async function unlinkIdentity(db: D1Database, userId: string, provider: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM user_identities WHERE user_id = ? AND provider = ?')
    .bind(userId, provider)
    .run()
  return (result.meta.changes ?? 0) > 0
}

/** `gh-<login>`（小写），只保留 GitHub 用户名允许的字符。 */
export function baseUsernameFor(provider: OAuthProvider, login: string): string {
  const prefix = provider === 'github' ? 'gh' : provider
  const normalized = login.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 39) || 'user'
  return `${prefix}-${normalized}`
}

function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3))
  return Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 4)
}

export type ProvisionResult =
  | { ok: true, userId: string, created: boolean }
  | { ok: false, code: 'trial_closed' | 'oauth_account_too_new' }

const MAX_USERNAME_ATTEMPTS = 6

/**
 * ADR-023 §2 / §6：按提供方身份找到本地账号；没有就新建一个 pending 账号。
 * - 待审批数量上限与插入在同一条条件 INSERT 里判断，并发首登不会越过上限；
 * - 用户与身份在同一个 batch（D1 事务）里写入；并发首登撞上身份唯一约束时回读已存在的那条；
 * - 用户名冲突（大小写不敏感）追加短随机后缀。
 */
export async function findOrProvisionUser(
  db: D1Database,
  provider: OAuthProvider,
  user: OAuthProviderUser,
  settings: Pick<TrialSettings, 'maxPending' | 'minGithubAccountAgeDays'>,
  nowMs: number = Date.now(),
): Promise<ProvisionResult> {
  const existing = await findIdentity(db, provider, user.id)
  if (existing) {
    await touchIdentity(db, provider, user)
    return { ok: true, userId: existing.user_id, created: false }
  }

  if (settings.minGithubAccountAgeDays > 0) {
    // 缺注册时间时按「太新」处理（fail-closed）
    const createdMs = user.createdAt ? Date.parse(user.createdAt) : Number.NaN
    if (!Number.isFinite(createdMs) || nowMs - createdMs < settings.minGithubAccountAgeDays * 86_400_000)
      return { ok: false, code: 'oauth_account_too_new' }
  }

  const base = baseUsernameFor(provider, user.login)
  const now = new Date(nowMs).toISOString()
  for (let attempt = 0; attempt < MAX_USERNAME_ATTEMPTS; attempt++) {
    const username = attempt === 0 ? base : `${base}-${randomSuffix()}`
    const taken = await db.prepare('SELECT 1 AS hit FROM users WHERE lower(username) = ?').bind(username).first()
    if (taken)
      continue
    const userId = crypto.randomUUID()
    try {
      const [insertedUser] = await db.batch([
        db.prepare(
          `INSERT INTO users (id, username, password_hash, nickname, avatar, role, permissions, status, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, 'user', ?, 'pending', ?, ?
           WHERE (SELECT COUNT(*) FROM users WHERE status = 'pending') < ?`,
        ).bind(userId, username, UNUSABLE_PASSWORD_HASH, user.login, user.avatarUrl, JSON.stringify(rolePermissions('user')), now, now, settings.maxPending),
        // 用户没插进去（达到上限）时这条也不插，避免外键失败
        db.prepare(
          `INSERT INTO user_identities (provider, provider_user_id, user_id, login, avatar_url, created_at, last_login_at)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
        ).bind(provider, user.id, userId, user.login, user.avatarUrl, now, now, userId),
      ])
      if (!insertedUser?.meta.changes)
        return { ok: false, code: 'trial_closed' }
      return { ok: true, userId, created: true }
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes('user_identities')) {
        // 并发首登：另一请求已建好账号与身份
        const winner = await findIdentity(db, provider, user.id)
        if (winner)
          return { ok: true, userId: winner.user_id, created: false }
      }
      if (message.includes('UNIQUE') && message.includes('username'))
        continue
      throw err
    }
  }
  throw new Error('Could not allocate a unique username')
}

/** 每日清理：过期超过一小时的 state / 登录码（已消费的同样只看过期时间）。 */
export async function pruneOAuthFlows(db: D1Database, nowMs: number): Promise<number> {
  const result = await db.prepare('DELETE FROM oauth_flows WHERE expires_at < ?').bind(nowMs - 3_600_000).run()
  return result.meta.changes ?? 0
}
