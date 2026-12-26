import type { ErrorHandler } from 'hono'
import { LOG_EVENTS } from '@mb-browser/shared'
import { ServerMisconfiguredError } from '../lib/env.js'
import { apiLogger } from '../lib/logger.js'
import type { ApiEnv } from './request-context.js'

/** 未捕获异常统一出口：结构化记录 + 返回 traceId，便于用户报障后定位。 */
export const apiErrorHandler: ErrorHandler<ApiEnv> = (err, c) => {
  const traceId = c.get('traceId')
  const startedAt = c.get('startedAt')
  // requestContext 抛错时没有请求级 logger；退回 apiLogger 至少保住 console。
  const log = c.get('log') ?? apiLogger

  // 密钥等服务端配置缺失 → 503，提示运维而不是伪装成 500 / 401
  if (err instanceof ServerMisconfiguredError) {
    log.error(LOG_EVENTS.apiRequestFail, 'server misconfigured', {
      err,
      status: 503,
      route: c.req.routePath,
    })
    return c.json({
      error: 'Service unavailable: server is misconfigured',
      code: 'server_misconfigured',
      traceId,
    }, 503)
  }

  log.error(LOG_EVENTS.apiRequestFail, 'request failed', {
    err,
    status: 500,
    route: c.req.routePath,
    userId: c.get('authUser')?.sub,
    durationMs: startedAt == null ? undefined : Math.round(performance.now() - startedAt),
  })

  return c.json({
    error: 'Internal Server Error',
    code: 'internal_error',
    traceId,
  }, 500)
}
