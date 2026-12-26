import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { BrowserExtensionSummary, PresignedObject } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { requestLog } from '../lib/request-log.js'
import { resolveAccountForBrowser } from '../lib/cloudflare-accounts.js'
import { presignKey } from '../lib/r2-presign.js'
import {
  ExtensionPolicyError,
  isExtensionAllowed,
  resolveExtensionPolicy,
  type ExtensionPolicyEnv,
} from '../lib/extension-policy.js'
import {
  ExtensionNormalizeError,
  EXTENSION_MAX_ZIP_BYTES,
  isSha256Hex,
  normalizeExtensionPackage,
  type NormalizeResult,
} from '../lib/browser-extension-normalize.js'
import {
  deleteBrowserExtension,
  extensionObjectKey,
  extensionStagingKey,
  findBrowserExtensionBySha,
  findReusableExtensionKey,
  findReusableExtensionKeyByName,
  getBrowserExtension,
  insertBrowserExtensionReplacingName,
  listBrowserExtensions,
} from '../lib/browser-extensions.js'
import { apiError } from '../lib/http.js'
import { configEncryptionKey } from '../lib/env.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const browserExtensionsRouter = new Hono<AppEnv>()

function guardAccess(capability: 'use' | 'manage'): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const browserId = c.req.param('id')
    if (!browserId)
      return apiError(c, 404, 'browser_not_found', 'Browser not found')
    const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, capability)
    if (!guard.ok)
      return c.json(guard.body, guard.status)
    await next()
  }
}

// ADR-020：列表与下载凭证走「使用」权限；登记与删除走「管理」权限。
for (const path of [
  '/:id/extensions/download-credentials',
  '/:id/extensions/content/:sha256',
]) {
  browserExtensionsRouter.use(path, guardAccess('use'))
}
for (const path of [
  '/:id/extensions/upload-credentials',
  '/:id/extensions/staging/:originalSha256',
  '/:id/extensions/commit',
]) {
  browserExtensionsRouter.use(path, guardAccess('manage'))
}

browserExtensionsRouter.get('/:id/extensions', async (c) => {
  const browserId = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)
  const extensions = await listBrowserExtensions(c.env.DB, browserId)
  return c.json({ extensions })
})

interface UploadCredentialsRequest {
  originalSha256?: unknown
  sizeBytes?: unknown
}

browserExtensionsRouter.post('/:id/extensions/upload-credentials', async (c) => {
  const browserId = c.req.param('id')
  let body: UploadCredentialsRequest
  try {
    body = await c.req.json<UploadCredentialsRequest>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const originalSha256 = body.originalSha256
  if (!isSha256Hex(originalSha256))
    return apiError(c, 400, 'bad_request', 'originalSha256 must be 64-hex')
  const sizeBytes = typeof body.sizeBytes === 'number' ? body.sizeBytes : 0
  if (sizeBytes <= 0 || sizeBytes > EXTENSION_MAX_ZIP_BYTES)
    return apiError(c, 400, 'bad_request', `sizeBytes must be in (0, ${EXTENSION_MAX_ZIP_BYTES}]`)

  const account = await resolveAccountForBrowser(c.env.DB, browserId, configEncryptionKey(c.env))
  if (!account)
    return c.json({ error: 'No Cloudflare account configured' }, 503)

  const stagingKey = extensionStagingKey(browserId, originalSha256)
  if (account.use_worker_proxy === 1)
    return c.json({ mode: 'worker_proxy', stagingKey })

  try {
    const staging = await presignKey(account, stagingKey, 'PUT', 'application/zip')
    return c.json({ mode: 'presigned', staging })
  }
  catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 503)
  }
})

/** worker_proxy 模式下的 staging PUT（presigned 模式不走这里）。 */
browserExtensionsRouter.put('/:id/extensions/staging/:originalSha256', async (c) => {
  const browserId = c.req.param('id')
  const originalSha256 = c.req.param('originalSha256')
  if (!isSha256Hex(originalSha256))
    return apiError(c, 400, 'bad_request', 'originalSha256 must be 64-hex')

  const data = await c.req.arrayBuffer()
  if (data.byteLength === 0 || data.byteLength > EXTENSION_MAX_ZIP_BYTES)
    return apiError(c, 400, 'bad_request', 'zip body size invalid')

  await c.env.BROWSERS_BUCKET.put(extensionStagingKey(browserId, originalSha256), data, {
    httpMetadata: { contentType: 'application/zip' },
  })
  return c.json({ ok: true })
})

