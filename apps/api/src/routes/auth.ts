import { Hono } from 'hono'
import { checkPasswordPolicy, LOG_EVENTS, passwordPolicyMessage, type ApiErrorCode } from '@mb-browser/shared'
import {
  formatExpiresDate,
  issueAccessToken,
  issueRefreshToken,
  verifyRefreshToken,
} from '../lib/jwt.js'
import { getSessionMaxAgeSeconds, getTokenTtlSeconds, refreshTokenExpiresAt } from '../lib/app-settings.js'
import { DUMMY_PASSWORD_HASH, hashToken, verifyPassword } from '../lib/password.js'
import {
  ACCOUNT_ATTACK_MS,
  ACCOUNT_ATTACK_THRESHOLD,
  ACCOUNT_ATTACK_WINDOW_MS,
  accountLockoutKey,
  bumpLoginCounter,
  changePasswordLockoutKey,
  clientIpFromHeaders,
  consumeD1Bucket,
  FAIL_DELAY_MS,
  LOGIN_FAIL_LOCK_THRESHOLD,
  LOGIN_FAIL_LOCK_THRESHOLD_UNDER_ATTACK,
  LOGIN_FAIL_WINDOW_MS,
  LOGIN_LOCK_MS,
  LOGIN_MAX_ATTEMPTS,
  LOGIN_USERNAME_MAX_LENGTH,
  LOGIN_WINDOW_MS,
  LOGIN_USER_ALERT_ATTEMPTS,
  rateLimitIpKey,
  REFRESH_MAX_ATTEMPTS,
  REFRESH_WINDOW_MS,
  sleep,
  type RateLimitDecision,
} from '../lib/rate-limit.js'
import { alertEnv, notifyAlert } from '../lib/alerts.js'
import { ensureDefaultAdmin, ensureDefaultPlatformTags } from '../lib/seed.js'
import { getJwtSecret, proxySharedSecret } from '../lib/env.js'
import {
  createSession,
  extendSession,
  getActiveSession,
  revokeSession,
  type ClientType,
  type SessionRow,
} from '../lib/session.js'
import { changePassword, getUserById, isUserActive, likeEscape, PasswordChangeError, rolePermissions, type UserRow } from '../lib/users.js'
import { apiLogger } from '../lib/logger.js'
import { apiError, parseJsonObject } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string, sid?: string }
  }
}


/** 日志里不落明文用户名；短 hash 足够做关联与失败排查。 */
async function usernameLogHash(username: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(username.toLowerCase()),
  )
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
}

const CLIENT_TYPES: readonly ClientType[] = ['desktop', 'cli', 'admin', 'api']

function resolveClientType(value: unknown, audience: 'admin' | 'client'): ClientType {
  if (typeof value === 'string' && (CLIENT_TYPES as readonly string[]).includes(value))
    return value as ClientType
  return audience === 'admin' ? 'admin' : 'api'
}

/** pure-admin-thin 期望 login / refresh-token 返回 `{ success, data }` */
function ok<T>(data: T) {
  return { success: true, data }
}

function fail(message: string, code: ApiErrorCode) {
  return { success: false, message, code, data: null }
}

function rateLimitedResponse(c: { header: (name: string, value: string) => void, json: (body: unknown, status?: number) => Response }, decision: Extract<RateLimitDecision, { allowed: false }>) {
  c.header('Retry-After', String(decision.retryAfterSeconds))
  return c.json(fail('Too many attempts', 'rate_limited'), 429)
}

/**
 * 账号在窗口内跨 IP 失败达到阈值时告警一次。告警里只放用户名哈希与来源 IP 数量，
 * 不放明文用户名与 IP 列表。
 */
async function alertLoginAttack(env: Env, usernameKey: string, usernameHash: string, failCount: number, nowMs: number): Promise<void> {
  const sources = await env.DB
    .prepare(
      `SELECT COUNT(*) AS n FROM login_lockouts
       WHERE username LIKE ? ESCAPE '\\' AND username != ? AND window_started_at > ?`,
    )
    .bind(`${likeEscape(usernameKey)}|%`, accountLockoutKey(usernameKey), nowMs - ACCOUNT_ATTACK_WINDOW_MS)
    .first<{ n: number }>()
  const sourceIpCount = sources?.n ?? 0
  await notifyAlert(alertEnv(env), {
    kind: 'login_attack',
    title: 'Repeated failed sign-ins for one account',
    body: `${failCount} failed sign-ins from ${sourceIpCount} IP(s) within ${ACCOUNT_ATTACK_WINDOW_MS / 60_000} minutes. Sign-in is not blocked; the per-IP lock threshold for this account is tightened to ${LOGIN_FAIL_LOCK_THRESHOLD_UNDER_ATTACK}.`,
    at: new Date(nowMs).toISOString(),
    ctx: { usernameHash, sourceIpCount, failCount },
  })
}

