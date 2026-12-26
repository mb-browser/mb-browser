import { Hono } from 'hono'
import type { AppLogListQuery, LogLevel } from '@mb-browser/shared'
import { adminOnlyMiddleware } from '../middleware/admin-only.js'
import {
  archiveObjectKey,
  archivePendingAppLogMonths,
  listAppLogArchives,
  listAppLogs,
  previousUtcMonth,
} from '../lib/app-logs.js'
import { alertEnv, notifyAlert } from '../lib/alerts.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
    authMode?: 'jwt'
  }
}

const LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error'])
const YYYY_MM_RE = /^\d{4}-\d{2}$/

function parseLogLevel(value: string | undefined): LogLevel | undefined {
  if (!value)
    return undefined
  return LOG_LEVELS.has(value as LogLevel) ? (value as LogLevel) : undefined
}

function parseOptionalLimit(value: string | undefined): number | undefined {
  if (!value)
    return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export const adminLogsRouter = new Hono<AppEnv>()

adminLogsRouter.use('*', adminOnlyMiddleware)

adminLogsRouter.get('/', async (c) => {
  const query: AppLogListQuery = {
    level: parseLogLevel(c.req.query('level')),
    event: c.req.query('event') || undefined,
    traceId: c.req.query('traceId') || undefined,
    userId: c.req.query('userId') || undefined,
    browserId: c.req.query('browserId') || undefined,
    q: c.req.query('q') || undefined,
    from: c.req.query('from') || undefined,
    to: c.req.query('to') || undefined,
    limit: parseOptionalLimit(c.req.query('limit')),
    beforeTs: c.req.query('beforeTs') || undefined,
    beforeId: c.req.query('beforeId') || undefined,
  }
  const result = await listAppLogs(c.env.DB, query)
  return c.json(result)
})

adminLogsRouter.get('/archives', async (c) => {
  const items = await listAppLogArchives(c.env.BROWSERS_BUCKET)
  return c.json({ items })
})

/**
 * 强制补归档所有已结束、尚未归档的 UTC 自然月（本地验收 / 失败后手动重试，不必等 Cron）。
 * 与每日 Cron 共用 archivePendingAppLogMonths，成功后推进归档水位线。
 */
adminLogsRouter.post('/archives/run', async (c) => {
  const now = new Date()
  const prev = previousUtcMonth(now)
  const result = await archivePendingAppLogMonths(c.env.DB, c.env.BROWSERS_BUCKET, now)
  const rowCount = result.archived.reduce((sum, item) => sum + item.rowCount, 0)
  if (!result.ok && result.failed) {
    await notifyAlert(alertEnv(c.env), {
      kind: 'log_archive_fail',
      title: 'App logs monthly archive failed',
      body: result.failed.error,
      at: now.toISOString(),
      ctx: {
        yyyyMm: result.failed.yyyyMm,
        key: result.failed.key,
        error: result.failed.error,
        source: 'admin_run',
      },
    })
    return c.json({
      ok: false,
      key: result.failed.key,
      yyyyMm: result.failed.yyyyMm,
      rowCount,
      error: result.failed.error,
    }, 500)
  }
  return c.json({
    ok: true,
    key: archiveObjectKey(result.archivedThrough ?? prev.yyyyMm),
    yyyyMm: result.archivedThrough ?? prev.yyyyMm,
    rowCount,
  })
})

adminLogsRouter.get('/archives/:yyyyMm', async (c) => {
  const yyyyMm = c.req.param('yyyyMm')
  if (!YYYY_MM_RE.test(yyyyMm))
    return c.json({ error: 'Invalid yyyyMm' }, 400)

  const key = archiveObjectKey(yyyyMm)
  const obj = await c.env.BROWSERS_BUCKET.get(key)
  if (!obj)
    return c.json({ error: 'Archive not found' }, 404)

  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${yyyyMm}.jsonl.gz"`,
      'Cache-Control': 'private, no-store',
    },
  })
})
