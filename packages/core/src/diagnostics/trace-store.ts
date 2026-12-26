/**
 * 浏览器安全的最小 traceId 读取点。
 * Node 侧由 diagnostics/trace.ts 注册 AsyncLocalStorage provider；
 * 未注册（例如 Admin 浏览器 bundle）时返回 undefined，不引入 node:*。
 */
let traceIdProvider: (() => string | undefined) | null = null

export function setTraceIdProvider(provider: (() => string | undefined) | null): void {
  traceIdProvider = provider
}

export function getTraceId(): string | undefined {
  return traceIdProvider?.()
}