function parsePermissions(raw: string, role: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed) && parsed.length > 0)
      return parsed.map(String)
  }
  catch {
    // 继续向下匹配
  }
  return rolePermissions(role as 'admin' | 'user')
}

async function issueSessionTokens(user: UserRow, env: Env, session: SessionRow, ttlSeconds: number) {
  const secret = getJwtSecret(env)
  const refreshId = crypto.randomUUID()
  const accessToken = await issueAccessToken(
    { sub: user.id, username: user.username, role: user.role, sid: session.id },
    secret,
    ttlSeconds,
  )
  const refreshToken = await issueRefreshToken(user.id, refreshId, session.id, secret, ttlSeconds)
  const tokenHash = await hashToken(refreshToken)

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO refresh_tokens (id, session_id, user_id, token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(refreshId, session.id, user.id, tokenHash, refreshTokenExpiresAt(ttlSeconds)),
    // 已轮换且过期的墓碑可以删（过期后 JWT 本身验签即失败，不再需要它判重放）
    env.DB.prepare(
      `DELETE FROM refresh_tokens
       WHERE session_id = ? AND rotated_at IS NOT NULL AND expires_at <= datetime('now')`,
    ).bind(session.id),
  ])

  return {
    avatar: user.avatar ?? '',
    username: user.username,
    nickname: user.nickname ?? user.username,
    roles: [user.role],
    permissions: parsePermissions(user.permissions, user.role),
    accessToken,
    refreshToken,
    expires: formatExpiresDate(ttlSeconds),
    expiresAt: Date.now() + ttlSeconds * 1000,
  }
}

export const authRouter = new Hono<AppEnv>()

