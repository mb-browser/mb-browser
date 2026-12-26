import { AsyncLocalStorage } from 'node:async_hooks'
import { setTraceIdProvider } from './trace-store.js'

export interface TraceContext {
  traceId: string
  channel?: string
  browserId?: string
  instanceId?: string
  [key: string]: unknown
}

const traceAls = new AsyncLocalStorage<TraceContext>()
setTraceIdProvider(() => traceAls.getStore()?.traceId)

/** 在 IPC / CLI 命令 / 同步周期边界建立 trace 上下文。 */
export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
  return traceAls.run(ctx, fn)
}

export function getTraceContext(): TraceContext | undefined {
  return traceAls.getStore()
}

export function getTraceId(): string | undefined {
  return traceAls.getStore()?.traceId
}
