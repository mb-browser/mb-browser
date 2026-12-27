import { Hono } from 'hono'
import {
  LOG_EVENTS,
  type BrowserShareInput,
  type BrowserShareResult,
  type BrowserShareSummary,
  type BrowserTransferInput,
  type BrowserTransferResult,
} from '@mb-browser/shared'
import {
  findActiveUserByUsername,
  hasActiveBrowserLock,
  recordBrowserAccessAudit,
  requireBrowserAccess,
} from '../lib/browser-access.js'
import { requestLog } from '../lib/request-log.js'
import { listBrowserAccessAudit } from '../lib/browser-audit.js'
import { apiError } from '../lib/http.js'
import { TrialLimitError } from '../lib/trial.js'
import { assertTrialTransferQuota } from '../lib/trial-storage.js'
import { consumeD1Bucket, SHARE_LOOKUP_MAX_ATTEMPTS, SHARE_LOOKUP_WINDOW_MS } from '../lib/rate-limit.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

interface BrowserOwnerRow {
  id: string
  name: string
  owner_user_id: string | null
  owner_username: string | null
}

function rowToShareSummary(row: Record<string, unknown>): BrowserShareSummary {
  return {
    userId: row.user_id as string,
    username: row.username as string,
    grantedByUserId: (row.granted_by_user_id as string | null) ?? null,
    createdAt: row.created_at as string,
  }
}

async function loadOwnerRow(db: D1Database, browserId: string): Promise<BrowserOwnerRow | null> {
  return db.prepare(
    `SELECT b.id, b.name, b.owner_user_id, u.username AS owner_username
     FROM browsers b
     LEFT JOIN users u ON u.id = b.owner_user_id
     WHERE b.id = ?`,
  ).bind(browserId).first<BrowserOwnerRow>()
}

const USER_NOT_FOUND_MESSAGE = 'User not found or inactive'

/**
 * 按用户名分享 / 转交必然能分辨「有这个人」与「没有」，无法从响应上消除；
 * 按调用方限速，把它压到不能用来批量枚举用户名的程度。分享与转交共用一个桶。
 */
function consumeUsernameLookup(db: D1Database, actorUserId: string) {
  return consumeD1Bucket(db, `share-lookup:user:${actorUserId}`, Date.now(), SHARE_LOOKUP_WINDOW_MS, SHARE_LOOKUP_MAX_ATTEMPTS)
}

export const browserSharesRouter = new Hono<AppEnv>()

/** Owner 转交：owner 变为目标用户；保留现有分享，删除目标原有的 share 行。 */
browserSharesRouter.post('/:id/transfer', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'share')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  let body: BrowserTransferInput
  try {
    body = await c.req.json<BrowserTransferInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  const browser = await loadOwnerRow(c.env.DB, browserId)
  if (!browser)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  if (!browser.owner_user_id)
    return apiError(c, 409, 'pool_managed_by_admin', 'Shared pool is managed by admin')

  if (typeof body.username !== 'string' || !body.username.trim())
    return apiError(c, 400, 'invalid_body', 'username is required')

  const lookup = await consumeUsernameLookup(c.env.DB, actor.sub)
  if (!lookup.allowed) {
    c.header('Retry-After', String(lookup.retryAfterSeconds))
    return apiError(c, 429, 'rate_limited', 'Too many attempts')
  }
  const target = await findActiveUserByUsername(c.env.DB, body.username)
  // 管理员与不存在 / 已停用的用户返回同一个结果，否则这个接口能用来识别谁是管理员
  if (!target || target.role === 'admin')
    return apiError(c, 400, 'user_not_found', USER_NOT_FOUND_MESSAGE)
  if (target.id === actor.sub || target.id === browser.owner_user_id)
    return apiError(c, 400, 'invalid_target', 'Invalid transfer target')

  if (await hasActiveBrowserLock(c.env.DB, browserId))
    return apiError(c, 409, 'browser_in_use', 'Browser is running; stop it first')

  // ADR-023：转入试用账号时校验其 Browser 数量与存储配额
  try {
    await assertTrialTransferQuota(c.env.STORAGE, c.env.DB, target.id, browserId)
  }
  catch (err) {
    if (err instanceof TrialLimitError)
      return apiError(c, 403, err.code, err.message, err.details)
    throw err
  }

  const fromUserId = browser.owner_user_id
  await c.env.DB.prepare(
    'UPDATE browsers SET owner_user_id = ?, updated_at = ? WHERE id = ?',
  ).bind(target.id, new Date().toISOString(), browserId).run()
  await c.env.DB.prepare(
    'DELETE FROM browser_shares WHERE browser_id = ? AND user_id = ?',
  ).bind(browserId, target.id).run()
  await recordBrowserAccessAudit(c.env.DB, {
    browserId,
    browserName: browser.name,
    action: 'transfer',
    actorUserId: actor.sub,
    actorUsername: actor.username,
    fromUserId,
    fromUsername: browser.owner_username,
    toUserId: target.id,
    toUsername: target.username,
  })

  const result: BrowserTransferResult = {
    ok: true,
    ownerUserId: target.id,
    ownerUsername: target.username,
  }
  requestLog(c).info(LOG_EVENTS.browserTransfer, 'browser transferred', {
    browserId,
    fromUserId,
    toUserId: target.id,
  })
  return c.json(result)
})