/** pure-admin-thin 登录入口：POST /login */
authRouter.post('/login', async (c) => {
  // 缺 JWT_SECRET 时在种子 / 校验口令之前就拒绝
  getJwtSecret(c.env)

  // IP 桶在种子与读请求体之前——畸形请求体也要计数，否则可以不受限地重复。
  // 限流键里的 IPv6 归一到 /64。
  const nowMs = Date.now()
  const ip = rateLimitIpKey(clientIpFromHeaders({ get: name => c.req.header(name) }, proxySharedSecret(c.env)))
  const ipDecision = await consumeD1Bucket(
    c.env.DB,
    `login:ip:${ip}`,
    nowMs,
    LOGIN_WINDOW_MS,
    LOGIN_MAX_ATTEMPTS,
  )
  if (!ipDecision.allowed)
    return rateLimitedResponse(c, ipDecision)

  await ensureDefaultAdmin(c.env.DB, c.env)
  await ensureDefaultPlatformTags(c.env.DB)

  const body = await parseJsonObject<Record<string, unknown>>(c)
  if (!body)
    return c.json(fail('Invalid JSON body', 'invalid_body'), 400)
  // 字段类型不对时 `.trim()` 会抛 TypeError 变成 500
  const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string'
  if (!isOptionalString(body.username) || !isOptionalString(body.password) || !isOptionalString(body.machineId)
    || !(body.audience === undefined || body.audience === 'admin' || body.audience === 'client'))
    return c.json(fail('Invalid request body', 'invalid_body'), 400)
  const username = body.username?.trim()
  const password = body.password
  const audience = body.audience ?? 'client'
  const clientType = resolveClientType(body.clientType, audience)
  const machineId = body.machineId?.trim() || 'unknown'
  if (!username || !password)
    return c.json(fail('Username and password required', 'credentials_required'), 400)
  // 用户名是限流表的键，不设上限就能用超长键撑大表
  if (username.length > LOGIN_USERNAME_MAX_LENGTH)
    return c.json(fail('Invalid username or password', 'invalid_credentials'), 401)

  const usernameKey = username.toLowerCase()
  const usernameHash = await usernameLogHash(usernameKey)
  // 锁定键为 (用户名, 客户端 IP)——攻击者从自己的 IP 刷错误密码只会锁住自己，
  // 真实用户从别的 IP 仍能登录。复用 login_lockouts.username 列存组合键。
  const lockoutKey = `${usernameKey}|${ip}`
  const accountKey = accountLockoutKey(usernameKey)

  // 账号处于「受攻击」状态时只收紧该账号的单 IP 阈值，不拒绝登录。
  // 不存在的用户名同样计数，响应不泄露账号是否存在。
  const accountState = await c.env.DB
    .prepare('SELECT locked_until AS attackUntil FROM login_lockouts WHERE username = ?')
    .bind(accountKey)
    .first<{ attackUntil: number | null }>()
  const underAttack = accountState?.attackUntil != null && accountState.attackUntil > nowMs

  // 验密之前先原子地记一次尝试，用返回值决定是否放行。
  // 先读锁定状态、验密失败后再加一的做法，并发请求会全部读到旧值而一起通过。
  // 验密成功后删掉这一行，所以它最终只反映失败次数。
  const attempt = await bumpLoginCounter(c.env.DB, lockoutKey, nowMs, {
    threshold: underAttack ? LOGIN_FAIL_LOCK_THRESHOLD_UNDER_ATTACK : LOGIN_FAIL_LOCK_THRESHOLD,
    lockMs: LOGIN_LOCK_MS,
    windowMs: LOGIN_FAIL_WINDOW_MS,
  })
  // 恰好把计数推到阈值的那一次仍可验密（第 N 次尝试），之后的才拒绝
  if (attempt.lockedUntil != null && !attempt.reachedThresholdNow) {
    const retryAfterSeconds = Math.max(1, Math.ceil((attempt.lockedUntil - nowMs) / 1000))
    apiLogger.warn(LOG_EVENTS.authLoginLocked, 'login locked', { phase: 'auth', usernameHash, underAttack, lockedUntil: attempt.lockedUntil })
    c.header('Retry-After', String(retryAfterSeconds))
    return c.json(fail('Too many attempts', 'rate_limited'), 429)
  }

  // 按用户名的全局计数只用于告警，不拒绝（否则攻击者可让正确密码也拿到 429）
  const userDecision = await consumeD1Bucket(
    c.env.DB,
    `login:user:${usernameKey}`,
    nowMs,
    LOGIN_WINDOW_MS,
    LOGIN_USER_ALERT_ATTEMPTS,
  )
  if (!userDecision.allowed)
    apiLogger.warn(LOG_EVENTS.authLoginUserFlood, 'many login attempts for one username', { phase: 'auth', usernameHash })

  const row = await c.env.DB
    .prepare('SELECT * FROM users WHERE username = ?')
    .bind(username)
    .first<UserRow>()

  // 用户不存在时也跑一次等价成本的 PBKDF2，消除用户名枚举的时序差
  const passwordOk = await verifyPassword(password, row?.password_hash ?? DUMMY_PASSWORD_HASH)
  if (!row || !passwordOk) {
    apiLogger.warn(LOG_EVENTS.authLoginFail, 'login failed', { phase: 'auth', usernameHash })
    const account = await bumpLoginCounter(c.env.DB, accountKey, nowMs, {
      threshold: ACCOUNT_ATTACK_THRESHOLD,
      lockMs: ACCOUNT_ATTACK_MS,
      windowMs: ACCOUNT_ATTACK_WINDOW_MS,
    })
    if (account.reachedThresholdNow) {
      apiLogger.warn(LOG_EVENTS.authLoginAccountAttack, 'account under attack; per-IP threshold tightened', { phase: 'auth', usernameHash, failCount: account.failCount, attackUntil: account.lockedUntil })
      await alertLoginAttack(c.env, usernameKey, usernameHash, account.failCount, nowMs)
    }
    await sleep(FAIL_DELAY_MS)
    return c.json(fail('Invalid username or password', 'invalid_credentials'), 401)
  }

  // 密码正确：只清这个 (用户名, IP) 的计数。账号级计数留给时间窗，
  // 否则真实用户每次登录都会把正在进行的攻击「清零」。
  await c.env.DB.prepare('DELETE FROM login_lockouts WHERE username = ?').bind(lockoutKey).run()

  if (!isUserActive(row))
    return c.json(fail('Account is disabled', 'account_disabled'), 403)

  if (audience === 'admin' && row.role !== 'admin')
    return c.json(fail('Admin console is for administrators only. Use the desktop client to sign in.', 'admin_only'), 403)

  const ttlSeconds = await getTokenTtlSeconds(c.env.DB)
  const session = await createSession(c.env.DB, {
    userId: row.id,
    clientType,
    machineId,
    audience,
    ttlSeconds,
  })
  const data = await issueSessionTokens(row, c.env, session, ttlSeconds)
  apiLogger.info(LOG_EVENTS.authLoginSuccess, 'login succeeded', {
    phase: 'auth',
    userId: row.id,
    clientType,
    audience,
  })
  return c.json(ok(data))
})

/**
 * 轮换后多少秒内再次出示同一 token 视为「响应丢失后的重试或客户端并发」，
 * 为同一会话重新签发；超过后视为重放并撤销会话。
 */
