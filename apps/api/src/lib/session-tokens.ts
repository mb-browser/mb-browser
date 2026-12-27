import type { ApiErrorCode } from '@mb-browser/shared'
import { formatExpiresDate, issueAccessToken, issueRefreshToken } from './jwt.js'
import { refreshTokenExpiresAt } from './app-settings.js'
import { getJwtSecret } from './env.js'
import { hashToken } from './password.js'
import type { SessionRow } from './session.js'
import { isTrialExpired } from './trial.js'
import { isUserActive, rolePermissions, type UserRow } from './users.js'
import { sqlDateTime } from './sql-time.js'

/**
 * 建立 / 续期会话前的账号状态检查（口令登录、refresh、OAuth exchange 共用）。
 * pending 与 disabled 分开报码，客户端据此提示「等待审核」而不是「账号已禁用」。
 */
export function accountStateError(
  row: Pick<UserRow, 'status' | 'trial_expires_at'>,
  nowMs: number = Date.now(),
): { code: 'account_pending' | 'account_disabled' | 'trial_expired', message: string } | null {
  if (row.status === 'pending')
    return { code: 'account_pending', message: 'Your trial request is waiting for administrator approval' }
  if (!isUserActive(row))
    return { code: 'account_disabled', message: 'Account is disabled' }
  if (isTrialExpired(row, nowMs))
    return { code: 'trial_expired', message: 'Your trial has expired' }
  return null
}

/** pure-admin-thin 期望 login / refresh-token 返回 `{ success, data }`；OAuth exchange 沿用同一结构。 */
export function authOk<T>(data: T) {
  return { success: true, data }
}

export function authFail(message: string, code: ApiErrorCode) {
  return { success: false, message, code, data: null }
}

export function parsePermissions(raw: string, role: string): string[] {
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

export async function issueSessionTokens(user: UserRow, env: Env, session: SessionRow, ttlSeconds: number) {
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
       WHERE session_id = ? AND rotated_at IS NOT NULL AND expires_at <= ?`,
    ).bind(session.id, sqlDateTime()),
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

