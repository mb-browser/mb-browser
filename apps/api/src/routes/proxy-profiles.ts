import { Hono } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { ProxyProfileGrantResult, ProxyProfileInput, ProxyProfileUpdateInput } from '@mb-browser/shared'
import { requestLog } from '../lib/request-log.js'
import {
  createProxyProfile,
  deleteProxyProfile,
  grantProxyProfile,
  listProxyProfileGrants,
  listProxyProfiles,
  listProxyProfilesForUser,
  proxyProfileExists,
  ProxyProfileValidationError,
  readProxyProfileConfig,
  revokeProxyProfileGrant,
  updateProxyProfile,
} from '../lib/proxy-profiles.js'
import { getUserById } from '../lib/users.js'
import { apiError } from '../lib/http.js'
import { assertTrialFeature, TrialLimitError } from '../lib/trial.js'
import { configEncryptionKey } from '../lib/env.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

/**
 * ADR-021 §6（已修订）：档案默认只有 Admin 可见；Admin 把档案分配给用户后，
 * 该用户的列表才包含它，也才能把它绑到自己可管理的 Browser（绑定校验在 browser-config）。
 * 增删改与分配仅 Admin。
 */
export const proxyProfilesRouter = new Hono<AppEnv>()

function requireAdmin(c: { get: (key: 'authUser') => AppEnv['Variables']['authUser'] }): boolean {
  const user = c.get('authUser')
  return Boolean(user && user.role === 'admin')
}

proxyProfilesRouter.get('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return apiError(c, 401, 'unauthorized', 'Unauthorized')
  const profiles = actor.role === 'admin'
    ? await listProxyProfiles(c.env.DB)
    : await listProxyProfilesForUser(c.env.DB, actor.sub)
  return c.json(profiles)
})

proxyProfilesRouter.get('/:id/grants', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  const id = c.req.param('id')
  if (!await proxyProfileExists(c.env.DB, id))
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  return c.json(await listProxyProfileGrants(c.env.DB, id))
})

/** 幂等：重复分配返回已有记录。 */
proxyProfilesRouter.put('/:id/grants/:userId', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  const actor = c.get('authUser')!
  const id = c.req.param('id')
  const userId = c.req.param('userId')
  if (!await proxyProfileExists(c.env.DB, id))
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  const target = await getUserById(c.env.DB, userId)
  if (!target)
    return apiError(c, 404, 'user_not_found', 'User not found')
  // 管理员本来就能看到并绑定全部档案；给他们留一条分配，降级为普通用户后会意外带着权限
  if (target.role === 'admin')
    return apiError(c, 400, 'invalid_target', 'Administrators already have access to every proxy profile')
  // ADR-023：试用账号默认不能使用代理档案，分配给它也用不上，直接拒绝让 Admin 看到原因
  try {
    await assertTrialFeature(c.env.DB, target.id, 'proxy_profiles')
  }
  catch (err) {
    if (err instanceof TrialLimitError)
      return apiError(c, 403, err.code, err.message, err.details)
    throw err
  }

  const { grant, created } = await grantProxyProfile(c.env.DB, id, userId, actor.sub)
  requestLog(c).info(LOG_EVENTS.proxyProfileGrant, 'proxy profile granted', { profileId: id, targetUserId: userId, created })
  const result: ProxyProfileGrantResult = { ok: true, grant }
  return c.json(result)
})

proxyProfilesRouter.delete('/:id/grants/:userId', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  const id = c.req.param('id')
  const userId = c.req.param('userId')
  const removed = await revokeProxyProfileGrant(c.env.DB, id, userId)
  requestLog(c).info(LOG_EVENTS.proxyProfileRevoke, 'proxy profile grant revoked', { profileId: id, targetUserId: userId, removed })
  return c.json({ ok: true, removed })
})

/** 管理端编辑用：解密完整配置（仅 Admin；响应体不得落地日志）。 */
proxyProfilesRouter.get('/:id', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  const id = c.req.param('id')
  const profile = await readProxyProfileConfig(c.env.DB, id, configEncryptionKey(c.env))
  if (!profile)
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  return c.json({ id, name: profile.name, kind: profile.kind, config: profile.config })
})

proxyProfilesRouter.post('/', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  const actor = c.get('authUser')!
  let body: ProxyProfileInput
  try {
    body = await c.req.json<ProxyProfileInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }
  try {
    const profile = await createProxyProfile(c.env.DB, body, actor, configEncryptionKey(c.env))
    requestLog(c).info(LOG_EVENTS.proxyProfileCreate, 'proxy profile created', {
      profileId: profile.id,
      kind: profile.kind,
    })
    return c.json(profile, 201)
  }
  catch (err) {
    if (err instanceof ProxyProfileValidationError)
      return apiError(c, 400, 'proxy_profile_invalid', err.message)
    throw err
  }
})

proxyProfilesRouter.put('/:id', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  let body: ProxyProfileUpdateInput
  try {
    body = await c.req.json<ProxyProfileUpdateInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }
  try {
    const profile = await updateProxyProfile(c.env.DB, c.req.param('id'), body, configEncryptionKey(c.env))
    if (!profile)
      return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
    requestLog(c).info(LOG_EVENTS.proxyProfileUpdate, 'proxy profile updated', {
      profileId: profile.id,
    })
    return c.json(profile)
  }
  catch (err) {
    if (err instanceof ProxyProfileValidationError)
      return apiError(c, 400, 'proxy_profile_invalid', err.message)
    throw err
  }
})

proxyProfilesRouter.delete('/:id', async (c) => {
  if (!requireAdmin(c))
    return apiError(c, 403, 'forbidden', 'Forbidden')
  const id = c.req.param('id')
  const removed = await deleteProxyProfile(c.env.DB, id)
  if (!removed)
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  requestLog(c).info(LOG_EVENTS.proxyProfileDelete, 'proxy profile deleted', { profileId: id })
  return c.json({ ok: true })
})