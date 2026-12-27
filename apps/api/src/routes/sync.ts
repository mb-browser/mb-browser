import { Hono } from 'hono'
import { LOG_EVENTS, type SyncLockAcquireInput, type SyncLockReleaseInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { insertSyncLog } from '../lib/sync-log.js'
import { isStaleLockHolder } from '../lib/lock-stale.js'
import { isSyncLockRevoked, revokeSyncLock } from '../lib/sync-lock-revocations.js'
import { DEFAULT_LOCK_TTL_SECONDS, rowToSyncLock, tryAcquireSyncLock } from '../lib/sync-lock-holder.js'
import { requestLog } from '../lib/request-log.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

/** ttl 限幅，非数字用默认值（客户端固定发 600）。 */
export { DEFAULT_LOCK_TTL_SECONDS }
export const MIN_LOCK_TTL_SECONDS = 30
export const MAX_LOCK_TTL_SECONDS = 3600

export function clampLockTtl(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    return DEFAULT_LOCK_TTL_SECONDS
  return Math.min(MAX_LOCK_TTL_SECONDS, Math.max(MIN_LOCK_TTL_SECONDS, Math.floor(value)))
}

async function logSyncAction(
  db: D1Database,
  browserId: string,
  instanceId: string,
  action: string,
  detail: string | null,
) {
  await insertSyncLog(db, browserId, instanceId, action, detail)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
}

export const syncRouter = new Hono<AppEnv>()

syncRouter.get('/lock/:browserId', async (c) => {
  const browserId = c.req.param('browserId')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const row = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
    .bind(browserId)
    .first()

  if (!row)
    return c.json({ locked: false })

  const lock = rowToSyncLock(row as Record<string, unknown>)
  const nowIso = new Date().toISOString()
  if (lock.expiresAt <= nowIso) {
    // 只删仍然过期的那一行，避免误删刚被别人抢到的新锁
    await c.env.DB.prepare('DELETE FROM sync_locks WHERE browser_id = ? AND expires_at <= ?').bind(browserId, nowIso).run()
    return c.json({ locked: false })
  }

  return c.json({ locked: true, lock })
})

syncRouter.post('/lock/acquire', async (c) => {
  const body = await c.req.json<SyncLockAcquireInput>().catch(() => null)
  if (!body || !isNonEmptyString(body.browserId) || !isNonEmptyString(body.instanceId))
    return apiError(c, 400, 'invalid_body', 'browserId and instanceId are required')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), body.browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  // 用户身份取自 JWT，旧客户端无需发送任何新字段
  const userId = c.get('authUser')!.sub

  const ttl = clampLockTtl(body.ttlSeconds)
  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString()

  // 续期：只允许当前持有者（实例 + 用户）延长 TTL；行不存在或持有者不符返回 lock_lost，
  // 绝不重新抢占——否则被接管的 A 端复活后会悄悄拿回锁，形成双写。
  // 不再要求 expires_at 未过期。行还在且持有者仍是调用方，说明期间没有人接管
  // （接管 / force-release / 他人 acquire 都会改写或删除这一行），休眠或断网后的续期应当成功。
  if (body.renewOnly) {
    const { results } = await c.env.DB.prepare(
      `UPDATE sync_locks
       SET expires_at = ?1, renewed_at = ?2, holder_user_id = COALESCE(holder_user_id, ?3)
       WHERE browser_id = ?4 AND holder_instance_id = ?5
         AND (holder_user_id = ?3 OR holder_user_id IS NULL)
       RETURNING browser_id, holder_instance_id, acquired_at, expires_at`,
    ).bind(expiresAt, nowIso, userId, body.browserId, body.instanceId).all<Record<string, unknown>>()
    const row = results?.[0]
    if (!row) {
      // 管理员吊销 → 终态；自然过期 → 交给客户端重新抢锁并校验 head。
      // 吊销记录与删锁同一事务写入，这里读到的一定是最新状态。
      if (await isSyncLockRevoked(c.env.DB, body.browserId, body.instanceId))
        return apiError(c, 409, 'lock_revoked', 'Lock was revoked by an administrator')
      return apiError(c, 409, 'lock_lost', 'Lock not held by this instance')
    }
    return c.json({ ok: true, lock: rowToSyncLock(row) })
  }

  // 被管理员吊销的实例不得重新抢锁（客户端收到 lock_revoked 后本就不会再抢，这里兜底）
  if (await isSyncLockRevoked(c.env.DB, body.browserId, body.instanceId))
    return apiError(c, 409, 'lock_revoked', 'Lock was revoked by an administrator')

  let lock = await tryAcquireSyncLock(c.env.DB, { browserId: body.browserId, instanceId: body.instanceId, userId, nowIso, expiresAt })

  if (!lock) {
    const existing = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
      .bind(body.browserId)
      .first<Record<string, unknown>>()
    if (existing) {
      const held = rowToSyncLock(existing)
      const renewedAt = (existing.renewed_at as string | null | undefined) ?? null
      if (await isStaleLockHolder(c.env.DB, held.holderInstanceId, renewedAt, now.getTime())) {
        // stale 抢占：条件删除——只删「仍是那个持有者、且期间没续期」的那一行，再走一次原子 acquire
        const del = await c.env.DB.prepare(
          `DELETE FROM sync_locks
           WHERE browser_id = ? AND holder_instance_id = ? AND expires_at = ?
             AND ${renewedAt === null ? 'renewed_at IS NULL' : 'renewed_at = ?'}`,
        ).bind(body.browserId, held.holderInstanceId, held.expiresAt, ...(renewedAt === null ? [] : [renewedAt])).run()
        if ((del.meta.changes ?? 0) > 0) {
          ctxWaitUntil(c, logSyncAction(c.env.DB, body.browserId, body.instanceId, 'lock_steal', held.holderInstanceId))
          lock = await tryAcquireSyncLock(c.env.DB, { browserId: body.browserId, instanceId: body.instanceId, userId, nowIso, expiresAt })
        }
      }
      if (!lock) {
        const current = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
          .bind(body.browserId)
          .first<Record<string, unknown>>()
        return apiError(c, 409, 'lock_held', 'Lock held by another instance', { lock: current ? rowToSyncLock(current) : held })
      }
    }
    else {
      // 读到时锁刚被释放：再试一次
      lock = await tryAcquireSyncLock(c.env.DB, { browserId: body.browserId, instanceId: body.instanceId, userId, nowIso, expiresAt })
      if (!lock)
        return apiError(c, 409, 'lock_held', 'Lock held by another instance')
    }
  }

  ctxWaitUntil(c, logSyncAction(c.env.DB, body.browserId, body.instanceId, 'lock_acquire', null))

  requestLog(c).info(LOG_EVENTS.syncLockAcquire, 'sync lock acquired', {
    browserId: body.browserId,
    instanceId: body.instanceId,
    ttlSeconds: ttl,
  })
  return c.json({ ok: true, lock })
})

