import type { MiddlewareHandler } from 'hono'
import { createD1PersistSink } from '../lib/app-logs.js'
import { getLogPersistLevels } from '../lib/log-levels.js'
import { runWithRequestLogPersist } from '../lib/logger.js'

type AppEnv = {
  Bindings: Env
}

/** 请求级绑定 D1 persist sink；登录等未鉴权路径也写入 warn/error（级别可由 app_settings/env 调整） */
export const logPersistMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const levels = await getLogPersistLevels(c.env.DB)
  const sink = createD1PersistSink(c.env.DB, p => c.executionCtx.waitUntil(p), levels)
  await runWithRequestLogPersist(sink, () => next())
}
