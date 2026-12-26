import { BrowserWindow } from 'electron'

let shuttingDown = false

export function isAppShuttingDown(): boolean {
  return shuttingDown
}

export function markAppShuttingDown(): void {
  if (shuttingDown)
    return
  shuttingDown = true
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('app:shutting-down')
    }
    catch {
      // webContents 可能在检查与发送之间被销毁
    }
  }
}

/**
 * 退出被拒绝（仍有实例未停止）时撤销关停标记，恢复正常运行，
 * 并通知 renderer 恢复轮询；否则界面停在空列表而实例仍在运行。
 */
export function unmarkAppShuttingDown(): void {
  if (!shuttingDown)
    return
  shuttingDown = false
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('app:shutdown-cancelled')
    }
    catch {
      // webContents 可能在检查与发送之间被销毁
    }
  }
}
