import { AsyncLocalStorage } from 'node:async_hooks'
import { createLogger, defaultLogSink, type LogRecord, type LogSink } from '@mb-browser/shared'

/** 请求/cron 作用域 persist sink，避免并发请求互相覆盖 */
const persistSinkAls = new AsyncLocalStorage<LogSink | null>()

export function runWithRequestLogPersist<T>(sink: LogSink | null, fn: () => T): T {
  return persistSinkAls.run(sink, fn)
}

function composedSink(record: LogRecord): void {
  defaultLogSink(record)
  persistSinkAls.getStore()?.(record)
}

export const apiLogger = createLogger({ name: 'api', sink: composedSink })
