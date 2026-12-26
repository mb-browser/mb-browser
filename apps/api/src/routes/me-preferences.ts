import { Hono } from 'hono'
import { getUserPreferences, patchUserPreferences } from '../lib/user-preferences.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const mePreferencesRouter = new Hono<AppEnv>()

mePreferencesRouter.get('/', async (c) => {
  const user = c.get('authUser')
  if (!user)
    return c.json({ error: 'Unauthorized' }, 401)

  const preferences = await getUserPreferences(c.env.DB, user.sub)
  return c.json({ preferences })
})

mePreferencesRouter.patch('/', async (c) => {
  const user = c.get('authUser')
  if (!user)
    return c.json({ error: 'Unauthorized' }, 401)

  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return c.json({ error: 'Invalid body' }, 400)

  // 同时接受 { preferences: {...} } 或扁平的 patch
  const patchSource = (
    body.preferences && typeof body.preferences === 'object' && !Array.isArray(body.preferences)
      ? body.preferences
      : body
  ) as Record<string, unknown>

  const preferences = await patchUserPreferences(c.env.DB, user.sub, patchSource)
  return c.json({ preferences })
})
