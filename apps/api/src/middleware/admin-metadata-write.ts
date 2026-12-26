import type { MiddlewareHandler } from 'hono'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

/** 拦截必须仅限 admin 的写入操作。
 * 禁止挂在 `browsersRouter.use('*')`：会误伤同前缀的 sync credentials / data 路由。
 * 需要时挂在具体 admin 路由或单个写 handler 上。
 */
export const adminMetadataWriteMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const method = c.req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    await next()
    return
  }

  const user = c.get('authUser')
  if (!user || user.role !== 'admin')
    return c.json({ error: 'Forbidden' }, 403)

  await next()
}
