import type { MiddlewareHandler } from 'hono'
import { createLogger, defaultLogSink, type Logger } from '@mb-browser/shared'
import { createD1PersistSink } from '../lib/app-logs.js'
import { getLogPersistLevels } from '../lib/log-levels.js'

export interface RequestLogVariables {
  authUser?: { sub: string, username: string, role: string }
  authMode?: 'jwt'
  traceId?: string
  startedAt?: number
  log?: Logger
}

export type ApiEnv = {
  Bindings: Env
  Variables: RequestLogVariables
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function isTraceId(value: string | undefined): value is string {
  return Boolean(value && UUID_RE.test(value))
}

/** 复用合法的 X-Request-Id；否则生成新的。非法值不拒绝请求。 */
export function resolveTraceId(incoming: string | undefined): string {
  return isTraceId(incoming) ? incoming : crypto.randomUUID()
}

/**
 * 请求级 traceId + logger。
 * logger 直接持有 D1 sink，保证 Hono onError 不在 ALS 上下文时也能落库。
 */
export const requestContextMiddleware: MiddlewareHandler<ApiEnv> = async (c, next) => {
  const traceId = resolveTraceId(c.req.header('X-Request-Id'))
  c.set('traceId', traceId)
  c.set('startedAt', performance.now())
  c.header('X-Request-Id', traceId)

  const persistLevels = await getLogPersistLevels(c.env.DB)
  const persistSink = createD1PersistSink(
    c.env.DB,
    promise => c.executionCtx.waitUntil(promise),
    persistLevels,
  )
  c.set('log', createLogger({
    name: 'api',
    sinks: [defaultLogSink, persistSink],
  }).child({
    traceId,
    origin: 'api',
    method: c.req.method,
    path: c.req.path,
  }))

  await next()
}