interface CommitExtensionRequest {
  originalSha256?: unknown
}

browserExtensionsRouter.post('/:id/extensions/commit', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  let body: CommitExtensionRequest
  try {
    body = await c.req.json<CommitExtensionRequest>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  if (!isSha256Hex(body.originalSha256))
    return apiError(c, 400, 'bad_request', 'originalSha256 must be 64-hex')
  const originalSha256 = body.originalSha256

  // 先 head() 检查大小，超限的 staging（预签名 PUT 不受服务端限制）不读入内存
  const stagingKey = extensionStagingKey(browserId, originalSha256)
  const stagingHead = await c.env.BROWSERS_BUCKET.head(stagingKey)
  if (!stagingHead)
    return apiError(c, 404, 'staging_missing', 'Staging object not found')
  if (stagingHead.size <= 0 || stagingHead.size > EXTENSION_MAX_ZIP_BYTES) {
    await c.env.BROWSERS_BUCKET.delete(stagingKey)
    return apiError(c, 400, 'extension_invalid', `Extension package must be in (0, ${EXTENSION_MAX_ZIP_BYTES}] bytes`)
  }
  const stagingObj = await c.env.BROWSERS_BUCKET.get(stagingKey)
  if (!stagingObj)
    return apiError(c, 404, 'staging_missing', 'Staging object not found')
  const zipBytes = new Uint8Array(await stagingObj.arrayBuffer())

  let normalized: NormalizeResult
  try {
    normalized = await normalizeExtensionPackage({
      zipBytes,
      // 同名升级优先复用 key（保持 Chromium ID 稳定），其次按原始包哈希
      findExistingKeyByName: name => findReusableExtensionKeyByName(c.env.DB, browserId, name),
      findExistingKey: sha => findReusableExtensionKey(c.env.DB, sha),
    })
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = err instanceof ExtensionNormalizeError ? 400 : 500
    if (err instanceof ExtensionNormalizeError)
      await c.env.BROWSERS_BUCKET.delete(extensionStagingKey(browserId, originalSha256))
    return apiError(c, status, 'extension_invalid', message)
  }

  // ADR-020 trust v1：策略检查必须在写 final 对象/登记之前完成。
  let policy
  try {
    policy = resolveExtensionPolicy(c.env as unknown as ExtensionPolicyEnv)
  }
  catch (err) {
    await c.env.BROWSERS_BUCKET.delete(extensionStagingKey(browserId, originalSha256))
    requestLog(c).warn(LOG_EVENTS.browserExtensionDeny, 'extension policy invalid', {
      browserId,
      message: err instanceof ExtensionPolicyError ? err.message : String(err),
    })
    return apiError(c, 503, 'extension_policy_invalid', 'Extension policy is invalid')
  }
  if (!isExtensionAllowed(policy, normalized)) {
    await c.env.BROWSERS_BUCKET.delete(extensionStagingKey(browserId, originalSha256))
    requestLog(c).warn(LOG_EVENTS.browserExtensionDeny, 'extension upload denied by policy', {
      browserId,
      name: normalized.name,
      sha256: normalized.sha256,
      policyMode: policy.mode,
    })
    return apiError(c, 403, 'extension_not_allowlisted', 'Extension is not allowlisted')
  }

  // 幂等：同 browser + 同规范化包直接返回既有行
  const existing = await findBrowserExtensionBySha(c.env.DB, browserId, normalized.sha256)
  if (existing) {
    await c.env.BROWSERS_BUCKET.delete(extensionStagingKey(browserId, originalSha256))
    return c.json({ extension: existing, deduplicated: true })
  }

  // 内容寻址共享：final 对象可能已被其他 Browser 写过；MiB 级包 get 判存可接受
  const finalKey = extensionObjectKey(normalized.sha256)
  const finalObj = await c.env.BROWSERS_BUCKET.get(finalKey)
  if (!finalObj) {
    await c.env.BROWSERS_BUCKET.put(finalKey, normalized.bytes, {
      httpMetadata: { contentType: 'application/zip' },
    })
  }
  await c.env.BROWSERS_BUCKET.delete(extensionStagingKey(browserId, originalSha256))

  let extension: BrowserExtensionSummary
  try {
    extension = await insertBrowserExtensionReplacingName(c.env.DB, {
      id: crypto.randomUUID(),
      browserId,
      name: normalized.name,
      version: normalized.version,
      sha256: normalized.sha256,
      originalSha256: normalized.originalSha256,
      publicKeyB64: normalized.publicKeyB64,
      chromiumExtensionId: normalized.chromiumExtensionId,
      sizeBytes: normalized.sizeBytes,
      createdByUserId: actor.sub,
      permissions: normalized.permissions,
      optionalPermissions: normalized.optionalPermissions,
      hostPermissions: normalized.hostPermissions,
      contentScriptMatches: normalized.contentScriptMatches,
      riskFlags: normalized.riskFlags,
    })
  }
  catch (err) {
    // (browser_id, sha256) 并发唯一冲突：读回胜出者
    const race = await findBrowserExtensionBySha(c.env.DB, browserId, normalized.sha256)
    if (race)
      return c.json({ extension: race, deduplicated: true })
    throw err
  }

  requestLog(c).info(LOG_EVENTS.browserExtensionUpload, 'browser extension uploaded', {
    browserId,
    extensionId: extension.id,
    sha256: extension.sha256,
    chromiumExtensionId: extension.chromiumExtensionId,
    sizeBytes: extension.sizeBytes,
  })
  return c.json({ extension }, 201)
})

