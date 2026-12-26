import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import {
  LOG_EVENTS,
  type TakeoverCreateInput,
  type TakeoverDecisionInput,
  type TakeoverForceInput,
  type TakeoverRequest,
} from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { requestLog } from '../lib/request-log.js'
import { insertSyncLog } from '../lib/sync-log.js'
import { isStaleLockHolder } from '../lib/lock-stale.js'
import { revokeSyncLock } from '../lib/sync-lock-revocations.js'
import {
  isTakeoverExpired,
  rowToTakeoverRequest,
  TAKEOVER_TTL_MS,
  validateTakeoverCreate,
  validateTakeoverDecision,
  validateTakeoverForce,
} from '../lib/takeover.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

export const browserTakeoverRouter = new Hono<AppEnv>()

// ADR-018：只有可见该 Browser 的用户（owner / shared / pool / admin）能发起或决定接管；
// 接管生效仍由锁持有者决定。
const guardUse: MiddlewareHandler<AppEnv> = async (c, next) => {
  const browserId = c.req.param('browserId')
  if (!browserId)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  await next()
}
browserTakeoverRouter.use('/:browserId/takeover', guardUse)
browserTakeoverRouter.use('/:browserId/takeover/*', guardUse)

// B 端发起接管：仅当存在他人持有的活跃锁；幂等（同发起方未决请求直接返回）
browserTakeoverRouter.post('/:browserId/takeover', async (c) => {
  const browserId = c.req.param('browserId')
  const body = await c.req.json<TakeoverCreateInput>()
  const now = new Date()
  const nowMs = now.getTime()

  // 共享池语义：任何可见该 Browser 的登录用户可发起；
  // 生效需锁持有者批准（决定权在持有者），强夺只有 Admin force-release / stale force。

  let lock: { holderInstanceId: string, expiresAt: string } | null = null
  const lockRow = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
    .bind(browserId)
    .first()
  if (lockRow) {
    const candidate = {
      holderInstanceId: lockRow.holder_instance_id as string,
      expiresAt: lockRow.expires_at as string,
    }
    if (new Date(candidate.expiresAt).getTime() > nowMs)
      lock = candidate
  }

  const check = validateTakeoverCreate(body, lock, nowMs)
  if (!check.ok) {
    // no_lock：B 端可直接正常启动，不需要进入握手
    const noLock = check.error.startsWith('No active lock')
    return c.json({ error: check.error, ...(noLock ? { code: 'no_lock' as const } : {}) }, check.status)
  }

  // 幂等：同一发起方的未决请求直接复用
  const existingRow = await c.env.DB.prepare(
    `SELECT * FROM takeover_requests
     WHERE browser_id = ? AND from_instance_id = ? AND status = 'requested'
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(browserId, body.fromInstanceId).first()

  if (existingRow) {
    const existing = rowToTakeoverRequest(existingRow as Record<string, unknown>)
    // 只复用发给「当前持有者」的未决请求；锁已换人时旧请求作废，向新持有者重新发起
    if (!isTakeoverExpired(existing.createdAt, nowMs) && existing.toInstanceId === check.toInstanceId)
      return c.json({ ok: true, request: existing })
    await c.env.DB.prepare(
      "UPDATE takeover_requests SET status = 'expired', decided_at = ? WHERE id = ?",
    ).bind(now.toISOString(), existing.id).run()
  }

  const id = crypto.randomUUID()
  await c.env.DB.prepare(
    `INSERT INTO takeover_requests (id, browser_id, from_instance_id, to_instance_id, status, created_at)
     VALUES (?, ?, ?, ?, 'requested', ?)`,
  ).bind(id, browserId, body.fromInstanceId, check.toInstanceId, now.toISOString()).run()

  c.executionCtx.waitUntil(
    insertSyncLog(c.env.DB, browserId, body.fromInstanceId, 'takeover_requested', check.toInstanceId),
  )

  const request: TakeoverRequest = {
    id,
    browserId,
    fromInstanceId: body.fromInstanceId,
    toInstanceId: check.toInstanceId,
    status: 'requested',
    createdAt: now.toISOString(),
    decidedAt: null,
    forced: false,
  }
  requestLog(c).info(LOG_EVENTS.takeoverRequest, 'takeover requested', {
    browserId,
    requestId: request.id,
    fromInstanceId: request.fromInstanceId,
    toInstanceId: request.toInstanceId,
  })
  return c.json({ ok: true, request })
})

// A 端（锁持有者）轮询发给自己的未决请求；顺带惰性过期
browserTakeoverRouter.get('/:browserId/takeover/pending', async (c) => {
  const browserId = c.req.param('browserId')
  const instanceId = c.req.query('instanceId')
  if (!instanceId)
    return c.json({ error: 'instanceId is required' }, 400)

  const nowIso = new Date().toISOString()
  const cutoff = new Date(Date.now() - TAKEOVER_TTL_MS).toISOString()
  await c.env.DB.prepare(
    `UPDATE takeover_requests SET status = 'expired', decided_at = ?
     WHERE browser_id = ? AND status = 'requested' AND created_at <= ?`,
  ).bind(nowIso, browserId, cutoff).run()

  const row = await c.env.DB.prepare(
    `SELECT * FROM takeover_requests
     WHERE browser_id = ? AND to_instance_id = ? AND status = 'requested'
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(browserId, instanceId).first()

  return c.json({ request: row ? rowToTakeoverRequest(row as Record<string, unknown>) : null })
})

// B 端轮询自己发起的请求结果；holderStale 决定 UI 是否展示「强制接管」
browserTakeoverRouter.get('/:browserId/takeover/latest', async (c) => {
  const browserId = c.req.param('browserId')
  const fromInstanceId = c.req.query('fromInstanceId')
  if (!fromInstanceId)
    return c.json({ error: 'fromInstanceId is required' }, 400)

  const nowIso = new Date().toISOString()
  const cutoff = new Date(Date.now() - TAKEOVER_TTL_MS).toISOString()
  await c.env.DB.prepare(
    `UPDATE takeover_requests SET status = 'expired', decided_at = ?
     WHERE browser_id = ? AND from_instance_id = ? AND status = 'requested' AND created_at <= ?`,
  ).bind(nowIso, browserId, fromInstanceId, cutoff).run()

  const row = await c.env.DB.prepare(
    `SELECT * FROM takeover_requests
     WHERE browser_id = ? AND from_instance_id = ?
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(browserId, fromInstanceId).first()

  const request = row ? rowToTakeoverRequest(row as Record<string, unknown>) : null

  // 锁已不存在也视为 stale：B 端直接重试启动即可成功
  let holderStale = true
  if (request?.status === 'requested') {
    const lockRow = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
      .bind(browserId)
      .first()
    holderStale = lockRow
      ? await isStaleLockHolder(c.env.DB, lockRow.holder_instance_id as string, lockRow.renewed_at as string | null | undefined)
      : true
  }

  return c.json({ request, holderStale })
})

// A 端决定（approve / decline）；approve 后由 A 自行优雅关闭上传（服务端不抢锁）
browserTakeoverRouter.post('/:browserId/takeover/:requestId/decision', async (c) => {
  const browserId = c.req.param('browserId')
  const requestId = c.req.param('requestId')
  const body = await c.req.json<TakeoverDecisionInput>().catch(() => null)
  const now = new Date()
  // decision 必须是枚举；否则任意字符串会被写进 status
  if (!body || (body.decision !== 'approved' && body.decision !== 'declined') || typeof body.byInstanceId !== 'string')
    return apiError(c, 400, 'invalid_body', 'decision must be approved or declined')

  const row = await c.env.DB.prepare(
    'SELECT * FROM takeover_requests WHERE id = ? AND browser_id = ?',
  ).bind(requestId, browserId).first()
  if (!row)
    return c.json({ error: 'Request not found' }, 404)

  const request = rowToTakeoverRequest(row as Record<string, unknown>)
  const check = validateTakeoverDecision(request, body.byInstanceId, now.getTime())
  if (!check.ok)
    return c.json({ error: check.error }, check.status)

  // 只知道 holder 的 instanceId 不够——调用者必须是锁绑定的用户（或 Admin）。
  // 旧锁行 holder_user_id 为空时按未绑定兼容（持有者下一次续期即补写）。
  const actor = c.get('authUser')
  if (actor?.role !== 'admin') {
    const lockRow = await c.env.DB.prepare('SELECT holder_instance_id, holder_user_id FROM sync_locks WHERE browser_id = ?')
      .bind(browserId)
      .first<{ holder_instance_id: string, holder_user_id: string | null }>()
    const holderUser = lockRow?.holder_instance_id === body.byInstanceId ? lockRow.holder_user_id : undefined
    if (holderUser === undefined || (holderUser !== null && holderUser !== actor?.sub))
      return apiError(c, 403, 'forbidden', 'Only the lock holder can decide')
  }

  // 原子决定：并发 approve/decline 只有一个能改到行（避免 last-write-wins）
  const result = await c.env.DB.prepare(
    `UPDATE takeover_requests SET status = ?, decided_at = ?
     WHERE id = ? AND browser_id = ? AND status = 'requested'`,
  ).bind(body.decision, now.toISOString(), requestId, browserId).run()
  if ((result.meta.changes ?? 0) === 0)
    return c.json({ error: 'Request already decided' }, 409)

  // 同意一个请求后，其余 pending 请求都失去意义：新持有者马上启动，
  // 让它们立即 expired，避免另一方空等 60s TTL。
  if (body.decision === 'approved') {
    await c.env.DB.prepare(
      `UPDATE takeover_requests SET status = 'expired', decided_at = ?
       WHERE browser_id = ? AND status = 'requested' AND id != ?`,
    ).bind(now.toISOString(), browserId, requestId).run()
  }

  c.executionCtx.waitUntil(
    insertSyncLog(c.env.DB, browserId, body.byInstanceId, `takeover_${body.decision}`, request.fromInstanceId),
  )

  requestLog(c).info(LOG_EVENTS.takeoverDecision, 'takeover decided', {
    browserId,
    requestId,
    decision: body.decision,
  })
  return c.json({
    ok: true,
    request: { ...request, status: body.decision, decidedAt: now.toISOString() },
  })
})

// 强制接管：发起方在锁持有者离线时夺取；Admin 可跳过 stale 条件。
// 服务端直接释放锁；A 端复活后会被 lock_lost 拦住续期/上传，走冲突或分叉。
browserTakeoverRouter.post('/:browserId/takeover/:requestId/force', async (c) => {
  const browserId = c.req.param('browserId')
  const requestId = c.req.param('requestId')
  const body = await c.req.json<TakeoverForceInput>()
  const now = new Date()
  const nowMs = now.getTime()
  const isAdmin = c.get('authUser')?.role === 'admin'

  const row = await c.env.DB.prepare(
    'SELECT * FROM takeover_requests WHERE id = ? AND browser_id = ?',
  ).bind(requestId, browserId).first()
  if (!row)
    return c.json({ error: 'Request not found' }, 404)

  const request = rowToTakeoverRequest(row as Record<string, unknown>)

  const lockRow = await c.env.DB.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
    .bind(browserId)
    .first()
  const lock = lockRow
    ? {
        holderInstanceId: lockRow.holder_instance_id as string,
        expiresAt: lockRow.expires_at as string,
      }
    : null

  // 锁已释放（或已过期）时无需 force，让 B 端正常启动
  if (!lock || new Date(lock.expiresAt).getTime() <= nowMs)
    return apiError(c, 409, 'no_lock', 'No active lock; start normally')

  const holderStale = await isStaleLockHolder(c.env.DB, lock.holderInstanceId, lockRow?.renewed_at as string | null | undefined)
  const check = validateTakeoverForce({
    request,
    byInstanceId: body.byInstanceId,
    isAdmin,
    holderStale,
    nowMs,
  })
  if (!check.ok)
    return c.json({ error: check.error }, check.status)

  // 先吊销再记批准：锁在读取之后已换人（或已释放）时不删任何东西，也不把申请标成已强制批准，
  // 按当前状态如实返回，避免「返回成功但随后 acquire 撞上 lock_held」。
  // 删锁与吊销记录同一事务；锁已换人时不写吊销与审计。
  const revoked = await revokeSyncLock(c.env.DB, {
    browserId,
    holderInstanceId: lock.holderInstanceId,
    action: 'force_takeover',
    nowIso: now.toISOString(),
  })
  if (!revoked) {
    const current = await c.env.DB.prepare('SELECT expires_at FROM sync_locks WHERE browser_id = ?')
      .bind(browserId)
      .first<{ expires_at: string }>()
    if (!current || new Date(current.expires_at).getTime() <= nowMs)
      return apiError(c, 409, 'no_lock', 'No active lock; start normally')
    return apiError(c, 409, 'lock_held', 'Lock holder changed; request a new takeover')
  }

  // 锁已被吊销：无论申请记录能否更新，审计都要留下
  c.executionCtx.waitUntil(
    insertSyncLog(
      c.env.DB,
      browserId,
      body.byInstanceId,
      'force_takeover',
      `holder=${lock.holderInstanceId}${body.reason ? ` reason=${body.reason}` : ''}`,
    ),
  )

  const result = await c.env.DB.prepare(
    `UPDATE takeover_requests SET status = 'approved', decided_at = ?, forced = 1, force_reason = ?
     WHERE id = ? AND browser_id = ? AND status = 'requested'`,
  ).bind(now.toISOString(), body.reason ?? null, requestId, browserId).run()
  // 申请在吊销之后被别人决定（如持有者刚好拒绝）：锁已经吊销，告诉申请方直接正常启动
  if ((result.meta.changes ?? 0) === 0)
    return apiError(c, 409, 'no_lock', 'Lock was released; start normally')

  requestLog(c).warn(LOG_EVENTS.takeoverForce, 'takeover forced', {
    browserId,
    requestId,
    byInstanceId: body.byInstanceId,
  })
  return c.json({
    ok: true,
    request: {
      ...request,
      status: 'approved',
      decidedAt: now.toISOString(),
      forced: true,
    },
  })
})
