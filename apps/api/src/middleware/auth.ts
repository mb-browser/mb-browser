import type { MiddlewareHandler } from 'hono'
import { getJwtSecret } from '../lib/env.js'
import { verifyAccessToken } from '../lib/jwt.js'
import { getUserById, isUserActive } from '../lib/users.js'
import { getActiveSession, touchSession } from '../lib/session.js'
import { isTrialExpired } from '../lib/trial.js'
import { CLIENT_UPGRADE_MESSAGE, clientUpgradeRequired } from '../lib/client-protocol.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string, sid?: string }
    authMode?: 'jwt'
  }
}

const PUBLIC_AUTH_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/refresh-token',
  // ADR-022：导出包启动授权；以 license key 自证，不依赖 JWT。
  '/api/package-licenses/activate',
  // ADR-023：第三方登录的公开入口（以 state / 一次性登录码 + PKCE 自证）
  '/api/auth/oauth/providers',
  '/api/auth/oauth/exchange',
])

/** start / callback 是浏览器整页跳转，带不了 Bearer。 */
const PUBLIC_OAUTH_PATH_RE = /^\/api\/auth\/oauth\/[\w-]+\/(?:start|callback)$/

/** 试用到期后仍允许退出登录（撤销本端会话）。 */
const TRIAL_EXPIRED_ALLOWED_PATHS = new Set(['/api/auth/logout'])
/** 过旧客户端也要能登出：否则服务端会话与 refresh token 一直有效到过期。 */
const UPGRADE_EXEMPT_PATHS = new Set(['/api/auth/logout'])

export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (PUBLIC_AUTH_PATHS.has(path) || PUBLIC_OAUTH_PATH_RE.test(path)) {
    await next()
    return
  }

  // 密钥缺失先于任何鉴权判断报 503，避免误导成「登录失效」
  const secret = getJwtSecret(c.env)
  const auth = c.req.header('Authorization')
  if (!auth?.startsWith('Bearer '))
    return c.json({ error: 'Unauthorized' }, 401)

  const token = auth.slice(7)
  const claims = await verifyAccessToken(token, secret)
  if (!claims)
    return c.json({ error: 'Unauthorized' }, 401)

  const row = await getUserById(c.env.DB, claims.sub)
  if (!row || !isUserActive(row))
    return c.json({ error: 'Unauthorized' }, 401)

  const session = await getActiveSession(c.env.DB, claims.sid)
  if (!session || session.userId !== row.id)
    return c.json({ error: 'Session expired. Please sign in again.' }, 401)
  // 过旧的 Desktop / CLI：明确要求升级，而不是让后续接口以各种形状失败
  if (clientUpgradeRequired(c, session.audience) && !UPGRADE_EXEMPT_PATHS.has(path))
    return c.json({ error: CLIENT_UPGRADE_MESSAGE, code: 'client_upgrade_required' }, 426)
  await touchSession(c.env.DB, session.id)

  // ADR-023 §5：试用到期在这里判断，不依赖定时任务去改 status
  if (isTrialExpired(row) && !TRIAL_EXPIRED_ALLOWED_PATHS.has(path))
    return c.json({ error: 'Your trial has expired', code: 'trial_expired' }, 403)

  c.set('authMode', 'jwt')
  c.set('authUser', { sub: claims.sub, username: row.username, role: row.role, sid: session.id })
  await next()
}
