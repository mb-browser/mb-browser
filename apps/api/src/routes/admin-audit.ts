import { Hono } from 'hono'
import type { AdminAuditSource } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import { InvalidAuditCursorError, listAdminOperationsAuditPage } from '../lib/browser-audit.js'
import { apiError } from '../lib/http.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const AUDIT_NEXT_CURSOR_HEADER = 'X-Next-Cursor'

const SOURCES = new Set<AdminAuditSource>(['access', 'metadata', 'config', 'sync'])

export const adminAuditRouter = new Hono<AppEnv>()

adminAuditRouter.use('*', adminOnlyMiddleware)

/** Admin：全局归属 / 元数据 / 配置操作日志（含已删除 Browser 的快照）。 */
adminAuditRouter.get('/', async (c) => {
  const rawSource = c.req.query('source')?.trim()
  if (rawSource && rawSource !== 'all' && !SOURCES.has(rawSource as AdminAuditSource))
    return apiError(c, 400, 'invalid_source', 'Invalid source')

  const limit = Number.parseInt(c.req.query('limit') ?? '100', 10)
  try {
    const page = await listAdminOperationsAuditPage(c.env.DB, {
      source: rawSource && rawSource !== 'all' ? rawSource as AdminAuditSource : undefined,
      action: c.req.query('action')?.trim() || undefined,
      browserId: c.req.query('browserId')?.trim() || undefined,
      limit: Number.isFinite(limit) ? limit : 100,
      before: c.req.query('before')?.trim() || undefined,
    })
    // 响应体保持数组；还有更早的记录时用响应头给出下一页游标（即 `before` 的取值，
    // 等于最后一条的 `createdAt|id`，客户端也可以自己拼）
    if (page.nextCursor)
      c.header(AUDIT_NEXT_CURSOR_HEADER, page.nextCursor)
    return c.json(page.entries)
  }
  catch (err) {
    if (err instanceof InvalidAuditCursorError)
      return apiError(c, 400, 'bad_request', err.message)
    throw err
  }
})
