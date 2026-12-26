import { app } from 'electron'

/** 登录系统时自动启动；Windows 以 --background 隐藏启动，macOS 用 openAsHidden。 */
export function applyLaunchAtLogin(enabled: boolean): void {
  if (process.env.MB_BROWSER_E2E === '1')
    return
  try {
    if (process.platform === 'darwin') {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        openAsHidden: true,
      })
    }
    else if (process.platform === 'win32') {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        args: enabled ? ['--background'] : [],
      })
    }
    // Linux 未提供稳定的 setLoginItemSettings 语义；设置保留，由发行版自启机制处理。
  }
  catch (err) {
    console.error('[desktop] failed to update login item:', err)
  }
}
