import type { Context } from 'hono'
import type { Logger } from '@mb-browser/shared'
import { apiLogger } from './logger.js'
import type { ApiEnv } from '../middleware/request-context.js'

/** 路由里取请求级 logger；类型上各路由仍用局部 AppEnv，这里做一次窄化。 */
export function requestLog(c: Context): Logger {
  return (c as unknown as Context<ApiEnv>).get('log') ?? apiLogger
}

export function requestTraceId(c: Context): string | undefined {
  return (c as unknown as Context<ApiEnv>).get('traceId')
}