const REFRESH_REUSE_GRACE_SECONDS = 10

/** pure-admin-thin 刷新入口：POST /refresh-token */
authRouter.post('/refresh-token', async (c) => {
  const nowMs = Date.now()
  const body = await parseJsonObject<{ refreshToken?: string, audience?: 'admin' | 'client' }>(c)
  if (!body)
    return c.json(fail('Invalid JSON body', 'invalid_body'), 400)
  const refreshToken = body.refreshToken
  const audience = body.audience ?? 'client'
  if (!refreshToken)
    return c.json(fail('refreshToken required', 'refresh_token_required'), 400)

  const secret = getJwtSecret(c.env)
  const claims = await verifyRefreshToken(refreshToken, secret)
  if (!claims)
    return c.json(fail('Refresh token expired', 'refresh_token_expired'), 401)

  // 限流在验签之后、按会话计数——伪造 token 不消耗任何人的额度，
  // 同一出口 IP 后的多个用户也不再共用一个桶
  const refreshDecision = await consumeD1Bucket(
    c.env.DB,
    `refresh:sid:${claims.sid}`,
    nowMs,
    REFRESH_WINDOW_MS,
    REFRESH_MAX_ATTEMPTS,
  )
  if (!refreshDecision.allowed)
    return rateLimitedResponse(c, refreshDecision)

  // 所有可能拒绝的校验都放在消费之前——消费之后再失败，
  // 客户端手里只剩一个已作废的 token，重试即被判重放。
  const session = await getActiveSession(c.env.DB, claims.sid)
  if (!session || session.userId !== claims.sub)
    return c.json(fail('Session expired. Please sign in again.', 'session_expired'), 401)

  if (audience !== session.audience)
    return c.json(fail('Session audience mismatch', 'session_audience_mismatch'), 403)

  const user = await getUserById(c.env.DB, claims.sub)
  if (!user)
    return c.json(fail('User not found', 'user_not_found'), 401)

  if (!isUserActive(user))
    return c.json(fail('Account is disabled', 'account_disabled'), 403)

  if (audience === 'admin' && user.role !== 'admin')
    return c.json(fail('Admin console is for administrators only. Use the desktop client to sign in.', 'admin_only'), 403)

  // 唯一的消费点——带条件的单条 UPDATE ... RETURNING（rotated_at IS NULL），
  // 并发两次只有一次命中。行保留为墓碑，用于区分「宽限期内的重试」与「重放」。
  const tokenHash = await hashToken(refreshToken)
  const consumed = await c.env.DB
    .prepare(
      `UPDATE refresh_tokens SET rotated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND session_id = ? AND token_hash = ? AND rotated_at IS NULL
       RETURNING expires_at > datetime('now') AS live`,
    )
    .bind(claims.jti, claims.sub, claims.sid, tokenHash)
    .first<{ live: number }>()

  if (!consumed) {
    const tomb = await c.env.DB
      .prepare(
        `SELECT rotated_at > datetime('now', ?) AS recent, expires_at > datetime('now') AS live
         FROM refresh_tokens
         WHERE id = ? AND user_id = ? AND session_id = ? AND token_hash = ? AND rotated_at IS NOT NULL`,
      )
      .bind(`-${REFRESH_REUSE_GRACE_SECONDS} seconds`, claims.jti, claims.sub, claims.sid, tokenHash)
      .first<{ recent: number, live: number }>()
    if (!tomb?.recent) {
      // 签名有效但库里已没有可用的这条 refresh token，且不在宽限期内：重放。
      // 撤销整个会话，持有新 token 的一方也随之失效，强制重新登录。
      await revokeSession(c.env.DB, claims.sid)
      apiLogger.warn(LOG_EVENTS.authRefreshReplay, 'refresh token reuse detected; session revoked', {
        phase: 'auth',
        userId: claims.sub,
        sessionId: claims.sid,
      })
      return c.json(fail('Session expired. Please sign in again.', 'session_expired'), 401)
    }
    // 宽限期内：上一次的响应可能没送达，或同一客户端并发 refresh。
    // 为同一会话再签一对，不动 rotated_at——宽限期从第一次消费起算，不会被重试续长。
    if (!tomb.live)
      return c.json(fail('Session expired. Please sign in again.', 'session_expired'), 401)
  }
  else if (!consumed.live) {
    return c.json(fail('Session expired. Please sign in again.', 'session_expired'), 401)
  }

  // 滑动续期，不超过 created_at + 绝对上限；超过上限即会话过期
  const ttlSeconds = await getTokenTtlSeconds(c.env.DB)
  const maxAgeSeconds = await getSessionMaxAgeSeconds(c.env.DB)
  if (!(await extendSession(c.env.DB, session.id, ttlSeconds, maxAgeSeconds))) {
    await revokeSession(c.env.DB, session.id)
    return c.json(fail('Session expired. Please sign in again.', 'session_expired'), 401)
  }

  try {
    const data = await issueSessionTokens(user, c.env, session, ttlSeconds)
    return c.json(ok(data))
  }
  catch (err) {
    // 签发失败时客户端拿不到新 token，把本次消费撤回，旧 token 才能重试
    if (consumed) {
      await c.env.DB
        .prepare('UPDATE refresh_tokens SET rotated_at = NULL WHERE id = ? AND token_hash = ?')
        .bind(claims.jti, tokenHash)
        .run()
        .catch(() => {})
    }
    throw err
  }
})

