import { Hono } from 'hono'
import { LOG_EVENTS, type PackageActivateInput } from '@mb-browser/shared'
import { apiError, parseJsonObject } from '../lib/http.js'
import { activatePackageLicense, PackageLicenseError } from '../lib/package-license.js'
import { clientIpFromHeaders, consumeD1Bucket } from '../lib/rate-limit.js'
import { requestLog } from '../lib/request-log.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

const ACTIVATE_WINDOW_MS = 60_000
const ACTIVATE_MAX_PER_IP = 60

/** ADR-022：公开许可接口；无 JWT，license key 自证。 */
export const packageLicensesRouter = new Hono<AppEnv>()

packageLicensesRouter.post('/activate', async (c) => {
  const ip = clientIpFromHeaders({ get: name => c.req.header(name) })
  const decision = await consumeD1Bucket(
    c.env.DB,
    `package-license-activate:${ip}`,
    Date.now(),
    ACTIVATE_WINDOW_MS,
    ACTIVATE_MAX_PER_IP,
  )
  if (!decision.allowed) {
    c.header('Retry-After', String(decision.retryAfterSeconds))
    return apiError(c, 429, 'rate_limited', 'Too many activation attempts')
  }

  const body = await parseJsonObject<PackageActivateInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')

  const log = requestLog(c)
  try {
    const response = await activatePackageLicense({
      db: c.env.DB,
      env: c.env,
      body,
      ip: c.req.header('CF-Connecting-IP') ?? c.req.header('x-forwarded-for') ?? null,
      userAgent: c.req.header('User-Agent') ?? null,
    })
    log.info(LOG_EVENTS.packageLicenseActivate, 'package license activated', {
      licenseId: response.launch.claims.licenseId,
      purpose: response.launch.claims.purpose ?? 'launch',
      launchCountAfter: response.launch.claims.launchCountAfter,
      launchesGranted: response.launch.claims.launchesGranted,
    })
    return c.json(response)
  }
  catch (error) {
    if (error instanceof PackageLicenseError) {
      log.warn(LOG_EVENTS.packageLicenseDeny, 'package license denied', {
        code: error.code,
        reason: error.message,
        // 503 是部署问题（密钥缺失 / 不可用），把底层原因带进日志
        ...(error.cause ? { err: error.cause } : {}),
      })
      return apiError(c, error.status, error.code, error.message)
    }
    throw error
  }
})
