import { Hono } from 'hono'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { collectAdminMetrics } from '../lib/metrics.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

export const adminMetricsRouter = new Hono<AppEnv>()

adminMetricsRouter.use('*', adminOnlyMiddleware)

adminMetricsRouter.get('/', async (c) => {
  const metrics = await collectAdminMetrics(c.env.DB)
  return c.json(metrics)
})
