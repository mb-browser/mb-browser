import { Hono } from 'hono'
import type { Context } from 'hono'
import type { StorageTargetInput } from '@mb-browser/shared'
import {
  deleteStorageTarget,
  getStorageTargetById,
  insertStorageTarget,
  isStorageUploadMode,
  isValidStorageEndpoint,
  isValidStoragePrefix,
  listStorageTargets,
  rowToPublic,
  updateStorageTarget,
  type StorageTargetRow,
} from '../lib/storage-targets.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { configEncryptionKey } from '../lib/env.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

const PREFIX_INVALID_MESSAGE = 'prefix may only contain letters, digits, ".", "_", "-" and "/", without empty, "." or ".." segments'

export const storageTargetsRouter = new Hono<AppEnv>()

storageTargetsRouter.use('*', adminOnlyMiddleware)

/**
 * 字段格式与 direct 模式的完整性。existing 为更新前的行：
 * - 未改动的旧 prefix 放行（表单每次都带上它，否则含旧前缀的目标连名称都改不了）；
 * - direct 模式要求合并后的 endpoint 与密钥齐全，否则客户端拿不到可用的预签名 URL。
 */
function validateInput(c: Context<AppEnv>, body: Partial<StorageTargetInput>, existing: StorageTargetRow | null): Response | null {
  if (body.prefix !== undefined && body.prefix !== null && !isValidStoragePrefix(body.prefix) && existing?.prefix !== body.prefix)
    return apiError(c, 400, 'storage_prefix_invalid', PREFIX_INVALID_MESSAGE)
  if (body.endpoint !== undefined && body.endpoint !== null && body.endpoint !== '' && !isValidStorageEndpoint(body.endpoint))
    return apiError(c, 400, 'storage_endpoint_invalid', 'endpoint must be an http(s) URL without query, fragment or credentials')
  if (body.uploadMode !== undefined && !isStorageUploadMode(body.uploadMode))
    return apiError(c, 400, 'invalid_body', 'uploadMode must be "direct" or "proxy"')

  const mode = body.uploadMode ?? existing?.upload_mode ?? 'proxy'
  // 本地目录存储：客户端直传的桶不是服务端读写的地方，同步必然失败
  if (mode === 'direct' && c.env.STORAGE_LOCAL)
    return apiError(c, 400, 'storage_direct_unsupported', 'This server stores objects in a local directory; direct upload is not available, use proxy')
  if (mode === 'direct') {
    const endpoint = body.endpoint !== undefined ? body.endpoint : existing?.endpoint
    const hasKey = body.accessKeyId !== undefined ? body.accessKeyId !== '' : (existing?.access_key_id ?? '') !== ''
    const hasSecret = body.secretAccessKey !== undefined ? body.secretAccessKey !== '' : (existing?.secret_access_key ?? '') !== ''
    if (!endpoint || !hasKey || !hasSecret)
      return apiError(c, 400, 'storage_direct_incomplete', 'direct upload mode requires endpoint, accessKeyId and secretAccessKey')
  }
  return null
}

storageTargetsRouter.get('/', async (c) => {
  return c.json(await listStorageTargets(c.env.DB))
})

storageTargetsRouter.post('/', async (c) => {
  const body = await parseJsonObject<StorageTargetInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  if (!body.name || !body.bucket)
    return apiError(c, 400, 'storage_target_required', 'name and bucket are required')
  const invalid = validateInput(c, body, null)
  if (invalid)
    return invalid
  const target = await insertStorageTarget(c.env.DB, body, configEncryptionKey(c.env))
  return c.json(target, 201)
})

storageTargetsRouter.get('/:id', async (c) => {
  const row = await getStorageTargetById(c.env.DB, c.req.param('id'))
  if (!row)
    return apiError(c, 404, 'storage_target_not_found', 'Storage target not found')
  return c.json(rowToPublic(row))
})

storageTargetsRouter.put('/:id', async (c) => {
  const body = await parseJsonObject<Partial<StorageTargetInput>>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  const existing = await getStorageTargetById(c.env.DB, c.req.param('id'))
  if (!existing)
    return apiError(c, 404, 'storage_target_not_found', 'Storage target not found')
  const invalid = validateInput(c, body, existing)
  if (invalid)
    return invalid
  const target = await updateStorageTarget(c.env.DB, existing.id, body, configEncryptionKey(c.env))
  if (!target)
    return apiError(c, 404, 'storage_target_not_found', 'Storage target not found')
  return c.json(target)
})

storageTargetsRouter.delete('/:id', async (c) => {
  const ok = await deleteStorageTarget(c.env.DB, c.req.param('id'))
  if (!ok)
    return apiError(c, 404, 'storage_target_not_found', 'Storage target not found')
  return c.json({ ok: true })
})
