import { BrowserWindow } from 'electron'
import { onNetworkRetry, type NetworkRetryEvent } from '@mb-browser/core'

/** 发给 renderer 的重试进度（不含请求路径）。 */
export interface NetworkRetryNotice {
  phase: NetworkRetryEvent['phase']
  attempt: number
  maxAttempts: number
  delayMs?: number
}

let unsubscribe: (() => void) | null = null
/** 正在重试中的请求数：多个请求同时重试时，要等全部结束才隐藏提示。 */
let active = 0

function broadcast(notice: NetworkRetryNotice): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('network:retry', notice)
    }
    catch {
      // webContents 可能在检查与发送之间被销毁
    }
  }
}

/** 把 core 的网络重试进度转发给所有窗口，renderer 据此显示「网络不稳定，正在重试」。 */
export function installNetworkRetryBridge(): void {
  if (unsubscribe)
    return
  unsubscribe = onNetworkRetry((event) => {
    if (event.phase === 'retrying') {
      // 每个请求的第一次重试才计入
      if (event.attempt === 1)
        active += 1
      broadcast({
        phase: 'retrying',
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
      })
      return
    }
    active = Math.max(0, active - 1)
    if (active === 0)
      broadcast({ phase: event.phase, attempt: event.attempt, maxAttempts: event.maxAttempts })
  })
}
