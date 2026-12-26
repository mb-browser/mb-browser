import { Hono } from 'hono'
import { LOG_EVENTS, type UpdateBrowserMetadataInput } from '@mb-browser/shared'
import { requireBrowserAccess } from '../lib/browser-access.js'
import { requestLog } from '../lib/request-log.js'
import {
  getBrowserMetadata,
  listBrowserMetadataAudit,
  updateBrowserMetadata,
} from '../lib/browser-metadata.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const browserMetadataRouter = new Hono<AppEnv>()

browserMetadataRouter.get('/:id/metadata', async (c) => {
  const browserId = c.req.param('id')
  const guard = await requireBrowserAccess(c.env.DB, c.get('authUser'), browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const metadata = await getBrowserMetadata(c.env.DB, browserId)
  if (!metadata)
    return c.json({ error: 'Browser not found' }, 404)
  return c.json(metadata)
})

browserMetadataRouter.put('/:id/metadata', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'manage')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  let body: UpdateBrowserMetadataInput
  try {
    body = await c.req.json<UpdateBrowserMetadataInput>()
  }
  catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  try {
    const metadata = await updateBrowserMetadata(
      c.env.DB,
      browserId,
      body,
      actor,
      { instanceId: c.req.header('X-Instance-Id') },
    )
    requestLog(c).info(LOG_EVENTS.browserMetadataUpdate, 'browser metadata updated', { browserId })
    return c.json(metadata)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message === 'Browser not found')
      return c.json({ error: message }, 404)
    if (message.includes('No metadata') || message.includes('tag'))
      return c.json({ error: message }, 400)
    throw err
  }
})

browserMetadataRouter.get('/:id/metadata-audit', async (c) => {
  const browserId = c.req.param('id')
  const actor = c.get('authUser')
  if (!actor)
    return c.json({ error: 'Unauthorized' }, 401)

  const guard = await requireBrowserAccess(c.env.DB, actor, browserId, 'use')
  if (!guard.ok)
    return c.json(guard.body, guard.status)

  const limit = Number.parseInt(c.req.query('limit') ?? '50', 10)
  const entries = await listBrowserMetadataAudit(c.env.DB, browserId, actor, limit)
  if (entries.length === 0) {
    const metadata = await getBrowserMetadata(c.env.DB, browserId)
    if (!metadata)
      return c.json({ error: 'Browser not found' }, 404)
  }
  return c.json(entries)
})
