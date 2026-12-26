import type { MiddlewareHandler } from 'hono'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

export const adminOnlyMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('authUser')
  if (!user || user.role !== 'admin')
    return c.json({ error: 'Forbidden' }, 403)

  await next()
}
