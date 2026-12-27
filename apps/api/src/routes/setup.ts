import { Hono } from 'hono'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { buildSetupStatus } from '../lib/health-check.js'

type AppEnv = { Bindings: Env }

export const setupRouter = new Hono<AppEnv>()

setupRouter.use('*', adminOnlyMiddleware)

setupRouter.get('/status', async (c) => {
  const status = await buildSetupStatus(c.env)
  return c.json(status)
})
