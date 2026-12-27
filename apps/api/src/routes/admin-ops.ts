import { Hono } from 'hono'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { alertEnv, notifyAlert } from '../lib/alerts.js'
import { getDatabaseBackupStatus, pruneDatabaseBackups, runDatabaseBackup } from '../lib/database-backup.js'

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
  const status = await getDatabaseBackupStatus(c.env.DB)
  return c.json({
    lastAt: status.lastAt,
    lastOk: status.lastOk,
  })
})

adminOpsRouter.post('/d1-backup', async (c) => {
  const result = await runDatabaseBackup(c.env)
  if (!result.ok) {
    const at = new Date().toISOString()
    await notifyAlert(alertEnv(c.env), {
      kind: 'db_backup_fail',
      title: 'Database backup failed',
      body: result.error ?? 'unknown',
      at,
      ctx: { prefix: result.prefix, error: result.error ?? 'unknown' },
    })
    return c.json(result, 500)
  }

  await pruneDatabaseBackups(c.env, Date.now())
  return c.json(result)
})
