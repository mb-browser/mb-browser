import { stopActiveProxyTests } from '@mb-browser/core'
import { app, BrowserWindow, type BrowserWindow as BrowserWindowType } from 'electron'
import { flushAppLogs } from './app-log.js'
import { browserManager } from './browser-manager.js'
import { abortPackageExportsForQuit } from './package-exports.js'
import { markAppShuttingDown, unmarkAppShuttingDown } from './shutdown-state.js'
import { destroyTray } from './tray.js'

let panelCloseSyncInProgress = false
let appQuitSyncInProgress = false
let quitPassAllowed = false
/** 关闭控制面板后保持后台运行（托盘 + 收件箱通知），直到显式 Quit。 */
let backgroundMode = false

const INSTANCE_DRAIN_TIMEOUT_MS = 180_000

/** 退出被拒后恢复后台服务（inbox watcher）；由 index.ts 注册，避免循环依赖。 */
const shutdownCancelledHandlers: Array<() => void> = []

export function onShutdownCancelled(handler: () => void): void {
  shutdownCancelledHandlers.push(handler)
}

function cancelShutdown(): void {
  unmarkAppShuttingDown()
  for (const handler of shutdownCancelledHandlers) {
    try {
      handler()
    }
    catch (err) {
      console.error('[desktop] shutdown-cancelled handler failed:', err)
    }
  }
}

export function isAppShutdownInProgress(): boolean {
  return panelCloseSyncInProgress || appQuitSyncInProgress
}

export function isBackgroundMode(): boolean {
  return backgroundMode
}

/**
 * `--background` / 登录项隐藏启动时，在创建任何窗口之前进入后台模式，
 * 否则此后任何窗口作为最后一个窗口关闭时，window-all-closed 都会让应用退出。
 */
export function enterBackgroundMode(): void {
  backgroundMode = true
}

function closeAllWindows(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed())
      win.destroy()
  }
}

export interface GracefulAppShutdownOptions {
  /** 等所有实例停止后关闭控制面板窗口。 */
  windowToClose?: BrowserWindowType | null
  /** 等所有实例停止后退出整个 Electron 应用。 */
  quitApp?: boolean
}

