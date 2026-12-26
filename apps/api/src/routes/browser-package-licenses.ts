import { Hono } from 'hono'
import { LOG_EVENTS, type PackageLicenseAbandonResponse, type PackageLicenseCreateInput } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { abandonUnusedPackageLicense, createPackageLicense, PackageLicenseError } from '../lib/package-license.js'
import { requestLog } from '../lib/request-log.js'
import { assertTrialFeature, TrialLimitError } from '../lib/trial.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

/**
 * ADR-022：owner/admin 为自己可管理的 Browser 签发导出许可。
 * 许可证管理（列表/吊销/重置机器）仍只在 Admin 路由。
 */
export const browserPackageLicensesRouter = new Hono<AppEnv>()

browserPackageLicensesRouter.post('/:id/package-licenses', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'manage')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  // ADR-023：试用账号默认不能导出单独运行包（trial.allow_package_export）
  try {
    await assertTrialFeature(c.env.DB, actor.sub, 'package_export')
  }
  catch (err) {
    if (err instanceof TrialLimitError)
      return apiError(c, 403, err.code, err.message, err.details)
    throw err
  }

  const body = await parseJsonObject<PackageLicenseCreateInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  if (body.browserId && body.browserId !== browserId)
    return apiError(c, 400, 'invalid_body', 'browserId must match the path')

  try {
    const result = await createPackageLicense({
      db: c.env.DB,
      env: c.env,
      actorUserId: actor.sub,
      create: { ...body, browserId },
    })
    requestLog(c).info(LOG_EVENTS.packageLicenseCreate, 'package license created', {
      licenseId: result.license.id,
      packageId: result.license.packageId,
      browserId,
      maxLaunches: result.license.maxLaunches ?? undefined,
      expiresAt: result.license.expiresAt ?? undefined,
    })
    return c.json(result, 201)
  }
  catch (error) {
    if (error instanceof PackageLicenseError)
      return apiError(c, error.status, error.code, error.message)
    throw error
  }
})

/**
 * 导出组包失败时撤销刚签发的许可，避免留下可用的孤儿许可。
 * 只对「从未激活」的许可生效；其余情况返回 changed=false，不报错（客户端尽力而为）。
 */
browserPackageLicensesRouter.post('/:id/package-licenses/:licenseId/abandon', async (c) => {
  const browserId = c.req.param('id')
  const licenseId = c.req.param('licenseId')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'manage')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const owned = await c.env.DB.prepare('SELECT 1 AS ok FROM package_licenses WHERE id = ? AND browser_id = ?')
    .bind(licenseId, browserId)
    .first<{ ok: number }>()
  if (!owned)
    return apiError(c, 404, 'package_license_not_found', 'License not found')

  const changed = await abandonUnusedPackageLicense({
    db: c.env.DB,
    id: licenseId,
    browserId,
    actorUserId: actor.sub,
    actorIsAdmin: actor.role === 'admin',
  })
  requestLog(c).info(LOG_EVENTS.packageLicenseAbandon, 'package license abandoned after failed export', {
    licenseId,
    browserId,
    changed,
  })
  const body: PackageLicenseAbandonResponse = { ok: true, changed }
  return c.json(body)
})
