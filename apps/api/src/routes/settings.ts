import { Hono } from 'hono'
import type { AuthSettingsInput, SnapshotSettingsInput, TrialSettingsInput } from '@mb-browser/shared'
import { getTrialSettings, TrialSettingsValidationError, updateTrialSettings } from '../lib/trial.js'
import { getAuthSettings, updateAuthSettings } from '../lib/app-settings.js'
import { getSnapshotSettings, updateSnapshotSettings } from '../lib/snapshot-settings.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

export const settingsRouter = new Hono<AppEnv>()

settingsRouter.use('*', adminOnlyMiddleware)

settingsRouter.get('/auth', async (c) => {
  const settings = await getAuthSettings(c.env.DB)
  return c.json(settings)
})

settingsRouter.put('/auth', async (c) => {
  const body = await parseJsonObject<AuthSettingsInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  if (typeof body.tokenTtlSeconds !== 'number')
    return apiError(c, 400, 'token_ttl_required', 'tokenTtlSeconds is required')
  if (body.sessionMaxAgeSeconds !== undefined && typeof body.sessionMaxAgeSeconds !== 'number')
    return apiError(c, 400, 'invalid_body', 'sessionMaxAgeSeconds must be a number')

  const settings = await updateAuthSettings(c.env.DB, body)
  return c.json(settings)
})

settingsRouter.get('/snapshot', async (c) => {
  const settings = await getSnapshotSettings(c.env.DB)
  return c.json(settings)
})

settingsRouter.put('/snapshot', async (c) => {
  const body = await parseJsonObject<SnapshotSettingsInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  if (typeof body.snapshotMaxCount !== 'number')
    return apiError(c, 400, 'snapshot_max_required', 'snapshotMaxCount is required')

  const settings = await updateSnapshotSettings(c.env.DB, body)
  return c.json(settings)
})

/** ADR-023：试用配额与防滥用配置。 */
settingsRouter.get('/trial', async (c) => {
  return c.json(await getTrialSettings(c.env.DB))
})

settingsRouter.put('/trial', async (c) => {
  const body = await parseJsonObject<TrialSettingsInput>(c)
  if (!body)
    return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
  try {
    return c.json(await updateTrialSettings(c.env.DB, body))
  }
  catch (err) {
    if (err instanceof TrialSettingsValidationError)
      return apiError(c, 400, 'invalid_body', err.message)
    throw err
  }
})
