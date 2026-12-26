import { Hono } from 'hono'
import { LOG_EVENTS, type BrowserOwnerUpdateInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import {
  findActiveUserById,
  hasActiveBrowserLock,
  recordBrowserAccessAudit,
} from '../lib/browser-access.js'
import { requestLog } from '../lib/request-log.js'
import { apiError } from '../lib/http.js'
import { TrialLimitError } from '../lib/trial.js'
import { assertTrialTransferQuota } from '../lib/trial-storage.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

interface OwnerRow {
  id: string
  name: string
  owner_user_id: string | null
  owner_username: string | null
}

export const adminBrowserOwnerRouter = new Hono<AppEnv>()

adminBrowserOwnerRouter.use('*', adminOnlyMiddleware)

/** Admin 分配 / 收回 Browser 归属（ADR-018 §5）。 */
adminBrowserOwnerRouter.put('/:id/owner', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  let body: BrowserOwnerUpdateInput
  try {
    body = await c.req.json<BrowserOwnerUpdateInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }

  const browser = await c.env.DB.prepare(
    `SELECT b.id, b.name, b.owner_user_id, u.username AS owner_username
     FROM browsers b
     LEFT JOIN users u ON u.id = b.owner_user_id
     WHERE b.id = ?`,
  ).bind(browserId).first<OwnerRow>()
  if (!browser)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')

  if (body.ownerUserId === undefined)
    return apiError(c, 400, 'invalid_body', 'ownerUserId is required')
  if (body.ownerUserId !== null && (typeof body.ownerUserId !== 'string' || !body.ownerUserId.trim()))
    return apiError(c, 400, 'invalid_body', 'ownerUserId must be a user id or null')

  if (await hasActiveBrowserLock(c.env.DB, browserId))
    return apiError(c, 409, 'browser_in_use', 'Browser is running; stop it first')

  const fromUserId = browser.owner_user_id
  const now = new Date().toISOString()

  if (body.ownerUserId === null) {
    if (fromUserId === null) {
      // 已在池中：顺手清理遗留分享，保持状态一致。
      await c.env.DB.prepare('DELETE FROM browser_shares WHERE browser_id = ?').bind(browserId).run()
      return c.json({ ok: true, ownerUserId: null, ownerUsername: null })
    }
    await c.env.DB.prepare(
      'UPDATE browsers SET owner_user_id = NULL, updated_at = ? WHERE id = ?',
    ).bind(now, browserId).run()
    await c.env.DB.prepare('DELETE FROM browser_shares WHERE browser_id = ?').bind(browserId).run()
    await recordBrowserAccessAudit(c.env.DB, {
      browserId,
      browserName: browser.name,
      action: 'revoke',
      actorUserId: actor.sub,
      actorUsername: actor.username,
      fromUserId,
      fromUsername: browser.owner_username,
      toUserId: null,
      toUsername: null,
      details: { via: 'admin' },
    })
    requestLog(c).info(LOG_EVENTS.browserOwnerAssign, 'browser owner revoked', {
      browserId,
      fromUserId,
    })
    return c.json({ ok: true, ownerUserId: null, ownerUsername: null })
  }

  const target = await findActiveUserById(c.env.DB, body.ownerUserId)
  if (!target)
    return apiError(c, 400, 'user_not_found', 'User not found or inactive')

  if (target.id === fromUserId)
    return c.json({ ok: true, ownerUserId: target.id, ownerUsername: target.username })

  // ADR-023：转入试用账号时校验其 Browser 数量与存储配额
  try {
    await assertTrialTransferQuota(c.env.BROWSERS_BUCKET, c.env.DB, target.id, browserId)
  }
  catch (err) {
    if (err instanceof TrialLimitError)
      return apiError(c, 403, err.code, err.message, err.details)
    throw err
  }

  await c.env.DB.prepare(
    'UPDATE browsers SET owner_user_id = ?, updated_at = ? WHERE id = ?',
  ).bind(target.id, now, browserId).run()
  await c.env.DB.prepare(
    'DELETE FROM browser_shares WHERE browser_id = ? AND user_id = ?',
  ).bind(browserId, target.id).run()
  await recordBrowserAccessAudit(c.env.DB, {
    browserId,
    browserName: browser.name,
    action: 'assign',
    actorUserId: actor.sub,
    actorUsername: actor.username,
    fromUserId,
    fromUsername: browser.owner_username,
    toUserId: target.id,
    toUsername: target.username,
    details: { via: 'admin' },
  })

  requestLog(c).info(LOG_EVENTS.browserOwnerAssign, 'browser owner assigned', {
    browserId,
    fromUserId,
    toUserId: target.id,
  })
  return c.json({ ok: true, ownerUserId: target.id, ownerUsername: target.username })
})
