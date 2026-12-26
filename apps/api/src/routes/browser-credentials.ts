import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import {
  BROWSER_DATA_OBJECT_NAMES,
  isBrowserDataObjectName,
  isBundleStagingObjectName,
  isStorageStateStagingObjectName,
  isUploadableObjectName,
} from '@mb-browser/shared'
import type {
  BrowserDataObjectName,
  BrowserManifest,
  StorageCredentialsResponse,
  SyncCompleteInput,
  UploadCredentialsRequest,
  UploadableObjectName,
} from '@mb-browser/shared'
import { resolveAccountForBrowser } from '../lib/cloudflare-accounts.js'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { presignObjects } from '../lib/r2-presign.js'
import { insertSyncLog } from '../lib/sync-log.js'
import { bundleKey, manifestKey, storageStateKey } from '../lib/sync-keys.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { configEncryptionKey } from '../lib/env.js'
import { ensureSyncLockHolder, isSyncLockHolder } from '../lib/sync-lock-holder.js'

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

/** objects 必须是白名单内对象名组成的非空数组；否则返回 null 由调用方报 400。 */
function parseObjectNames(body: Partial<UploadCredentialsRequest> | null): BrowserDataObjectName[] | null {
  const objects: unknown = body?.objects
  if (!Array.isArray(objects) || objects.length === 0 || objects.length > BROWSER_DATA_OBJECT_NAMES.length)
    return null
  if (!objects.every(isBrowserDataObjectName))
    return null
  return objects
}

/** 上传凭证额外允许一个 `bundle-staging/<uuid>.tar.gz` 与一个 `storage-state-staging/<uuid>.json`。 */
function parseUploadObjectNames(body: Partial<UploadCredentialsRequest> | null): UploadableObjectName[] | null {
  const objects: unknown = body?.objects
  if (!Array.isArray(objects) || objects.length === 0 || objects.length > BROWSER_DATA_OBJECT_NAMES.length + 2)
    return null
  if (!objects.every(isUploadableObjectName) || new Set(objects).size !== objects.length)
    return null
  if (objects.filter(isBundleStagingObjectName).length > 1 || objects.filter(isStorageStateStagingObjectName).length > 1)
    return null
  // 正式 bundle 只由服务端写入，不再签发它的上传 URL
  if (objects.includes('bundle.tar.gz'))
    return null
  return objects
}

/** 写随版本暂存对象（bundle / storage-state）的凭证要求持锁（可隐式获取）；正式 storage-state 要求严格持锁，见下方。 */
function touchesStaging(objects: readonly string[]): boolean {
  return objects.some(name => isBundleStagingObjectName(name) || isStorageStateStagingObjectName(name))
}

export const browserCredentialsRouter = new Hono<AppEnv>()

// ADR-018：存储凭证随「使用」权限授予。
const guardUse: MiddlewareHandler<AppEnv> = async (c, next) => {
  const browserId = c.req.param('id')
  if (!browserId)
    return apiError(c, 404, 'browser_not_found', 'Browser not found')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  await next()
}
for (const path of ['/:id/upload-credentials', '/:id/download-credentials', '/:id/sync-complete'])
  browserCredentialsRouter.use(path, guardUse)

browserCredentialsRouter.post('/:id/upload-credentials', async (c) => {
  const browserId = c.req.param('id')
  const objects = parseUploadObjectNames(await parseJsonObject<Partial<UploadCredentialsRequest>>(c))
  if (!objects)
    return apiError(c, 400, 'invalid_body', 'objects must be a non-empty array of allowed object names')

  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  if (touchesStaging(objects) && !await ensureSyncLockHolder(c.env.DB, browserId, c.req.header('X-Instance-Id'), c.get('authUser')?.sub))
    return apiError(c, 409, 'lock_not_held', 'Sync lock is not held by this instance')
  // 正式 storage-state 的直传凭证与 PUT storage-state 同样只签给当前持锁者（不隐式获取）
  if (objects.includes('storage-state.json') && !await isSyncLockHolder(c.env.DB, browserId, c.req.header('X-Instance-Id'), c.get('authUser')?.sub))
    return apiError(c, 409, 'lock_not_held', 'Sync lock is not held by this instance')

  const account = await resolveAccountForBrowser(c.env.DB, browserId, configEncryptionKey(c.env))
  if (!account)
    return c.json({ error: 'No Cloudflare account configured' }, 503)

  if (account.use_worker_proxy === 1) {
    const response: StorageCredentialsResponse = {
      mode: 'worker_proxy',
      accountId: account.account_id,
      bucket: account.r2_bucket,
      r2Prefix: account.r2_prefix,
      objects: {},
    }
    return c.json(response)
  }

  try {
    const signed = await presignObjects(account, browserId, objects, 'PUT')
    const response: StorageCredentialsResponse = {
      mode: 'presigned',
      accountId: account.account_id,
      bucket: account.r2_bucket,
      r2Prefix: account.r2_prefix,
      objects: signed,
    }
    return c.json(response)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to presign upload URLs'
    return c.json({ error: message }, 500)
  }
})