syncRouter.post('/lock/release', async (c) => {
  const body = await c.req.json<SyncLockReleaseInput>().catch(() => null)
  if (!body || !isNonEmptyString(body.browserId) || !isNonEmptyString(body.instanceId))
    return apiError(c, 400, 'invalid_body', 'browserId and instanceId are required')
  // release 也要求「使用」权限，且只能释放自己（实例 + 用户）的锁；
  // 归属变更后失去权限的旧实例由 TTL 或 Admin force-release 兜底
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), body.browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  const userId = c.get('authUser')!.sub

  const result = await c.env.DB.prepare(
    `DELETE FROM sync_locks
     WHERE browser_id = ? AND holder_instance_id = ? AND (holder_user_id = ? OR holder_user_id IS NULL)`,
  ).bind(body.browserId, body.instanceId, userId).run()

  if ((result.meta.changes ?? 0) === 0) {
    const row = await c.env.DB.prepare('SELECT 1 AS x FROM sync_locks WHERE browser_id = ?').bind(body.browserId).first()
    if (!row)
      return c.json({ ok: true, released: false })
    return c.json({ error: 'Not lock holder' }, 403)
  }

  ctxWaitUntil(c, logSyncAction(c.env.DB, body.browserId, body.instanceId, 'lock_release', null))

  requestLog(c).info(LOG_EVENTS.syncLockRelease, 'sync lock released', {
    browserId: body.browserId,
    instanceId: body.instanceId,
  })
  return c.json({ ok: true, released: true })
})

// Admin 强制释放（逃生门）：A 端在线但拒绝/挂起时的运维后门；A 复活后上传将撞 head 走冲突流程
syncRouter.post('/lock/force-release', adminOnlyMiddleware, async (c) => {
  const body = await c.req.json<{ browserId: string, reason?: string }>()
  if (!body?.browserId)
    return c.json({ error: 'browserId is required' }, 400)

  const row = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
    .bind(body.browserId)
    .first()
  if (!row)
    return c.json({ ok: true, released: false })

  const lock = rowToSyncLock(row as Record<string, unknown>)
  // 删锁与吊销记录同一事务；期间锁已换人时两者都不生效，不误伤新持有者
  const released = await revokeSyncLock(c.env.DB, {
    browserId: body.browserId,
    holderInstanceId: lock.holderInstanceId,
    action: 'lock_force_release',
    nowIso: new Date().toISOString(),
  })
  if (!released) {
    // 读锁之后锁已换人：什么都没删；告诉 Admin「持有者刚变更」而不是「没有锁」，由其确认后再操作
    const current = await c.env.DB.prepare('SELECT 1 AS ok FROM sync_locks WHERE browser_id = ?')
      .bind(body.browserId)
      .first<{ ok: number }>()
    return c.json({ ok: true, released: false, ...(current ? { holderChanged: true } : {}) })
  }
  // instance_id 记操作者（Admin 用户），detail 记被释放的持有者与原因
  const actor = c.get('authUser') ? `admin:${c.get('authUser')!.sub}` : 'admin'
  const detail = body.reason
    ? `${lock.holderInstanceId} (${body.reason})`
    : lock.holderInstanceId
  ctxWaitUntil(c, logSyncAction(c.env.DB, body.browserId, actor, 'lock_force_release', detail))

  requestLog(c).warn(LOG_EVENTS.syncLockForceRelease, 'sync lock force released', {
    browserId: body.browserId,
    holderInstanceId: lock.holderInstanceId,
    hasReason: Boolean(body.reason),
  })
  return c.json({ ok: true, released: true, holderInstanceId: lock.holderInstanceId })
})

function ctxWaitUntil(c: { executionCtx: { waitUntil: (p: Promise<unknown>) => void } }, promise: Promise<unknown>) {
  c.executionCtx.waitUntil(promise)
}
