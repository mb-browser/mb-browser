import type { Server } from 'node:http'
import type { ServerRuntime } from './runtime.js'
import type { Scheduler } from './scheduler.js'

/**
 * 优雅关停（SIGTERM / SIGINT）。数据库必须最后关：
 * 1. 停止接收新连接、不再排计划任务；
 * 2. 等进行中的 HTTP 请求与计划任务（如正在上传的日备）结束；
 * 3. 等它们登记的 waitUntil 后台任务结束；
 * 4. 关闭数据库。
 * 全程共用一个超时预算；超时后强制断开剩余连接，仍按顺序关库，返回 false 由调用方记日志。
 */
export interface ShutdownTargets {
  server: Pick<Server, 'close'> & Partial<Pick<Server, 'closeIdleConnections' | 'closeAllConnections'>>
  scheduler: Pick<Scheduler, 'stop' | 'idle'> | null
  runtime: Pick<ServerRuntime, 'close'>
}

export interface ShutdownOutcome {
  /** 请求与计划任务在预算内结束。 */
  requestsDrained: boolean
  /** 后台任务在剩余预算内结束。 */
  backgroundDrained: boolean
}

function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, ms))
    promise.then(() => {
      clearTimeout(timer)
      resolve(true)
    }, () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

export async function gracefulShutdown(targets: ShutdownTargets, timeoutMs: number): Promise<ShutdownOutcome> {
  const deadline = Date.now() + timeoutMs
  const { server, scheduler, runtime } = targets
  scheduler?.stop()
  const serverClosed = new Promise<void>(resolve => server.close(() => resolve()))
  // keep-alive 的空闲连接不会自己断开，不关掉的话 close 回调要等到它们超时
  server.closeIdleConnections?.()
  const requestsDrained = await within(Promise.all([serverClosed, scheduler?.idle()]), deadline - Date.now())
  if (!requestsDrained)
    server.closeAllConnections?.()
  const backgroundDrained = await runtime.close(Math.max(0, deadline - Date.now()))
  return { requestsDrained, backgroundDrained }
}