/** Owner / Admin 查看分享列表。 */
browserSharesRouter.get('/:id/shares', async (c) => {
  const browserId = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'share')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const { results } = await c.env.DB.prepare(
    `SELECT s.user_id, s.granted_by_user_id, s.created_at, u.username
     FROM browser_shares s
     JOIN users u ON u.id = s.user_id
     WHERE s.browser_id = ?
     ORDER BY s.created_at ASC`,
  ).bind(browserId).all()
  return c.json(((results ?? []) as Record<string, unknown>[]).map(rowToShareSummary))
})

/** Owner / Admin 按完整登录账号分享（使用级）。 */
browserSharesRouter.post('/:id/shares', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'share')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  let body: BrowserShareInput
  try {
    body = await c.req.json<BrowserShareInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  const browser = await loadOwnerRow(c.env.DB, browserId)
  if (!browser)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  if (!browser.owner_user_id)
    return apiError(c, 409, 'pool_managed_by_admin', 'Shared pool is managed by admin')

  if (typeof body.username !== 'string' || !body.username.trim())
    return apiError(c, 400, 'invalid_body', 'username is required')

  const lookup = await consumeUsernameLookup(c.env.DB, actor.sub)
  if (!lookup.allowed) {
    c.header('Retry-After', String(lookup.retryAfterSeconds))
    return apiError(c, 429, 'rate_limited', 'Too many attempts')
  }
  const target = await findActiveUserByUsername(c.env.DB, body.username)
  // 同 transfer
  if (!target || target.role === 'admin')
    return apiError(c, 400, 'user_not_found', USER_NOT_FOUND_MESSAGE)
  if (target.id === actor.sub || target.id === browser.owner_user_id)
    return apiError(c, 400, 'invalid_target', 'Invalid share target')

  const now = new Date().toISOString()
  const inserted = await c.env.DB.prepare(
    `INSERT INTO browser_shares (browser_id, user_id, granted_by_user_id, created_at)
     VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
  ).bind(browserId, target.id, actor.sub, now).run()

  let grantedByUserId = actor.sub
  let createdAt = now
  if (Number(inserted.meta.changes ?? 0) > 0) {
    await recordBrowserAccessAudit(c.env.DB, {
      browserId,
      browserName: browser.name,
      action: 'share',
      actorUserId: actor.sub,
      actorUsername: actor.username,
      fromUserId: null,
      fromUsername: null,
      toUserId: target.id,
      toUsername: target.username,
      details: { scope: 'use' },
    })
  }
  else {
    const existing = await c.env.DB.prepare(
      `SELECT s.granted_by_user_id, s.created_at
       FROM browser_shares s
       WHERE s.browser_id = ? AND s.user_id = ?`,
    ).bind(browserId, target.id).first()
    grantedByUserId = (existing?.granted_by_user_id as string | null) ?? actor.sub
    createdAt = (existing?.created_at as string | null) ?? now
  }

  const result: BrowserShareResult = {
    ok: true,
    share: {
      userId: target.id,
      username: target.username,
      grantedByUserId,
      createdAt,
    },
  }
  requestLog(c).info(LOG_EVENTS.browserShare, 'browser shared', {
    browserId,
    targetUserId: target.id,
    created: Number(inserted.meta.changes ?? 0) > 0,
  })
  return c.json(result)
})

/** Owner / Admin 查看归属操作日志。 */
browserSharesRouter.get('/:id/access-audit', async (c) => {
  const browserId = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'share')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const limit = Number.parseInt(c.req.query('limit') ?? '50', 10)
  const entries = await listBrowserAccessAudit(
    c.env.DB,
    browserId,
    Number.isFinite(limit) ? limit : 50,
  )
  return c.json(entries)
})

/** Owner / Admin 取消分享。 */
browserSharesRouter.delete('/:id/shares/:userId', async (c) => {
  const browserId = c.req.param('id')
  const userId = c.req.param('userId')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'share')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const browser = await loadOwnerRow(c.env.DB, browserId)
  if (!browser)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')

  const existingShare = await c.env.DB.prepare(
    `SELECT u.username
     FROM browser_shares s
     JOIN users u ON u.id = s.user_id
     WHERE s.browser_id = ? AND s.user_id = ?`,
  ).bind(browserId, userId).first<{ username: string }>()

  const removed = await c.env.DB.prepare(
    'DELETE FROM browser_shares WHERE browser_id = ? AND user_id = ?',
  ).bind(browserId, userId).run()

  const changed = Number(removed.meta.changes ?? 0) > 0
  if (changed) {
    await recordBrowserAccessAudit(c.env.DB, {
      browserId,
      browserName: browser.name,
      action: 'unshare',
      actorUserId: actor.sub,
      actorUsername: actor.username,
      fromUserId: userId,
      fromUsername: existingShare?.username ?? null,
      toUserId: null,
      toUsername: null,
      details: { scope: 'use' },
    })
  }
  requestLog(c).info(LOG_EVENTS.browserShareRevoke, 'browser share revoked', {
    browserId,
    targetUserId: userId,
    removed: changed,
  })
  return c.json({ ok: true, removed: changed })
})
