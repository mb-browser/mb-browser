import type { MiddlewareHandler } from 'hono'
import { getJwtSecret } from '../lib/env.js'
import { verifyAccessToken } from '../lib/jwt.js'
import { getUserById, isUserActive } from '../lib/users.js'
import { getActiveSession, touchSession } from '../lib/session.js'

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
])

export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (PUBLIC_AUTH_PATHS.has(path)) {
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
  await touchSession(c.env.DB, session.id)

  c.set('authMode', 'jwt')
  c.set('authUser', { sub: claims.sub, username: row.username, role: row.role, sid: session.id })
  await next()
}
