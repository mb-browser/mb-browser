import { Hono } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { ProxyProfileGrantResult, ProxyProfileInput, ProxyProfileUpdateInput } from '@mb-browser/shared'
import { requestLog } from '../lib/request-log.js'
import {
  countPrivateProxyProfiles,
  createProxyProfile,
  deleteProxyProfile,
  getProxyProfileOwner,
  MAX_PRIVATE_PROXY_PROFILES,
  grantProxyProfile,
  listProxyProfileGrants,
  listProxyProfiles,
  listProxyProfilesForUser,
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
 * ADR-021 §6（已修订）：
 * - 团队档案（owner 为空）：Admin 增删改；分配给用户后，该用户的列表才包含它，也才能把它绑到自己可管理的 Browser。
 * - 私有档案（owner 为某用户）：用户自己建，只有本人与 Admin 能看到、编辑、删除、绑定；不参与分配。
 * 绑定校验在 browser-config。
 */
export const proxyProfilesRouter = new Hono<AppEnv>()

type Ctx = { get: (key: 'authUser') => AppEnv['Variables']['authUser'] }

function requireAdmin(c: Ctx): boolean {
  const user = c.get('authUser')
  return Boolean(user && user.role === 'admin')
}

/**
 * 编辑 / 删除 / 读详情的权限：Admin 任意档案；用户只能动自己的私有档案。
 * 对非 admin，不存在与无权返回同一个 404，不透露档案 id 是否存在。
 */
async function resolveManageable(c: Ctx & { env: Env }, id: string): Promise<'ok' | 'not_found'> {
  const actor = c.get('authUser')
  if (!actor)
    return 'not_found'
  const owner = await getProxyProfileOwner(c.env.DB, id)
  if (!owner)
    return 'not_found'
  if (actor.role === 'admin' || owner.ownerUserId === actor.sub)
    return 'ok'
  return 'not_found'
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
  if (!await getProxyProfileOwner(c.env.DB, id))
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
  const owner = await getProxyProfileOwner(c.env.DB, id)
  if (!owner)
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  // 私有档案只属于建它的人；要给别人用，应由 Admin 另建团队档案
  if (owner.ownerUserId)
    return apiError(c, 400, 'proxy_profile_private', 'Private proxy profiles cannot be granted to other users')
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

/** 编辑用：解密完整配置（Admin，或私有档案的本人；响应体不得落地日志）。 */
proxyProfilesRouter.get('/:id', async (c) => {
  const id = c.req.param('id')
  if (await resolveManageable(c, id) !== 'ok')
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  const profile = await readProxyProfileConfig(c.env.DB, id, configEncryptionKey(c.env))
  if (!profile)
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  return c.json({ id, name: profile.name, kind: profile.kind, config: profile.config })
})

/**
 * `scope` 缺省时 admin 建团队档案、其他用户建私有档案；admin 也可以显式建自己的私有档案（Desktop 入口）。
 * 私有档案受试用开关与每人上限约束。
 */
proxyProfilesRouter.post('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return apiError(c, 401, 'unauthorized', 'Unauthorized')
  const isAdmin = actor.role === 'admin'
  let body: ProxyProfileInput
  try {
    body = await c.req.json<ProxyProfileInput>()
  }
  catch {
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  }
  const scope = body?.scope ?? (isAdmin ? 'team' : 'private')
  if (scope !== 'team' && scope !== 'private')
    return apiError(c, 400, 'proxy_profile_invalid', 'scope must be team or private')
  if (scope === 'team' && !isAdmin)
    return apiError(c, 403, 'forbidden', 'Only administrators can create team proxy profiles')
  const isPrivate = scope === 'private'
  if (isPrivate) {
    try {
      await assertTrialFeature(c.env.DB, actor.sub, 'proxy_profiles')
    }
    catch (err) {
      if (err instanceof TrialLimitError)
        return apiError(c, 403, err.code, err.message, err.details)
      throw err
    }
    if (await countPrivateProxyProfiles(c.env.DB, actor.sub) >= MAX_PRIVATE_PROXY_PROFILES)
      return apiError(c, 409, 'proxy_profile_limit', `At most ${MAX_PRIVATE_PROXY_PROFILES} private proxy profiles per user`, { limit: MAX_PRIVATE_PROXY_PROFILES })
  }
  try {
    const profile = await createProxyProfile(c.env.DB, body, actor, configEncryptionKey(c.env), isPrivate ? actor.sub : null)
    requestLog(c).info(LOG_EVENTS.proxyProfileCreate, 'proxy profile created', {
      profileId: profile.id,
      kind: profile.kind,
      private: isPrivate,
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
  if (await resolveManageable(c, c.req.param('id')) !== 'ok')
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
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
  const id = c.req.param('id')
  if (await resolveManageable(c, id) !== 'ok')
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  const removed = await deleteProxyProfile(c.env.DB, id)
  if (!removed)
    return apiError(c, 404, 'proxy_profile_not_found', 'Proxy profile not found')
  requestLog(c).info(LOG_EVENTS.proxyProfileDelete, 'proxy profile deleted', { profileId: id })
  return c.json({ ok: true })
})