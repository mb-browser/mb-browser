import {
  createLogger,
  defaultLogSink,
  type LogContext,
  type Logger,
  type LogSink,
} from '@mb-browser/shared'
// 只依赖浏览器安全的 trace-store：logger 会经 net/retry 进入 Admin 浏览器 bundle
import { getTraceId } from './trace-store.js'

let configuredSink: LogSink | undefined

const home = process.env.USERPROFILE ?? process.env.HOME ?? ''

/**
 * core 单例 logger；宿主可替换 sink（Desktop 用 console→文件，CLI 用 stderr）。
 * 默认 sink 仍是 console JSON，Desktop 的 app-log 会解析落文件。
 */
export const coreLogger = createLogger({
  name: 'core',
  sink: record => (configuredSink ?? defaultLogSink)(record),
  redactPaths: home ? [home, home.replace(/\\/g, '/')] : [],
})

export function configureCoreLogging(options: { sink?: LogSink }): void {
  configuredSink = options.sink
}

/** 自动带上当前 traceId，避免每个调用点手写。 */
export function coreChild(ctx: LogContext): Logger {
  const traceId = getTraceId()
  return coreLogger.child({ ...ctx, ...(traceId ? { traceId } : {}) })
}
