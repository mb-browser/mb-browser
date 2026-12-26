import { Hono } from 'hono'
import { LOG_EVENTS, type BrowserCloneInput } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { cloneBrowserFromSource } from '../lib/browser-clone.js'
import { BrowserBusyError, BundleStaleError } from '../lib/browser-snapshots.js'
import { requestLog } from '../lib/request-log.js'
import { apiError } from '../lib/http.js'
import { TrialLimitError } from '../lib/trial.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const adminBrowserCloneRouter = new Hono<AppEnv>()

adminBrowserCloneRouter.use('*', adminOnlyMiddleware)

adminBrowserCloneRouter.post('/:id/clone', async (c) => {
  const sourceBrowserId = c.req.param('id')
  const body = await c.req.json<BrowserCloneInput>()
  const authUser = c.get('authUser')
  if (!authUser)
    return c.json({ error: 'Unauthorized' }, 401)

  try {
    const browser = await cloneBrowserFromSource(
      c.env.BROWSERS_BUCKET,
      c.env.DB,
      sourceBrowserId,
      body,
      { sub: authUser.sub, username: authUser.username, role: authUser.role },
      c.env,
    )
    requestLog(c).info(LOG_EVENTS.browserClone, 'browser cloned by admin', {
      sourceBrowserId,
      browserId: browser.id,
    })
    return c.json(browser, 201)
  }
  catch (err) {
    if (err instanceof TrialLimitError)
      return apiError(c, 403, err.code, err.message, err.details)
    if (err instanceof BrowserBusyError)
      return apiError(c, 409, err.code, err.message)
    if (err instanceof BundleStaleError)
      return apiError(c, 409, 'bundle_stale', err.message, { headVersion: err.headVersion, bundleVersion: err.bundleVersion })
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('Owner user not found'))
      return apiError(c, 400, 'user_not_found', message)
    if (message.includes('not found'))
      return c.json({ error: message }, 404)
    if (message.includes('no bundle'))
      return c.json({ error: message }, 409)
    throw err
  }
})
