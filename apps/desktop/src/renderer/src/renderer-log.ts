import type { LogContext, LogLevel, RendererLogPayload } from '@mb-browser/shared'

const MAX_TEXT = 2_000

function truncate(value: string): string {
  return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value
}

function toPayload(
  level: LogLevel,
  event: string,
  msg: string,
  ctx?: LogContext,
): RendererLogPayload {
  return {
    level,
    event,
    msg: truncate(msg),
    ctx: ctx ? { origin: 'renderer', ...ctx } : { origin: 'renderer' },
  }
}

/** renderer → main 窄日志通道；绝不抛错、绝不阻塞 UI。 */
export function reportRendererLog(
  level: LogLevel,
  event: string,
  msg: string,
  ctx?: LogContext,
): void {
  void window.mbBrowser?.logRenderer(toPayload(level, event, msg, ctx)).catch(() => {})
}

export function reportRendererError(
  event: string,
  err: unknown,
  ctx?: LogContext,
): void {
  const error = err instanceof Error ? err : new Error(String(err))
  reportRendererLog('error', event, error.message, {
    ...ctx,
    stack: error.stack ? truncate(error.stack) : undefined,
  })
}
