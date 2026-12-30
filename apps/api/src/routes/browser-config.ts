import { Hono } from 'hono'
import { LOG_EVENTS, type ProxyCredentialsReadPurpose, type UpdateBrowserConfigInput } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { requestLog } from '../lib/request-log.js'
import { recordBrowserAccessAudit } from '../lib/browser-audit.js'
import {
  decryptBrowserProxyPassword,
  getBrowserConfig,
  listBrowserConfigAudit,
  ProxyProfileNotGrantedError,
  updateBrowserConfig,
  type BrowserConfigRow,
} from '../lib/browser-config.js'
import { apiError } from '../lib/http.js'
import { assertTrialFeature, TrialLimitError } from '../lib/trial.js'
import { readProxyProfileForBrowser } from '../lib/proxy-profiles.js'
import { configEncryptionKey } from '../lib/env.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

/**
 * 每次向调用方返回明文代理凭据都记一条归属审计（Admin 全局操作日志可查）。
 * 在返回之前写、写失败即请求失败：宁可这次启动失败，也不发出一份查不到去向的凭据。
 * 只记是谁、哪个 Browser、哪个档案；凭据本身不进审计。
 */
async function auditProxyCredentialsRead(
  db: D1Database,
  actor: { sub: string, username: string },
  browserId: string,
  details: Record<string, unknown>,
): Promise<void> {
  const browser = await db.prepare('SELECT name FROM browsers WHERE id = ?').bind(browserId).first<{ name: string }>()
  await recordBrowserAccessAudit(db, {
    browserId,
    browserName: browser?.name ?? '',
    action: 'proxy_credentials_read',
    actorUserId: actor.sub,
    actorUsername: actor.username,
    details,
  })
}

export const browserConfigRouter = new Hono<AppEnv>()

browserConfigRouter.get('/:id/browser-config', async (c) => {
  const browserId = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const config = await getBrowserConfig(c.env.DB, browserId)
  if (!config)
    return c.json({ error: 'Browser not found' }, 404)
  return c.json(config)
})

// ADR-021：启动链读取绑定档案（含密钥）。仅 use 权限；响应体绝不写入日志。
// 不要求调用方被分配了该档案——有 use 权限就必须能拿到凭据才能启动；每次返回都写审计。
browserConfigRouter.get('/:id/proxy-profile', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const profile = await readProxyProfileForBrowser(c.env.DB, browserId, configEncryptionKey(c.env))
  if (!profile)
    return c.json({ error: 'No proxy profile bound' }, 404)
  // 用途只用于审计区分（启动 / 测试），不影响权限；未知值按 launch 记
  const purpose: ProxyCredentialsReadPurpose = c.req.query('purpose') === 'test' ? 'test' : 'launch'
  await auditProxyCredentialsRead(c.env.DB, actor!, browserId, {
    source: 'proxy_profile',
    purpose,
    profileId: profile.id,
    profileName: profile.name,
    accessRole: guard.access.role,
    instanceId: c.req.header('X-Instance-Id') ?? null,
  })
  return c.json(profile)
})

browserConfigRouter.put('/:id/browser-config', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'manage')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  let body: UpdateBrowserConfigInput
  try {
    body = await c.req.json<UpdateBrowserConfigInput>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  // ADR-023：试用账号默认不能自配代理（内联 proxy 或绑定代理档案，trial.allow_proxy_profiles）
  // 只拦「改成新的代理」：表单每次保存都带着当前值，已由 Admin 配好的代理不应挡住其它配置的保存
  const wantsServer = body.proxy != null && typeof body.proxy === 'object' && typeof body.proxy.server === 'string' && body.proxy.server
    ? body.proxy.server
    : null
  const wantsProfile = typeof body.proxyProfileId === 'string' && body.proxyProfileId ? body.proxyProfileId : null
  const current = wantsServer || wantsProfile
    ? await c.env.DB.prepare('SELECT proxy_server, proxy_profile_id FROM browsers WHERE id = ?')
      .bind(browserId)
      .first<{ proxy_server: string | null, proxy_profile_id: string | null }>()
    : null
  const setsProxy = (wantsServer !== null && wantsServer !== current?.proxy_server)
    || (wantsProfile !== null && wantsProfile !== current?.proxy_profile_id)
  if (setsProxy) {
    try {
      await assertTrialFeature(c.env.DB, actor.sub, 'proxy_profiles')
    }
    catch (err) {
      if (err instanceof TrialLimitError)
        return apiError(c, 403, err.code, err.message, err.details)
      throw err
    }
  }

  try {
    const config = await updateBrowserConfig(
      c.env.DB,
      browserId,
      body,
      actor,
      configEncryptionKey(c.env),
      { instanceId: c.req.header('X-Instance-Id') },
    )
    requestLog(c).info(LOG_EVENTS.browserConfigUpdate, 'browser config updated', {
      browserId,
      configVersion: config.configVersion,
    })
    return c.json(config)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (err instanceof ProxyProfileNotGrantedError)
      return apiError(c, 403, 'proxy_profile_not_granted', err.message)
    if (message === 'Browser not found')
      return c.json({ error: message }, 404)
    if (
      message.startsWith('Invalid geoMode')
      || message === 'Geo lookup template not found'
      || message === 'Proxy profile not found'
    ) {
      return c.json({ error: message }, 400)
    }
    throw err
  }
})

browserConfigRouter.get('/:id/config-audit', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const limit = Number.parseInt(c.req.query('limit') ?? '50', 10)
  const entries = await listBrowserConfigAudit(c.env.DB, browserId, actor, limit)
  if (entries.length === 0) {
    const browser = await getBrowserConfig(c.env.DB, browserId)
    if (!browser)
      return c.json({ error: 'Browser not found' }, 404)
  }
  return c.json(entries)
})

browserConfigRouter.get('/:id/launch-secrets', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const row = await c.env.DB.prepare('SELECT * FROM browsers WHERE id = ?').bind(browserId).first<BrowserConfigRow>()
  if (!row)
    return c.json({ error: 'Browser not found' }, 404)

  const proxyPassword = await decryptBrowserProxyPassword(
    row,
    configEncryptionKey(c.env),
  )
  // 没有口令时这个响应不含凭据，不记
  if (proxyPassword) {
    // 用途只用于审计区分（启动 / 测试自定义代理），不影响权限
    const purpose: ProxyCredentialsReadPurpose = c.req.query('purpose') === 'test' ? 'test' : 'launch'
    await auditProxyCredentialsRead(c.env.DB, actor!, browserId, {
      source: 'launch_secrets',
      purpose,
      accessRole: guard.access.role,
      instanceId: c.req.header('X-Instance-Id') ?? null,
    })
  }

  return c.json({
    browserId,
    proxyPassword,
  })
})