browserCredentialsRouter.post('/:id/download-credentials', async (c) => {
  const browserId = c.req.param('id')
  const objects = parseObjectNames(await parseJsonObject<Partial<UploadCredentialsRequest>>(c))
  if (!objects)
    return apiError(c, 400, 'invalid_body', 'objects must be a non-empty array of allowed object names')

  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  const account = await resolveAccountForBrowser(c.env.DB, browserId, configEncryptionKey(c.env))
  if (!account)
    return c.json({ error: 'No Cloudflare account configured' }, 503)

  if (account.use_worker_proxy === 1) {
    const response: StorageCredentialsResponse = {
      mode: 'worker_proxy',
      accountId: account.account_id,
      bucket: account.r2_bucket,
      r2Prefix: account.r2_prefix,
      objects: {},
    }
    return c.json(response)
  }

  try {
    const signed = await presignObjects(account, browserId, objects, 'GET')
    const response: StorageCredentialsResponse = {
      mode: 'presigned',
      accountId: account.account_id,
      bucket: account.r2_bucket,
      r2Prefix: account.r2_prefix,
      objects: signed,
    }
    return c.json(response)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to presign download URLs'
    return c.json({ error: message }, 500)
  }
})

/**
 * 直连模式下客户端把 storage-state 传到 R2 之后的登记。
 * 不再接受 `bundle.tar.gz`——正式 bundle 只由服务端写入，登记它没有意义。
 */
browserCredentialsRouter.post('/:id/sync-complete', async (c) => {
  const browserId = c.req.param('id')
  const body = await parseJsonObject<Partial<SyncCompleteInput>>(c)
  const uploaded: unknown = body?.uploaded
  if (!Array.isArray(uploaded) || uploaded.length === 0 || !uploaded.every(isBrowserDataObjectName) || uploaded.includes('bundle.tar.gz'))
    return apiError(c, 400, 'invalid_body', 'uploaded must list storage-state.json and/or manifest.json')
  const now = new Date().toISOString()
  const instanceId = c.req.header('X-Instance-Id') ?? 'unknown'

  const browser = await c.env.DB.prepare('SELECT id FROM browsers WHERE id = ?').bind(browserId).first()
  if (!browser)
    return c.json({ error: 'Browser not found' }, 404)

  const existing = await c.env.BROWSERS_BUCKET.get(manifestKey(browserId))
  const manifest: BrowserManifest = existing
    ? await existing.json() as BrowserManifest
    : {
        browserId,
        bundleKey: bundleKey(browserId),
        storageStateKey: storageStateKey(browserId),
        bundleSize: null,
        bundleUpdatedAt: null,
        storageStateUpdatedAt: null,
        updatedAt: now,
      }

  if (uploaded.includes('storage-state.json'))
    manifest.storageStateUpdatedAt = now
  manifest.updatedAt = now

  await c.env.BROWSERS_BUCKET.put(manifestKey(browserId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  })

  // 与 worker_proxy 模式的 PUT storage-state 记同样的 detail（同步成功分界不认它）
  c.executionCtx.waitUntil(
    logSyncAction(c.env.DB, browserId, instanceId, 'upload', uploaded.map(name => name === 'storage-state.json' ? 'storage-state' : name).join(',')),
  )

  return c.json({ ok: true, manifest })
})
