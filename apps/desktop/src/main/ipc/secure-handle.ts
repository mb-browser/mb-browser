import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { LOG_EVENTS } from '@mb-browser/shared'
import { desktopLogger } from '../logger.js'
import { isTrustedRendererUrl } from '../window-manager.js'

/**
 * 所有 IPC handler 统一校验发送方 frame 的 URL——只接受应用自身的 renderer 页面。
 * 即使某个窗口被导航到外部页面（或将来嵌入了第三方内容），也调不到主进程能力。
 */
export function assertTrustedIpcSender(channel: string, event: IpcMainInvokeEvent): void {
  const url = event.senderFrame?.url ?? ''
  if (isTrustedRendererUrl(url))
    return
  desktopLogger.warn(LOG_EVENTS.desktopIpcUntrustedSender, 'rejected IPC from untrusted sender', { channel, url })
  throw new Error(`untrusted IPC sender for ${channel}`)
}

// eslint-disable-next-line ts/no-explicit-any
type Handler = (event: IpcMainInvokeEvent, ...args: any[]) => unknown

/** `ipcMain.handle` 的替代：先校验发送方再执行。 */
export function secureHandle(channel: string, handler: Handler): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedIpcSender(channel, event)
    return handler(event, ...args)
  })
}
