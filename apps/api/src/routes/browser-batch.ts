import { Hono } from 'hono'
import {
  LOG_EVENTS,
  type BrowserBatchAction,
  type BrowserBatchItemResult,
  type BrowserBatchRequest,
  type BrowserBatchResponse,
} from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { hasActiveBrowserLock, recordBrowserAccessAudit, requireBrowserAccess } from '../lib/browser-access.js'
import { cloneBrowserFromSource } from '../lib/browser-clone.js'
import { getBrowserMetadata, updateBrowserMetadata } from '../lib/browser-metadata.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { requestLog } from '../lib/request-log.js'
import { purgeBrowserObjectsLogged } from '../lib/browser-purge.js'

type BatchMode = 'user' | 'admin'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

const MAX_BATCH = 100
/**
 * 克隆要在一次请求里串行复制整份 bundle，单次上限单独收紧
 * （其余动作只写 D1，仍用 MAX_BATCH）。
 */
export const MAX_BATCH_CLONE = 10

const USER_ACTIONS: readonly BrowserBatchAction[] = ['tag_add', 'tag_remove', 'group_set']
const ADMIN_ACTIONS: readonly BrowserBatchAction[] = ['tag_add', 'tag_remove', 'group_set', 'delete', 'clone']

export function createBrowserBatchRouter(mode: BatchMode) {
  const router = new Hono<AppEnv>()

  if (mode === 'admin')
    router.use('*', adminOnlyMiddleware)

  router.post('/batch', async (c) => {
    const actor = c.get('authUser')
    if (!actor)
      return apiError(c, 401, 'unauthorized', 'Unauthorized')

    const body = await parseJsonObject<BrowserBatchRequest>(c)
    if (!body)
      return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
    if (!Array.isArray(body.ids) || body.ids.length === 0)
      return apiError(c, 400, 'ids_required', 'ids is required')

    const ids = [...new Set(body.ids.filter(id => typeof id === 'string' && id.trim()))]
      .map(id => id.trim())
    if (ids.length === 0)
      return apiError(c, 400, 'ids_required', 'ids is required')
    if (ids.length > MAX_BATCH)
      return apiError(c, 400, 'batch_too_large', `At most ${MAX_BATCH} browsers per batch`)

    const action = body.action as BrowserBatchAction
    const allowed = mode === 'admin' ? ADMIN_ACTIONS : USER_ACTIONS
    if (!allowed.includes(action))
      return apiError(c, 403, 'action_not_allowed', 'Action not allowed')

    if (action === 'clone' && ids.length > MAX_BATCH_CLONE)
      return apiError(c, 400, 'batch_too_large', `At most ${MAX_BATCH_CLONE} browsers per clone batch`)

    const payload = body.payload ?? {}
    if ((action === 'tag_add' || action === 'tag_remove')
      && (!Array.isArray(payload.tagIds) || payload.tagIds.length === 0)) {
      return apiError(c, 400, 'tag_ids_required', 'payload.tagIds is required')
    }
    if (action === 'group_set' && !('groupId' in payload))
      return apiError(c, 400, 'group_id_required', 'payload.groupId is required')

    const instanceId = c.req.header('X-Instance-Id')
    const client = mode === 'admin' ? 'admin' : 'desktop'
    const results: BrowserBatchItemResult[] = []

    for (const id of ids) {
      try {
        // ADR-018：标签/分组需要 manage（共享池仅 Admin）；其余按最小能力校验。
        const capability = action === 'tag_add' || action === 'tag_remove' || action === 'group_set'
          ? 'manage'
          : action === 'clone'
            ? 'clone'
            : action === 'delete'
              ? 'delete'
              : 'use'
        const guard = await requireBrowserAccess(c.env.DB, actor, id, capability)
        if (!guard.ok) {
          results.push({ id, ok: false, error: guard.body.error })
          continue
        }

        if (action === 'tag_add' || action === 'tag_remove') {
          const metadata = await getBrowserMetadata(c.env.DB, id)
          if (!metadata)
            throw new Error('Browser not found')

          const tagIds = new Set(metadata.tags.map(tag => tag.id))
          for (const tagId of payload.tagIds ?? []) {
            if (action === 'tag_add')
              tagIds.add(tagId)
            else
              tagIds.delete(tagId)
          }

          await updateBrowserMetadata(
            c.env.DB,
            id,
            { tagIds: [...tagIds], client },
            actor,
            { instanceId },
          )
        }
        else if (action === 'group_set') {
          await updateBrowserMetadata(
            c.env.DB,
            id,
            { groupId: payload.groupId ?? null, client },
            actor,
            { instanceId },
          )
        }
        else if (action === 'delete') {
          if (await hasActiveBrowserLock(c.env.DB, id))
            throw new Error('Browser is running; stop it first')
          const target = await c.env.DB.prepare(
            `SELECT b.name, b.owner_user_id, u.username AS owner_username
             FROM browsers b
             LEFT JOIN users u ON u.id = b.owner_user_id
             WHERE b.id = ?`,
          ).bind(id).first<{ name: string, owner_user_id: string | null, owner_username: string | null }>()
          if (!target)
            throw new Error('Browser not found')
          await recordBrowserAccessAudit(c.env.DB, {
            browserId: id,
            browserName: target.name,
            action: 'delete',
            actorUserId: actor.sub,
            actorUsername: actor.username,
            fromUserId: target.owner_user_id,
            fromUsername: target.owner_username,
            toUserId: null,
            toUsername: null,
            details: { via: 'batch' },
          })
          const result = await c.env.DB.prepare('DELETE FROM browsers WHERE id = ?').bind(id).run()
          if (result.meta.changes === 0)
            throw new Error('Browser not found')
          // 与单个删除一致，异步清理 R2
          c.executionCtx.waitUntil(purgeBrowserObjectsLogged(c.env.BROWSERS_BUCKET, id, requestLog(c)))
        }
        else if (action === 'clone') {
          const prefix = payload.namePrefix?.trim()
          await cloneBrowserFromSource(
            c.env.BROWSERS_BUCKET,
            c.env.DB,
            id,
            prefix ? { name: `${prefix} ${id.slice(0, 8)}` } : {},
            actor,
            c.env,
          )
        }

        results.push({ id, ok: true })
      }
      catch (err) {
        results.push({
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const failed = results.filter(item => !item.ok).length
    const response: BrowserBatchResponse = {
      ok: failed === 0,
      results,
      succeeded: results.length - failed,
      failed,
    }
    const log = requestLog(c)
    const logCtx = {
      action: body.action,
      total: results.length,
      succeeded: results.length - failed,
      failed,
    }
    if (failed === 0)
      log.info(LOG_EVENTS.browserBatch, 'batch finished', logCtx)
    else
      log.warn(LOG_EVENTS.browserBatch, 'batch finished with failures', logCtx)
    return c.json(response)
  })

  return router
}