authRouter.post('/change-password', async (c) => {
  const actor = c.get('authUser') as { sub: string, username: string, role: string } | undefined
  if (!actor)
    return apiError(c, 401, 'unauthorized', 'Unauthorized')

  const body = await parseJsonObject<Record<string, unknown>>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  const currentPassword = body.currentPassword
  const newPassword = body.newPassword
  if (typeof currentPassword !== 'string' || !currentPassword)
    return apiError(c, 400, 'current_password_required', 'Current password is required')
  // 新口令不合规在计数之前拒绝：它不是一次对当前口令的猜测
  const violation = checkPasswordPolicy(newPassword)
  if (violation)
    return apiError(c, 400, violation, passwordPolicyMessage(violation))

  // 持有 access token 的人可以用这个接口无限猜当前口令。按用户计数，
  // 与登录同样先原子加一、再验密，并发请求无法越过阈值。
  const nowMs = Date.now()
  const lockoutKey = changePasswordLockoutKey(actor.sub)
  const attempt = await bumpLoginCounter(c.env.DB, lockoutKey, nowMs, {
    threshold: LOGIN_FAIL_LOCK_THRESHOLD,
    lockMs: LOGIN_LOCK_MS,
    windowMs: LOGIN_FAIL_WINDOW_MS,
  })
  if (attempt.lockedUntil != null && !attempt.reachedThresholdNow) {
    apiLogger.warn(LOG_EVENTS.authChangePasswordLocked, 'change-password locked', { phase: 'auth', userId: actor.sub, lockedUntil: attempt.lockedUntil })
    c.header('Retry-After', String(Math.max(1, Math.ceil((attempt.lockedUntil - nowMs) / 1000))))
    return apiError(c, 429, 'rate_limited', 'Too many attempts')
  }

  try {
    await changePassword(c.env.DB, actor.sub, currentPassword, newPassword as string)
    // updateUser 在改密成功时已清掉这个用户的改密计数
    return c.json({ ok: true })
  }
  catch (err) {
    if (err instanceof PasswordChangeError) {
      const status = err.code === 'user_not_found'
        ? 404
        : err.code === 'account_disabled'
          ? 403
          : err.code === 'password_incorrect'
            ? 401
            : 400
      return apiError(c, status, err.code, err.message)
    }
    const message = err instanceof Error ? err.message : 'Failed to change password'
    return apiError(c, 400, 'password_change_failed', message)
  }
})

authRouter.get('/me', async (c) => {
  const user = c.get('authUser') as { sub: string, username: string, role: string } | undefined
  if (!user)
    return apiError(c, 401, 'unauthorized', 'Unauthorized')

  const row = await getUserById(c.env.DB, user.sub)
  if (!row)
    return apiError(c, 404, 'user_not_found', 'User not found')

  if (!isUserActive(row))
    return apiError(c, 403, 'account_disabled', 'Account is disabled')

  return c.json({
    id: row.id,
    username: row.username,
    nickname: row.nickname,
    avatar: row.avatar,
    role: row.role,
    status: row.status,
    permissions: parsePermissions(row.permissions, row.role),
  })
})

/**
 * 凭 access token 撤销当前会话（authMiddleware 已校验 token 与会话）；
 * body 里的 refreshToken 不再需要，旧客户端带上也无妨。
 */
authRouter.post('/logout', async (c) => {
  const actor = c.get('authUser') as { sub: string, sid?: string } | undefined
  if (!actor?.sid)
    return apiError(c, 401, 'unauthorized', 'Unauthorized')
  await revokeSession(c.env.DB, actor.sid)
  apiLogger.info(LOG_EVENTS.authLogout, 'logout', { phase: 'auth', userId: actor.sub })
  return c.json({ ok: true })
})
