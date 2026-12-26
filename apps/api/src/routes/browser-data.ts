import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { BrowserManifest } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { insertSyncLog } from '../lib/sync-log.js'
import { bundleKey, manifestKey, storageStateKey } from '../lib/sync-keys.js'
import { apiError } from '../lib/http.js'
import { markStorageStateUpdated } from '../lib/bundle-staging.js'
import { isSyncLockHolder } from '../lib/sync-lock-holder.js'

/** bundle 下载响应里携带其同步版本的头（R2 S3 接口对 customMetadata.syncVersion 的命名）。 */
export const BUNDLE_SYNC_VERSION_HEADER = 'x-amz-meta-syncversion'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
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

export const browserDataRouter = new Hono<AppEnv>()

// ADR-018：同步数据读写随「使用」权限授予（含共享池 / 分享给我）。
// 注意：不要用 '/:id/*' —— Hono 的 * 会匹配零段，导致 POST /batch 被当成 id=batch。
const guardUse: MiddlewareHandler<AppEnv> = async (c, next) => {
  const browserId = c.req.param('id')
  if (!browserId)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  await next()
}
for (const path of ['/:id/storage-state', '/:id/manifest', '/:id/bundle'])
  browserDataRouter.use(path, guardUse)

browserDataRouter.get('/:id/storage-state', async (c) => {
  const browserId = c.req.param('id')
  const obj = await c.env.BROWSERS_BUCKET.get(storageStateKey(browserId))
  if (!obj)
    return c.json({ error: 'Storage state not found' }, 404)
  const data = await obj.json()
  return c.json(data)
})

browserDataRouter.put('/:id/storage-state', async (c) => {
  const browserId = c.req.param('id')
  // 正式 storage-state 只能由当前持锁者直接写（运行期间的周期抓取）。
  // 持锁期间没有别人能推版本，云端的 profile 与 storage-state 因此属于同一个会话；
  // 丢锁后（别人已接管）的写入被拒。不走隐式获取：丢锁后的写入正是要挡住的情形。
  if (!await isSyncLockHolder(c.env.DB, browserId, c.req.header('X-Instance-Id'), c.get('authUser')?.sub))
    return apiError(c, 409, 'lock_not_held', 'Sync lock is not held by this instance')
  const body = await c.req.text()
  const now = new Date().toISOString()

  await c.env.BROWSERS_BUCKET.put(storageStateKey(browserId), body, {
    httpMetadata: { contentType: 'application/json' },
  })
  await markStorageStateUpdated(c.env.BROWSERS_BUCKET, browserId, now)

  const instanceId = c.req.header('X-Instance-Id') ?? 'unknown'
  c.executionCtx.waitUntil(logSyncAction(c.env.DB, browserId, instanceId, 'upload', 'storage-state'))

  return c.json({ ok: true })
})

browserDataRouter.get('/:id/manifest', async (c) => {
  const browserId = c.req.param('id')
  const obj = await c.env.BROWSERS_BUCKET.get(manifestKey(browserId))
  if (!obj)
    return c.json({ error: 'Manifest not found' }, 404)
  const manifest = await obj.json()
  return c.json(manifest)
})

browserDataRouter.put('/:id/manifest', async (c) => {
  const browserId = c.req.param('id')
  const partial = await c.req.json<Partial<BrowserManifest>>()
  const now = new Date().toISOString()

  const existing = await c.env.BROWSERS_BUCKET.get(manifestKey(browserId))
  const manifest: BrowserManifest = existing
    ? { ...(await existing.json() as BrowserManifest), ...partial, updatedAt: now }
    : {
        browserId,
        bundleKey: bundleKey(browserId),
        storageStateKey: storageStateKey(browserId),
        bundleSize: partial.bundleSize ?? null,
        bundleUpdatedAt: partial.bundleUpdatedAt ?? null,
        storageStateUpdatedAt: partial.storageStateUpdatedAt ?? null,
        updatedAt: now,
      }

  await c.env.BROWSERS_BUCKET.put(manifestKey(browserId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  })
  return c.json(manifest)
})

browserDataRouter.get('/:id/bundle', async (c) => {
  const browserId = c.req.param('id')
  const obj = await c.env.BROWSERS_BUCKET.get(bundleKey(browserId))
  if (!obj)
    return c.json({ error: 'Bundle not found' }, 404)

  const instanceId = c.req.header('X-Instance-Id') ?? 'unknown'
  c.executionCtx.waitUntil(logSyncAction(c.env.DB, browserId, instanceId, 'download', 'bundle'))

  const headers: Record<string, string> = {
    'Content-Type': 'application/gzip',
    'Content-Length': String(obj.size),
  }
  // bundle 对应的同步版本与内容在同一个响应里给出，客户端据此校验它就是 head。
  // 头名与直连（预签名 GET）时 R2 S3 接口返回 customMetadata 的名字一致，两种模式读同一个头
  const syncVersion = obj.customMetadata?.syncVersion
  if (syncVersion)
    headers[BUNDLE_SYNC_VERSION_HEADER] = syncVersion
  return new Response(obj.body, { headers })
})

/**
 * `PUT /:id/bundle` 与 `POST /:id/bundle` 已删除。正式 bundle 只由服务端写入
 * （提升 push 的暂存 / 物化 / 恢复 / 克隆），且都带 head 校验，见 replaceBundleIfHead。
 */
