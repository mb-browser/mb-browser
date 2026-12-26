import type { MiddlewareHandler } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { ApiEnv } from './request-context.js'

/** 成功请求的访问日志；失败由 onError 记录，避免重复。 */
export const accessLogMiddleware: MiddlewareHandler<ApiEnv> = async (c, next) => {
  await next()

  const startedAt = c.get('startedAt') ?? performance.now()
  const log = c.get('log')
  if (!log)
    return

  const status = c.res.status
  if (status === 403) {
    log.warn(LOG_EVENTS.authzDenied, 'request denied', {
      method: c.req.method,
      path: c.req.path,
      route: c.req.routePath,
      status,
      userId: c.get('authUser')?.sub,
    })
  }
  else if (status === 404) {
    // 404 可能是正常同步探测（缺对象），只进 console，不落 D1 避免刷屏。
    log.info('api.request.not_found', 'request not found', {
      method: c.req.method,
      path: c.req.path,
      route: c.req.routePath,
      status,
      userId: c.get('authUser')?.sub,
    })
  }

  log.info(LOG_EVENTS.apiRequest, 'request completed', {
    method: c.req.method,
    path: c.req.path,
    route: c.req.routePath,
    status,
    durationMs: Math.round(performance.now() - startedAt),
    userId: c.get('authUser')?.sub,
  })
}
