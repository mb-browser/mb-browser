import { r2ObjectStore } from './adapters/r2-object-store.js'
import { app, runScheduledTask, SCHEDULED_TASK_CRONS } from './app.js'

/**
 * ADR-025：Cloudflare Workers 入口（次选部署形态，官方试用环境使用）。
 * 把平台资源装配成端口：R2 binding → STORAGE；对端 IP 取平台给的 CF-Connecting-IP。
 * BROWSERS_BUCKET 只在这里出现，业务代码只认 env.STORAGE。
 */
function withPorts(env: Env, clientIp?: string): Env {
  return { ...env, STORAGE: r2ObjectStore(env.BROWSERS_BUCKET), CLIENT_IP: clientIp }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, withPorts(env, request.headers.get('CF-Connecting-IP') ?? undefined), ctx)
  },
  scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const task = event.cron === SCHEDULED_TASK_CRONS.error_rate ? 'error_rate' : 'daily'
    ctx.waitUntil(runScheduledTask(task, withPorts(env), ctx))
  },
}
