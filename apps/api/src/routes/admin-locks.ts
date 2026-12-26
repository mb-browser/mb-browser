import { Hono } from 'hono'
import type { AdminLockView } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { isStaleHeartbeat } from '../lib/lock-stale.js'

type AppEnv = { Bindings: Env }

export const adminLocksRouter = new Hono<AppEnv>()

adminLocksRouter.use('*', adminOnlyMiddleware)

// Admin instances 页的云端锁视图：锁 + 持有者实例信息 + stale 标记
adminLocksRouter.get('/', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT l.browser_id, l.holder_instance_id, l.acquired_at, l.expires_at,
            b.name AS browser_name,
            i.machine_id, i.platform, i.status, i.last_heartbeat_at
     FROM sync_locks l
     JOIN browsers b ON b.id = l.browser_id
     LEFT JOIN instances i ON i.id = l.holder_instance_id
     ORDER BY l.expires_at ASC`,
  ).all()

  const nowMs = Date.now()
  const locks: AdminLockView[] = (results ?? []).map((row) => {
    const lastHeartbeatAt = (row.last_heartbeat_at as string | null) ?? null
    const status = (row.status as string | null) ?? null
    return {
      browserId: row.browser_id as string,
      browserName: row.browser_name as string,
      holderInstanceId: row.holder_instance_id as string,
      holderMachineId: (row.machine_id as string | null) ?? null,
      holderPlatform: (row.platform as string | null) ?? null,
      holderStatus: status,
      holderLastHeartbeatAt: lastHeartbeatAt,
      acquiredAt: row.acquired_at as string,
      expiresAt: row.expires_at as string,
      stale: isStaleHeartbeat(lastHeartbeatAt, status, nowMs),
    }
  })

  return c.json({ locks })
})
