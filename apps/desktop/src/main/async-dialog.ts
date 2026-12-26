import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { resolveWithTimeout } from '@mb-browser/shared'

/** 主进程对话框的默认无响应超时。 */
export const DIALOG_TIMEOUT_MS = 2 * 60 * 1000

/**
 * 异步消息框：不阻塞主进程事件循环（同步版本会让其他实例的心跳与续锁停摆）。
 * 超时未响应时关闭对话框并返回 `cancelId`（即「推迟 / 取消」）。
 */
export async function showMessageBoxWithTimeout(
  parent: BrowserWindow | undefined,
  options: MessageBoxOptions,
  timeoutMs = DIALOG_TIMEOUT_MS,
): Promise<{ response: number, timedOut: boolean }> {
  const controller = new AbortController()
  const withSignal: MessageBoxOptions = { ...options, signal: controller.signal }
  const shown = parent
    ? dialog.showMessageBox(parent, withSignal)
    : dialog.showMessageBox(withSignal)
  const fallback = options.cancelId ?? Math.max(0, (options.buttons?.length ?? 1) - 1)
  const result = await resolveWithTimeout(
    shown.then(r => r.response),
    timeoutMs,
    fallback,
    () => controller.abort(),
  )
  return { response: result.value, timedOut: result.timedOut }
}