async function waitForAllInstancesClosed(): Promise<boolean> {
  const deadline = Date.now() + INSTANCE_DRAIN_TIMEOUT_MS
  let lastLogged = -1

  while (Date.now() < deadline) {
    const active = browserManager.getRunningInstances()
    if (active.length === 0)
      return true

    if (active.length !== lastLogged) {
      lastLogged = active.length
      const summary = active.map(i => `${i.browserId}(${i.status})`).join(', ')
      console.log(`[desktop] waiting for ${active.length} instance(s): ${summary}`)
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }

  const remaining = browserManager.getRunningInstances()
  if (remaining.length > 0) {
    console.error(`[desktop] ${remaining.length} instance(s) still active after timeout`)
    return false
  }
  return true
}

async function stopAllBrowserInstancesSequentially(): Promise<void> {
  const initial = browserManager.getRunningInstances()
  if (initial.length === 0)
    return

  console.log(`[desktop] stopping ${initial.length} browser instance(s) one by one…`)
  await browserManager.stopAllInstances()

  let drained = await waitForAllInstancesClosed()
  if (!drained) {
    console.warn('[desktop] sync timeout — closing remaining instances without cloud upload')
    await browserManager.stopAllInstances({ skipSync: true })
    drained = await waitForAllInstancesClosed()
  }

  if (!drained) {
    const remaining = browserManager.getRunningInstances()
    for (const inst of remaining) {
      await browserManager.stopInstance(inst.instanceId, { skipSync: true, source: 'shutdown' }).catch(() => {})
    }
    await waitForAllInstancesClosed()
  }

  console.log('[desktop] all browser instances closed')
}

async function runShutdownWork(options: GracefulAppShutdownOptions): Promise<void> {
  // 代理测试的临时内核不归 BrowserManager 管，单独停
  await stopActiveProxyTests()
  await stopAllBrowserInstancesSequentially()

  // 仍有实例没停下来时这次退出会被拒绝，窗口必须留着——否则用户面对的是没有界面却仍在运行的 Browser
  if (browserManager.getRunningInstances().length > 0)
    return

  const win = options.windowToClose
  if (win && !win.isDestroyed())
    win.destroy()

  closeAllWindows()
}

/**
 * 关闭控制面板但保持 Electron / 托盘 / 收件箱 watcher 运行。
 * 先停止并同步所有 Browser（保持「关窗即停浏览器」语义），再销毁窗口。
 * 返回 false 表示仍有实例未停止，调用方应保持窗口。
 */
export async function closePanelToBackground(windowToClose: BrowserWindowType): Promise<boolean> {
  if (panelCloseSyncInProgress || appQuitSyncInProgress)
    return false
  panelCloseSyncInProgress = true
  try {
    await stopAllBrowserInstancesSequentially()
    const remaining = browserManager.getRunningInstances()
    if (remaining.length > 0) {
      console.error(`[desktop] refusing background close: ${remaining.length} instance(s) still active`)
      return false
    }
    backgroundMode = true
    if (!windowToClose.isDestroyed())
      windowToClose.destroy()
    return true
  }
  catch (err) {
    console.error('[desktop] background close failed:', err)
    return false
  }
  finally {
    panelCloseSyncInProgress = false
  }
}

async function finishQuit(): Promise<void> {
  // 下面的强制退出不会等导出的 finally；先中止并等它清掉明文
  await abortPackageExportsForQuit()
  destroyTray()
  await flushAppLogs()
  quitPassAllowed = true
  app.quit()

  setTimeout(() => {
    if (!quitPassAllowed)
      return
    console.log('[desktop] forcing process exit')
    void flushAppLogs(200).finally(() => app.exit(0))
  }, 1500)
}

/**
 * 依次关闭每个 Browser 实例（保存 + 同步），然后退出 Electron。
 */
export async function gracefulAppShutdown(options: GracefulAppShutdownOptions = {}): Promise<void> {
  const quitting = options.quitApp === true

  if (quitting) {
    if (quitPassAllowed) {
      app.quit()
      return
    }
    if (appQuitSyncInProgress)
      return
    appQuitSyncInProgress = true
  }
  else if (panelCloseSyncInProgress) {
    return
  }
  else {
    panelCloseSyncInProgress = true
  }

  markAppShuttingDown()

  try {
    await runShutdownWork(options)

    const remaining = browserManager.getRunningInstances()
    if (remaining.length > 0) {
      console.error(`[desktop] refusing to exit: ${remaining.length} instance(s) still active`)
      if (quitting)
        appQuitSyncInProgress = false
      cancelShutdown()
      return
    }

    if (quitting)
      await finishQuit()
  }
  catch (err) {
    console.error('[desktop] shutdown failed:', err)
    const remaining = browserManager.getRunningInstances()
    if (quitting) {
      if (remaining.length === 0) {
        await finishQuit()
      }
      else {
        appQuitSyncInProgress = false
        cancelShutdown()
      }
    }
    else if (remaining.length > 0) {
      cancelShutdown()
    }
  }
  finally {
    if (!quitting)
      panelCloseSyncInProgress = false
  }
}

/**
 * 操作系统要结束会话（关机 / 重启 / 注销）时进入正常退出流程。
 * `canDelay` 表示系统还接受推迟：有运行中 Browser 才推迟，没有就不拦——用户可能随后取消关机，不该因此把应用退掉。
 */
export function requestQuitForSessionEnd(input: { event?: { preventDefault: () => void }, canDelay: boolean }): void {
  if (quitPassAllowed)
    return
  const running = browserManager.getRunningInstances().length
  if (input.canDelay) {
    if (running === 0)
      return
    input.event?.preventDefault()
  }
  console.log(`[desktop] OS session ending — stopping ${running} browser instance(s) before exit`)
  app.quit()
}

export function shouldAllowQuit(): boolean {
  return quitPassAllowed
}

export function isAppQuitSyncInProgress(): boolean {
  return appQuitSyncInProgress && !quitPassAllowed
}
