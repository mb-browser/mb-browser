import { Hono } from 'hono'
import type { ClientLogUploadListResponse } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { isClientLogKey, listClientLogUploads } from '../lib/client-logs.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const adminClientLogsRouter = new Hono<AppEnv>()

adminClientLogsRouter.use('*', adminOnlyMiddleware)

/** Desktop 诊断包列表（用户同意后上传；R2 client-logs/，保留 30 天）。 */
adminClientLogsRouter.get('/', async (c) => {
  const items = await listClientLogUploads(c.env.BROWSERS_BUCKET)
  const response: ClientLogUploadListResponse = { items }
  return c.json(response)
})

adminClientLogsRouter.get('/download', async (c) => {
  const key = c.req.query('key')
  if (!key || !isClientLogKey(key))
    return c.json({ error: 'Invalid key' }, 400)

  const obj = await c.env.BROWSERS_BUCKET.get(key)
  if (!obj)
    return c.json({ error: 'Diagnostics bundle not found' }, 404)

  const filename = key.slice(key.lastIndexOf('/') + 1) || 'diagnostics.zip'
  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
})