interface DownloadCredentialsRequest {
  sha256s?: unknown
}

browserExtensionsRouter.post('/:id/extensions/download-credentials', async (c) => {
  const browserId = c.req.param('id')
  let body: DownloadCredentialsRequest
  try {
    body = await c.req.json<DownloadCredentialsRequest>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const sha256s = Array.isArray(body.sha256s)
    ? body.sha256s.filter((s): s is string => typeof s === 'string' && isSha256Hex(s))
    : []
  if (sha256s.length === 0)
    return c.json({ objects: {} })

  // 只允许下载该 Browser 已登记的包（内容寻址键但访问面按 browser）
  const allowed = new Set((await listBrowserExtensions(c.env.DB, browserId)).map(e => e.sha256))
  const account = await resolveAccountForBrowser(c.env.DB, browserId, configEncryptionKey(c.env))
  if (!account)
    return c.json({ error: 'No Cloudflare account configured' }, 503)

  const objects: Record<string, PresignedObject> = {}
  if (account.use_worker_proxy === 1) {
    for (const sha of sha256s) {
      if (allowed.has(sha))
        objects[sha] = { key: extensionObjectKey(sha), method: 'GET', url: '', expiresAt: '' }
    }
    return c.json({ mode: 'worker_proxy', objects })
  }

  for (const sha of sha256s) {
    if (!allowed.has(sha))
      continue
    objects[sha] = await presignKey(account, extensionObjectKey(sha), 'GET')
  }
  return c.json({ mode: 'presigned', objects })
})

/** worker_proxy 模式的包内容读取。 */
browserExtensionsRouter.get('/:id/extensions/content/:sha256', async (c) => {
  const browserId = c.req.param('id')
  const sha256 = c.req.param('sha256')
  if (!isSha256Hex(sha256))
    return apiError(c, 400, 'bad_request', 'sha256 must be 64-hex')

  const allowed = new Set((await listBrowserExtensions(c.env.DB, browserId)).map(e => e.sha256))
  if (!allowed.has(sha256))
    return c.json({ error: 'Not found' }, 404)

  const obj = await c.env.BROWSERS_BUCKET.get(extensionObjectKey(sha256))
  if (!obj)
    return c.json({ error: 'Not found' }, 404)
  return new Response(obj.body, { headers: { 'content-type': 'application/zip' } })
})

browserExtensionsRouter.delete('/:id/extensions/:extensionId', async (c) => {
  const browserId = c.req.param('id')
  const extensionId = c.req.param('extensionId')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'manage')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const existing = await getBrowserExtension(c.env.DB, browserId, extensionId)
  if (!existing)
    return c.json({ error: 'Extension not found' }, 404)

  await deleteBrowserExtension(c.env.DB, browserId, extensionId)
  requestLog(c).info(LOG_EVENTS.browserExtensionDelete, 'browser extension deleted', {
    browserId,
    extensionId,
    sha256: existing.sha256,
  })
  return c.json({ ok: true })
})
