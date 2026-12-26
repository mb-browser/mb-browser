import { app, BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isTrustedAppUrl, resolveDevServerUrl } from '@mb-browser/shared'
import { closePanelToBackground, isAppShutdownInProgress, requestQuitForSessionEnd, shouldAllowQuit } from './app-shutdown.js'
import { tMain } from './locale.js'
import { showSystemNotification } from './system-notifications.js'

let mainWindow: BrowserWindow | null = null

function resolvePreloadPath(): string {
  const dir = join(__dirname, '../preload')
  // sandbox 需要 CommonJS preload，优先 index.cjs
  for (const name of ['index.cjs', 'index.js', 'index.mjs']) {
    const path = join(dir, name)
    if (existsSync(path))
      return path
  }
  return join(dir, 'index.js')
}

/**
 * 窗口图标：打包后 __dirname 是 app.asar/out/main，候选即 app.asar/resources/；
 * 开发态回落到 apps/desktop/resources/。装好的 exe 用嵌入图标，这里主要管开发态和未装机的运行。
 */
function resolveWindowIcon(): string | undefined {
  const candidates = [
    join(__dirname, '../../resources/app-icon.png'),
    join(__dirname, '../resources/app-icon.png'),
  ]
  return candidates.find(path => existsSync(path))
}

function attachCloseHandler(win: BrowserWindow): void {
  win.on('closed', () => {
    if (mainWindow === win)
      mainWindow = null
  })

  win.on('close', (event) => {
    if (shouldAllowQuit())
      return

    // 停止 / 同步进行中再点一次 X 时忽略本次关闭。放行的话窗口会先于 backgroundMode 置位被关掉，
    // window-all-closed 把「关到托盘」变成整个应用退出；收尾时窗口由 destroy() 关闭，不经过这里。
    if (isAppShutdownInProgress()) {
      event.preventDefault()
      return
    }

    event.preventDefault()
    console.log('[desktop] control panel close — stopping browsers, then staying in tray for notifications')
    void closePanelToBackground(win).then((closed) => {
      if (!closed) {
        console.warn('[desktop] background close aborted; keeping control panel open')
        return
      }
      if (process.env.MB_BROWSER_E2E !== '1') {
        showSystemNotification({
          title: tMain('background.title'),
          body: tMain('background.body'),
          dedupeKey: 'background-close',
        })
      }
    })
  })
}

/**
 * Windows 关机 / 重启 / 注销（待 Windows 实机验证）。
 * - `query-session-end`：还能推迟。有运行中 Browser 时请求系统稍等，并走正常退出流程（停止 + 同步）。
 * - `session-end`：已无法阻止，尽力而为地走同一流程。
 * 两个事件只发给窗口；后台模式没有窗口，但进入后台前 Browser 已全部停止。
 */
function attachSessionEndHandlers(win: BrowserWindow): void {
  if (process.platform !== 'win32')
    return
  win.on('query-session-end', (event) => {
    requestQuitForSessionEnd({ event, canDelay: true })
  })
  win.on('session-end', () => {
    requestQuitForSessionEnd({ canDelay: false })
  })
}

export function getMainWindow(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed())
    return mainWindow
  return null
}

export function showMainWindow(): void {
  const win = getMainWindow()
  if (win) {
    if (win.isMinimized())
      win.restore()
    win.show()
    win.focus()
    return
  }
  createMainWindow()
}

/** 需要用户注意时闪任务栏 / Dock 提示，不强行抢焦点。 */
export function flashMainWindowAttention(): void {
  if (process.platform === 'darwin') {
    app.dock?.bounce('informational')
    return
  }

  const win = getMainWindow()
  if (!win)
    return
  win.flashFrame(true)
  win.once('focus', () => {
    if (!win.isDestroyed())
      win.flashFrame(false)
  })
}

/** 聚焦主窗口并发送渲染进程事件；窗口未加载时等 did-finish-load。 */
export function focusMainWindowAndSend(channel: string, payload?: unknown): void {
  showMainWindow()
  const win = getMainWindow()
  if (!win)
    return

  const send = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send(channel, payload)
  }

  if (win.webContents.isLoading())
    win.webContents.once('did-finish-load', send)
  else
    send()
}

/**
 * 控制面板只加载应用自身页面。
 * - 新窗口一律拒绝（外链如需打开应走主进程 shell.openExternal）；
 * - 导航只允许应用自身 origin（开发服务器或打包后的 index.html）。
 */
function hardenWebContents(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedRendererUrl(url))
      event.preventDefault()
  })
}

export function rendererIndexPath(): string {
  return join(__dirname, '../renderer/index.html')
}

/** IPC 发送方 / 导航目标是否为应用自身的 renderer 页面。 */
export function isTrustedRendererUrl(url: string): boolean {
  return isTrustedAppUrl(url, {
    devServerUrl: devServerUrl(),
    rendererFileUrl: pathToFileURL(rendererIndexPath()).href,
    platform: process.platform,
  })
}

function devServerUrl(): string | null {
  return resolveDevServerUrl({ isPackaged: app.isPackaged, envUrl: process.env.ELECTRON_RENDERER_URL })
}

export function createMainWindow(): BrowserWindow {
  const existing = getMainWindow()
  if (existing)
    return existing

  const icon = resolveWindowIcon()
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    show: false,
    ...(icon ? { icon } : {}),
    autoHideMenuBar: process.platform !== 'darwin',
    backgroundColor: '#0f1117',
    webPreferences: {
      preload: resolvePreloadPath(),
      // preload 只用 contextBridge / ipcRenderer，可在沙箱内运行
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // 接管状态轮询 / 收件箱 UI 在窗口最小化时仍需保持节奏（默认后台节流会拖慢）
      backgroundThrottling: false,
    },
  })

  attachCloseHandler(win)
  attachSessionEndHandlers(win)
  hardenWebContents(win)

  win.on('ready-to-show', () => {
    win.show()
  })

  const devUrl = devServerUrl()
  if (devUrl) {
    void win.loadURL(devUrl)
  }
  else {
    void win.loadFile(rendererIndexPath())
  }

  mainWindow = win
  return win
}
