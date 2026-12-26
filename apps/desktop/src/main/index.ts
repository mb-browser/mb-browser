// 必须最先求值：在 cloakbrowser 加载前锁定浏览器版本（ADR-024）
import './cloak-pin-env.js'
import { app, powerMonitor } from 'electron'
import { LOG_EVENTS } from '@mb-browser/shared'
import { enterBackgroundMode, gracefulAppShutdown, isAppQuitSyncInProgress, isBackgroundMode, onShutdownCancelled, requestQuitForSessionEnd, shouldAllowQuit } from './app-shutdown.js'
import { installAppMenu } from './app-menu.js'
import { flushAppLogs, installAppFileLogging } from './app-log.js'
import { installCrashReporting, startCrashReporter } from './crash-reporting.js'
import { registerIpcHandlers } from './ipc/handlers.js'
import { sweepLeftoverPackageExports } from './package-exports.js'
import { desktopLogger } from './logger.js'
import { getSettings } from './settings-store.js'
import { isSessionActive } from './ipc/auth.js'
import { startInboxWatcher, stopInboxWatcher } from './inbox-watcher.js'
import { installNetworkRetryBridge } from './network-retry-bridge.js'
import { installUpdateChecker } from './update-check.js'
import { applyLaunchAtLogin } from './login-item.js'
import { guardSupportedPlatform } from './platform-guard.js'
import { refreshClientConfig } from './client-config.js'
import { configureTray, installTray, refreshTrayMenu } from './tray.js'
import { createMainWindow, showMainWindow } from './window-manager.js'
import { browserManager, setTrayRefresh } from './browser-manager.js'

// 原生崩溃 dump 必须在 ready 之前启动
startCrashReporter()

// e2e：覆盖 userData，让测试能读回日志目录验证 flush/保留
if (process.env.MB_BROWSER_E2E_USER_DATA_PATH)
  app.setPath('userData', process.env.MB_BROWSER_E2E_USER_DATA_PATH)

/**
 * 单实例锁（按 userData 目录区分，必须在设置 userData 之后、ready 之前）。
 * 第二个进程直接退出；已有进程在 second-instance 里恢复并聚焦控制面板（后台模式下重新创建窗口）。
 * 两个进程共享 settings.json 时会轮换同一个 refresh token 互踢（重放会撤销会话），且会出现两个托盘 / inbox watcher。
 */
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  // 未 ready、未初始化任何资源：直接退出，不走 before-quit 的同步关停流程
  app.exit(0)
}
else {
  app.on('second-instance', () => {
    desktopLogger.info(LOG_EVENTS.desktopSecondInstance, 'second instance launched; focusing existing window')
    if (app.isReady())
      showMainWindow()
  })
}

// Windows 系统通知要求 AppUserModelID 与 electron-builder appId 一致
if (process.platform === 'win32')
  app.setAppUserModelId('com.mbbrowser.desktop')

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock)
    return
  // 日志必须最先安装：后续 settings/平台检测失败才能落文件。
  installAppFileLogging()
  // 支持平台矩阵检测（docs/product.md「支持平台」）：不支持的平台弹窗提示后强制退出，后续初始化不再执行
  await guardSupportedPlatform()
  applyLaunchAtLogin(getSettings().launchAtLogin === true)
  installCrashReporting()
  // 清掉上次异常退出留下的导出明文（不阻塞启动）
  void sweepLeftoverPackageExports()
  registerIpcHandlers()
  // 网络临时故障的重试进度转发给 renderer
  installNetworkRetryBridge()
  // 新版本提示（查 GitHub Releases，不自动下载安装）
  installUpdateChecker()
  installAppMenu()
  configureTray(() => browserManager.getRunningInstances())
  setTrayRefresh(refreshTrayMenu)
  installTray()
  // 退出被拒（仍有实例）时恢复收件箱 watcher
  onShutdownCancelled(() => {
    if (isSessionActive(getSettings()))
      startInboxWatcher()
  })
  // 登录项以 --background 启动时不打开控制面板，只保留托盘 + 通知 watcher。
  // 必须在创建任何窗口之前进入后台模式，否则之后出现的任何窗口关闭时都会触发 window-all-closed → quit
  const loginItem = app.getLoginItemSettings()
  const startHidden = process.argv.includes('--background')
    || (process.platform === 'darwin' && loginItem.wasOpenedAtLogin === true && loginItem.wasOpenedAsHidden === true)
  if (startHidden)
    enterBackgroundMode()
  desktopLogger.info(LOG_EVENTS.desktopAppStart, 'desktop started', {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  })
  void refreshClientConfig()
  if (!startHidden)
    createMainWindow()
  if (isSessionActive(getSettings()))
    startInboxWatcher()

  app.on('activate', () => {
    createMainWindow()
  })

  // e2e：完整初始化后强制抛错，验证 desktop.init.fail 日志 + flush + 非零退出
  if (process.env.MB_BROWSER_E2E_INIT_FAIL === '1')
    throw new Error('forced init failure (e2e)')
}).catch(async (err) => {
  desktopLogger.error(LOG_EVENTS.desktopInitFail, 'desktop init failed', { err })
  await flushAppLogs()
  app.exit(1)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !isBackgroundMode())
    app.quit()
})

app.on('before-quit', (event) => {
  // 只有确认可以退出时才停 watcher；被拒的退出由 onShutdownCancelled 恢复其余服务
  if (shouldAllowQuit()) {
    stopInboxWatcher()
    return
  }

  if (isAppQuitSyncInProgress()) {
    event.preventDefault()
    return
  }

  event.preventDefault()
  void gracefulAppShutdown({ quitApp: true })
})

// Linux / macOS 关机或重启。preventDefault 请求系统等应用退出，随后必须尽快 quit（Electron powerMonitor 文档）
if (process.platform !== 'win32') {
  void app.whenReady().then(() => {
    powerMonitor.on('shutdown', (event?: { preventDefault?: () => void }) => {
      requestQuitForSessionEnd({
        event: event?.preventDefault ? { preventDefault: () => event.preventDefault!() } : undefined,
        canDelay: true,
      })
    })
  })
}

function requestGracefulQuit(): void {
  app.quit()
}

process.on('SIGINT', requestGracefulQuit)
// Windows 没有 SIGTERM；改用 SIGBREAK（Ctrl+Break）
if (process.platform !== 'win32')
  process.on('SIGTERM', requestGracefulQuit)
else
  process.on('SIGBREAK', requestGracefulQuit)
