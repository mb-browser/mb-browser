import { Hono } from 'hono'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { alertEnv, notifyAlert } from '../lib/alerts.js'
import { getD1BackupStatus, pruneD1Backups, runD1Backup } from '../lib/d1-backup.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

export const adminOpsRouter = new Hono<AppEnv>()

adminOpsRouter.use('*', adminOnlyMiddleware)

adminOpsRouter.get('/d1-backup/status', async (c) => {
  const status = await getD1BackupStatus(c.env.DB)
  return c.json({
    lastAt: status.lastAt,
    lastOk: status.lastOk,
  })
})

adminOpsRouter.post('/d1-backup', async (c) => {
  const result = await runD1Backup(c.env)
  if (!result.ok) {
    const at = new Date().toISOString()
    await notifyAlert(alertEnv(c.env), {
      kind: 'd1_backup_fail',
      title: 'D1 backup failed',
      body: result.error ?? 'unknown',
      at,
      ctx: { prefix: result.prefix, error: result.error ?? 'unknown' },
    })
    return c.json(result, 500)
  }

  await pruneD1Backups(c.env.BROWSERS_BUCKET, Date.now())
  return c.json(result)
})
