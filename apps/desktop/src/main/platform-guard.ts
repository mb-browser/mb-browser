import { app, dialog } from 'electron'
import { detectPlatformSupport } from '@mb-browser/core'
import { LOG_EVENTS } from '@mb-browser/shared'
import { desktopLogger } from './logger.js'
import { tMain } from './locale.js'

// 启动时按支持平台矩阵检测（docs/product.md「支持平台」）。
// 不支持的平台：弹窗提示 → 强制退出，无兼容模式、无降级运行。
// 必须在 app ready 后、任何窗口/托盘初始化之前调用（文案随 settings 里的 locale）。
export async function guardSupportedPlatform(): Promise<void> {
  const result = detectPlatformSupport()
  if (result.supported)
    return
  // 仅 E2E：开发机不在支持矩阵内时（如 Intel Mac / Windows ARM64 / 非 Ubuntu 发行版）允许跑 fake launcher 用例；
  // 生产包不会设置 MB_BROWSER_E2E，守卫照常生效。
  if (process.env.MB_BROWSER_E2E === '1' && process.env.MB_BROWSER_E2E_ALLOW_UNSUPPORTED_PLATFORM === '1') {
    desktopLogger.warn(LOG_EVENTS.desktopAppStart, 'unsupported platform allowed for e2e', {
      platform: result.platform,
      arch: result.arch,
      reason: result.reason,
    })
    return
  }

  const detailLines = [
    tMain('platform.currentPlatform', { platform: result.platform, arch: result.arch }),
    tMain(`platform.reason.${result.reason}`, result.reason === 'non-ubuntu-distro'
      ? { distro: result.distroId ?? '' }
      : undefined),
  ]

  await dialog.showMessageBox({
    type: 'error',
    title: tMain('platform.title'),
    message: tMain('platform.message'),
    detail: detailLines.filter(Boolean).join('\n'),
    buttons: [tMain('platform.ok')],
    noLink: true,
  })
  // 强制退出：不走 before-quit 同步流程（此时不可能有运行中的 browser 会话需要保护）
  app.exit(1)
}
