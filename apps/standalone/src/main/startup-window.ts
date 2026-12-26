import { app, BrowserWindow, screen } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 启动阶段的小状态窗。
 *
 * 为什么需要它：standalone 启动时还没有浏览器窗口，许可校验最坏要 45s（8s 超时 + 1/2/3s 退避）。
 * 这段时间原本唯一的反馈是托盘 tooltip 和一次系统通知，但两件事都不可靠：
 * - Windows 11 会把**新**托盘图标默认收进「隐藏的图标」面板（用户不点开就看不到）；
 * - 未安装的绿色包没有开始菜单快捷方式：toast 能显示，但系统可能按策略静默或收进通知中心，用户未必看得到。
 * 于是启动期看起来就像卡死。这里给一个不依赖上面两条的可见窗口：显示当前阶段、可以关（= 退出）。
 *
 * 注意：这是 standalone 进程里唯一的 Electron 窗口。它关闭时如果没人监听 `window-all-closed`，
 * Electron 会默认退出应用、把刚打开的浏览器一起关掉——index.ts 必须注册一个空监听。
 */

let win: BrowserWindow | null = null
let lastStatus = 'Starting…'
let allowClose = false
let onRequestClose: () => void = () => {}

function page(defaultStatus: string): string {
  // 内联页面：standalone 没有 renderer 构建产物，用 data URL 免掉额外打包步骤。
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>MB Browser</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 18px 20px; height: 100vh;
    display: flex; gap: 14px; align-items: flex-start;
    font: 13px/1.5 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    color: #0f172a; background: #f8fafc; overflow: hidden;
  }
  .logo { flex: none; width: 34px; height: 34px; border-radius: 9px; display: grid; place-items: center;
    background: linear-gradient(180deg, #4c7cf5, #2a55d8); }
  .logo svg { width: 18px; height: 18px; display: block; }
  .body { min-width: 0; }
  h1 { margin: 0 0 2px; font-size: 13px; font-weight: 600; letter-spacing: .01em; }
  #status { margin: 0; color: #334155; }
  .hint { margin: 10px 0 0; color: #64748b; font-size: 11.5px; }
  .dot { display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 50%;
    background: #4c7cf5; vertical-align: 1px; animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: .25; } 50% { opacity: 1; } }
</style>
</head>
<body>
  <div class="logo" aria-hidden="true">
    <svg viewBox="0 0 16 16" fill="none"><path d="M8 1.2c2.4 2.6 4.6 5 4.6 7.6A4.6 4.6 0 1 1 3.4 8.8C3.4 6.2 5.6 3.8 8 1.2Z" fill="#fff" fill-opacity=".95"/></svg>
  </div>
  <div class="body">
    <h1>MB Browser</h1>
    <p id="status"><span class="dot"></span><span id="status-text">${defaultStatus}</span></p>
    <p class="hint">This window closes by itself once the browser opens. Closing it cancels the launch.</p>
  </div>
  <script>
    window.__mbSetStatus = function (text) {
      var el = document.getElementById('status-text')
      if (el) el.textContent = text
    }
  </script>
</body>
</html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

export interface StartupWindowOptions {
  /** 用户点了关闭：调用方决定「记下退出请求」还是「立即走正常关闭」。 */
  onRequestClose: () => void
}

/** 窗口图标：exe 图标由 electron-builder 嵌入，这里管开发态和任务栏悬停预览。 */
function resolveWindowIcon(): string | undefined {
  const path = app.isPackaged
    ? join(process.resourcesPath, 'app-icon.png')
    : join(app.getAppPath(), 'resources', 'app-icon.png')
  return existsSync(path) ? path : undefined
}

export function showStartupWindow(options: StartupWindowOptions): BrowserWindow | null {
  if (win && !win.isDestroyed())
    return win
  onRequestClose = options.onRequestClose
  allowClose = false
  lastStatus = 'Starting…'

  const width = 420
  const height = 172
  // 贴着通知区（右下）出现：用户找托盘的位置就在那儿
  const area = screen.getPrimaryDisplay().workArea
  const icon = resolveWindowIcon()
  const created = new BrowserWindow({
    width,
    height,
    x: Math.max(area.x, area.x + area.width - width - 24),
    y: Math.max(area.y, area.y + area.height - height - 24),
    show: false,
    frame: true,
    ...(icon ? { icon } : {}),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: 'MB Browser — starting…',
    backgroundColor: '#f8fafc',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  })
  created.setMenuBarVisibility(false)
  // 静态页面，不该有任何导航或新窗口：一律拒绝
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.on('will-navigate', event => event.preventDefault())
  created.once('ready-to-show', () => {
    if (!created.isDestroyed())
      created.showInactive()
  })
  created.on('close', (event) => {
    if (allowClose)
      return
    event.preventDefault()
    onRequestClose()
  })
  created.on('closed', () => {
    if (win === created)
      win = null
  })
  created.webContents.on('did-finish-load', () => applyStatus())
  void created.loadURL(page(lastStatus)).catch(() => {})

  win = created
  return created
}

function applyStatus(): void {
  if (!win || win.isDestroyed())
    return
  // 页面可能还没加载完：executeJavaScript 在页面主世界执行，失败就等 did-finish-load 再来一次
  void win.webContents
    .executeJavaScript(`window.__mbSetStatus && window.__mbSetStatus(${JSON.stringify(lastStatus)})`)
    .catch(() => {})
}

export function setStartupStatus(status: string): void {
  lastStatus = status
  if (!win || win.isDestroyed())
    return
  applyStatus()
  if (win.getTitle() !== `MB Browser — ${status}`)
    win.setTitle(`MB Browser — ${status}`)
}

/**
 * 把状态窗提到前面并返回它，供弹框挂在它上面（状态窗置顶，无父窗口的弹框会被它盖住）。
 * 没有状态窗时返回 null。
 */
export function focusStartupWindow(): BrowserWindow | null {
  if (!win || win.isDestroyed())
    return null
  win.show()
  return win
}

export function closeStartupWindow(): void {
  if (!win || win.isDestroyed()) {
    win = null
    return
  }
  allowClose = true
  win.destroy()
  win = null
}
