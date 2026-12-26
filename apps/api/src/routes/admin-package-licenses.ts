import { Hono } from 'hono'
import {
  LOG_EVENTS,
  type PackageLicenseCreateInput,
  type PackageLicenseResetMachineInput,
} from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import {
  createPackageLicense,
  getPackageLicense,
  listPackageActivations,
  listPackageLaunches,
  listPackageLicenses,
  PackageLicenseError,
  resetPackageMachine,
  revokePackageLicense,
} from '../lib/package-license.js'
import { requestLog } from '../lib/request-log.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

/** ADR-022：许可管理仅 Admin；创建响应含一次性 licenseKey / DEK，禁止记录。 */
export const adminPackageLicensesRouter = new Hono<AppEnv>()

adminPackageLicensesRouter.use('*', adminOnlyMiddleware)

adminPackageLicensesRouter.post('/', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const body = await parseJsonObject<PackageLicenseCreateInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')

  try {
    const result = await createPackageLicense({
      db: c.env.DB,
      env: c.env,
      actorUserId: actor.sub,
      create: body,
    })
    requestLog(c).info(LOG_EVENTS.packageLicenseCreate, 'package license created', {
      licenseId: result.license.id,
      packageId: result.license.packageId,
      browserId: result.license.browserId ?? undefined,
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

adminPackageLicensesRouter.get('/', async (c) => {
  const browserId = c.req.query('browserId')
  const limitRaw = c.req.query('limit')
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined
  const licenses = await listPackageLicenses({
    db: c.env.DB,
    browserId,
    limit: Number.isFinite(limit) ? limit : undefined,
  })
  return c.json({ licenses })
})

adminPackageLicensesRouter.get('/:id', async (c) => {
  const license = await getPackageLicense({ db: c.env.DB, id: c.req.param('id') })
  if (!license)
    return apiError(c, 404, 'package_license_not_found', 'License not found')
  return c.json({ license })
})

adminPackageLicensesRouter.post('/:id/revoke', async (c) => {
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const id = c.req.param('id')
  const license = await getPackageLicense({ db: c.env.DB, id })
  if (!license)
    return apiError(c, 404, 'package_license_not_found', 'License not found')

  const changed = await revokePackageLicense({
    db: c.env.DB,
    id,
    actorUserId: actor.sub,
  })
  requestLog(c).info(LOG_EVENTS.packageLicenseRevoke, 'package license revoked', {
    licenseId: id,
    changed,
  })
  return c.json({ ok: true, changed })
})

adminPackageLicensesRouter.post('/:id/reset-machine', async (c) => {
  const id = c.req.param('id')
  const license = await getPackageLicense({ db: c.env.DB, id })
  if (!license)
    return apiError(c, 404, 'package_license_not_found', 'License not found')

  const raw = await c.req.text()
  let body: PackageLicenseResetMachineInput = {}
  if (raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
      body = parsed as PackageLicenseResetMachineInput
    }
    catch {
      return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
    }
  }
  if (body.activationId !== undefined && typeof body.activationId !== 'string')
    return apiError(c, 400, 'invalid_body', 'activationId must be a string')
  if (body.machineHash !== undefined && typeof body.machineHash !== 'string')
    return apiError(c, 400, 'invalid_body', 'machineHash must be a string')

  const revoked = await resetPackageMachine({
    db: c.env.DB,
    id,
    activationId: body?.activationId ?? null,
    machineHash: body?.machineHash ?? null,
  })
  // 指定的激活 / 机器不属于这张许可时不做任何修改
  if (revoked === null)
    return apiError(c, 404, 'package_license_not_found', 'No activation of this license matches activationId / machineHash')
  requestLog(c).info(LOG_EVENTS.packageLicenseResetMachine, 'package license machine reset', {
    licenseId: id,
    revoked,
  })
  return c.json({ ok: true, revoked })
})

adminPackageLicensesRouter.get('/:id/activations', async (c) => {
  const id = c.req.param('id')
  const license = await getPackageLicense({ db: c.env.DB, id })
  if (!license)
    return apiError(c, 404, 'package_license_not_found', 'License not found')
  return c.json({ activations: await listPackageActivations({ db: c.env.DB, licenseId: id }) })
})

adminPackageLicensesRouter.get('/:id/launches', async (c) => {
  const id = c.req.param('id')
  const license = await getPackageLicense({ db: c.env.DB, id })
  if (!license)
    return apiError(c, 404, 'package_license_not_found', 'License not found')
  return c.json({ launches: await listPackageLaunches({ db: c.env.DB, licenseId: id }) })
})