import { Notification } from 'electron'
import { desktopLogger } from './logger'

const notifiedKeys = new Set<string>()
let unsupportedLogged = false

export interface SystemNotificationInput {
  title: string
  body: string
  onClick?: () => void
  /** 相同的 key 只弹一次；用于接管请求等可重放事件。 */
  dedupeKey?: string
}

/**
 * Electron 系统通知统一入口；不支持或被系统拒绝时静默降级。
 * 平台差异：Windows 的 toast 标题取自 AUMID 的显示名，
 * macOS 的标题取自 app bundle 的 CFBundleDisplayName（`MB Browser`），首次通知前要用户授权。
 * 注意 macOS 上「用户拒绝通知」不会抛错、也不弹，代码侧没有任何 API 能查询授权状态，
 * 所以这里只记 unsupported 与 show 抛错两种情况——收到静默失败时先查系统设置里的通知权限。
 */
export function showSystemNotification(input: SystemNotificationInput): void {
  if (input.dedupeKey) {
    if (notifiedKeys.has(input.dedupeKey))
      return
    notifiedKeys.add(input.dedupeKey)
    if (notifiedKeys.size > 500)
      notifiedKeys.clear()
  }

  if (!Notification.isSupported()) {
    if (!unsupportedLogged) {
      unsupportedLogged = true
      desktopLogger.warn('notification.unsupported', 'system notifications are not supported on this platform')
    }
    return
  }

  try {
    const notification = new Notification({
      title: input.title,
      body: input.body,
    })
    if (input.onClick)
      notification.on('click', input.onClick)
    notification.show()
  }
  catch (err) {
    // 通知不可用时静默；窗口内 UI 仍可用
    desktopLogger.warn('notification.failed', 'system notification could not be shown', {
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      err,
    })
  }
}
