import { app, dialog, Menu, nativeImage, Notification, Tray } from 'electron'
import { mkdirSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  assertLicenseServerAllowed,
  configureNetworkRetry,
  getMachineFingerprint,
  onNetworkRetry,
  resolveLegacyMachineFingerprints,
  openPackageBrowser,
  PackageLaunchError,
  PackageLicenseClientError,
  readBrowserPackageManifest,
  resolvePackageRuntime,
  resolveShellLicenseConfig,
  resolveShellPackageRoot,
  resolveShellRuntimeOverrides,
  type PackageBrowserHandle,
  type PackageLaunchPhase,
} from '@mb-browser/core'
import { createStandaloneLauncher } from './cloak-launcher.js'
import { closeStartupWindow, focusStartupWindow, setStartupStatus, showStartupWindow } from './startup-window.js'

/**
 * ADR-022：单 Browser 独立应用（Windows 先行）。
 * 无登录、无同步、无渲染业务；启动前向许可服务申请授权，关闭时重新加密 profile。
 */

app.setName('MB Browser')
/**
 * AUMID 本身就是 toast 顶部显示的字符串：绿色包没有开始菜单快捷方式，shell 无从解析「显示名」，
 * 直接把 AUMID 原样印在通知上（如 `com.mbbrowser.standalone` → 通知顶部就是这个字符串；
 * 在 HKCU 的 AppUserModelId 键里写 DisplayName 也不生效，重启 explorer 后仍是原样）。
 * 所以要可读就用可读的 AUMID。exe / 安装包身份仍由 electron-builder 的 appId 决定。
 * 风险：微软规范要求 AUMID 不含空格，带空格目前在 Win11 上可用，属未文档化行为；
 * 所有导出包共用这一个 AUMID（通知中心里归在同一组）。系统不再接受时换成无空格的形式并重新验证显示名。
 */
const APP_USER_MODEL_ID = 'MB Browser'
if (process.platform === 'win32')
  app.setAppUserModelId(APP_USER_MODEL_ID)

// 每个导出包独立的 userData / 单实例锁；否则两个包会互相抢占。
try {
  const userData = join(packageRoot(), 'data', '.app')
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
}
catch {
  // 包目录不可写时由 main() 的 manifest 校验给出更明确的错误
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}
else {
  // 启动状态窗是本进程唯一的 Electron 窗口（浏览器是独立进程，托盘不算窗口）。
  // 不监听时 Electron 会在它关闭后默认 app.quit()——启动成功、状态窗自动关闭的那一刻就把刚打开的浏览器关掉。
  // 退出只走托盘 Quit / 状态窗关闭按钮 / 浏览器关闭这几条显式路径
  app.on('window-all-closed', () => {})

  app.on('second-instance', () => {
    // 许可校验（含网络重试）期间还没有浏览器窗口，告诉用户在启动中，而不是「已在运行」
    const options = {
      type: 'info' as const,
      title: 'MB Browser',
      message: handle
        ? 'This packaged browser is already running.'
        : 'This packaged browser is still starting (checking the license). Please wait.',
      buttons: ['OK'],
    }
    // 状态窗置顶：弹框挂在它上面，否则会被它盖住
    const parent = focusStartupWindow()
    void (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)).catch(() => {})
  })

  app.whenReady().then(main).catch((error) => {
    void showFatal(error)
  })
}

let handle: PackageBrowserHandle | null = null
let tray: Tray | null = null

/**
 * standalone 启动时没有窗口。许可服务连不上时按短节奏重试（单次 8s、退避 1/2/3s，最坏约 40s），
 * 期间用托盘提示和一次系统通知告诉用户在重试，而不是看起来像卡死。
 */
const ACTIVATION_TIMEOUT_MS = 8_000
/** 一次许可申请的总时限（含所有重试轮次），到时按连不上许可服务报错。 */
const ACTIVATION_TOTAL_TIMEOUT_MS = 45_000
const STANDALONE_RETRY_DELAYS_MS = [1000, 2000, 3000]
const STARTING_TOOLTIP = 'MB Browser — starting…'
let retryNotified = false
/**
 * 启动阶段（浏览器还没起来）用户点了 Quit：openPackageBrowser 不能中途取消，强退等同崩溃
 * （已解密的明文要等下次启动才清理、代理子进程可能成孤儿）。记下请求，启动完成后走正常关闭。
 */
let quitRequested = false

/**
 * 图标文件缺失或损坏时的兜底（16px 品牌色 droplet）。
 * 空图在 Windows 上等于「没有托盘」：启动阶段没有窗口，用户只会看到进程卡住、连退出菜单都没有。
 */
const FALLBACK_TRAY_PNG
  = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAEdSURBVDhPY2CgJXAv/5jgUfmhAl2cKOBe8j7BvezjfzAu/diALo8XuJa8T3Atef8fBRe/J84Qp8JXEc6Fb//jwPgNsc95reGQ//q7Q/7r/7iwff6LAHR9YGAff5/DNufFebucl//xYducF8/ts15KoOtnsMl4HmGT9eI/Mdg68zmmVywzns23ynj2nxhsmfHsPLp+BovUJ+8tUp/8Jxabxt9H9YZZ8qPrZsmP/hOLQWGGYoBJwoP5JgkP/hODjRMeYHrBOP6+g1Hcvf/EYMPYOxno+sFAP/rudP3ou//xYb2ou/vR9cGBfPx9Dt2I2+26kbf/Y8M6kbfn68ffF0DXhwF0gm5oaIfebNAOu7ldK+zmfhBbI+yaBbo6EAAAkwJPDhLGIikAAAAASUVORK5CYII='

/**
 * 托盘图标：macOS 用模板图（黑色 + alpha，系统按亮/暗自动反色），Windows/Linux 用彩色图
 * （深色任务栏上黑图标等于消失）。同目录的 `@2x` 由 nativeImage 自动合并成一个多 scaleFactor 图
 * （16×16 的 `tray.png` 会得到 getScaleFactors() = [1, 2]），高 DPI 下不用系统再缩一次。
 */
function trayIconPath(): string {
  const file = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'
  return app.isPackaged
    ? join(process.resourcesPath, file)
    : join(app.getAppPath(), 'resources', file)
}

function createTrayImage(): Electron.NativeImage {
  const path = trayIconPath()
  const image = nativeImage.createFromPath(path)
  if (!image.isEmpty()) {
    if (process.platform === 'darwin')
      image.setTemplateImage(true)
    void writeLog(`tray icon ${path} ${image.getSize().width}x${image.getSize().height} scales=${image.getScaleFactors().join('/')}`)
    return image
  }

  // 走到这里说明打包漏了 resources/tray*.png，或文件被破坏；用内嵌图兜底并留下证据
  void writeLog(`tray icon unusable: ${path} (using built-in fallback)`)
  const fallback = nativeImage.createFromDataURL(FALLBACK_TRAY_PNG)
  if (process.platform === 'darwin')
    fallback.setTemplateImage(true)
  return fallback
}

function ensureTray(): Tray | null {
  if (tray)
    return tray
  try {
    tray = new Tray(createTrayImage())
    tray.setToolTip(STARTING_TOOLTIP)
    // 启动阶段（许可校验可能在重试）也要能退出；浏览器启动后 installTray 换成完整菜单
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'MB Browser — starting…', enabled: false },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]))
  }
  catch (error) {
    void writeLog(`tray failed: ${describeError(error)}`)
  }
  return tray
}

/**
 * 启动阶段的状态文案。托盘图标在 Windows 11 上默认被收进「隐藏的图标」面板，
 * 系统通知在绿色包（没有快捷方式 / AUMID 未注册）里也可能被丢掉，所以启动状态必须同时写到这个窗口上。
 */
function phaseText(phase: PackageLaunchPhase): string {
  switch (phase) {
    case 'preflight': return 'Preparing…'
    case 'verifying_license': return 'Checking the license…'
    case 'recovering': return 'Recovering the previous session…'
    case 'decrypting': return 'Decrypting your profile…'
    case 'preparing_profile': return 'Preparing your profile…'
    case 'starting_proxy': return 'Starting the network proxy…'
    case 'launching_browser': return 'Opening the browser…'
    case 'running': return 'Running'
    case 'finalizing': return 'Finishing…'
  }
}

/**
 * 重试期间弹一次系统通知。Windows 上没有开始菜单快捷方式 / AUMID 未注册时 toast 会被系统丢掉，
 * 所以这里把「支持与否、是否真的 show 了」都写进日志，排查用户「没收到通知」时有据可查。
 */
function showRetryNotification(): void {
  if (!Notification.isSupported()) {
    void writeLog('retry notification skipped: notifications unsupported on this system')
    return
  }
  try {
    new Notification({
      title: 'MB Browser',
      body: 'The license server is not responding. Retrying — please wait.',
    }).show()
    void writeLog('retry notification shown')
  }
  catch (error) {
    void writeLog(`retry notification failed: ${describeError(error)}`)
  }
}

function watchLicenseRetries(): () => void {
  return onNetworkRetry((event) => {
    if (event.phase === 'retrying') {
      void writeLog(`license request retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs ?? 0}ms`)
      ensureTray()?.setToolTip(`MB Browser — connecting to the license server (retry ${event.attempt}/${event.maxAttempts})…`)
      setStartupStatus(`License server not responding — retry ${event.attempt}/${event.maxAttempts}…`)
      if (!retryNotified) {
        retryNotified = true
        showRetryNotification()
      }
      return
    }
    void writeLog(`license request ${event.phase} after ${event.attempt} retr${event.attempt === 1 ? 'y' : 'ies'}`)
    setStartupStatus('Verifying the license…')
    if (!handle)
      tray?.setToolTip(STARTING_TOOLTIP)
  })
}
let shuttingDown = false
let closeCompleted = false

// 打包后忽略 MB_PACKAGE_ROOT / MB_PACKAGE_LICENSE_PUBLIC_KEY / MB_PACKAGE_LICENSE_SERVER_ORIGIN
function packageRoot(): string {
  return resolveShellPackageRoot({
    isPackaged: app.isPackaged,
    env: process.env,
    resourcesPath: process.resourcesPath,
    cwd: process.cwd(),
  })
}

function licenseConfig() {
  return resolveShellLicenseConfig({
    isPackaged: app.isPackaged,
    env: process.env,
    builtIn: {
      publicKey: __MB_PACKAGE_LICENSE_PUBLIC_KEY__,
      serverOrigin: __MB_PACKAGE_LICENSE_SERVER_ORIGIN__,
    },
  })
}

async function writeLog(line: string): Promise<void> {
  try {
    const dir = join(app.getPath('userData'), 'logs')
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, 'standalone.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  }
  catch {
    // 诊断日志失败不影响启动
  }
}

function describeError(error: unknown): string {
  if (error instanceof PackageLaunchError && error.code === 'package_license_unusable_after_recovery') {
    return `Your license can no longer start the browser. The data left by the last session was re-encrypted and saved in the package folder.\n\n${error.message}`
  }
  if (error instanceof PackageLicenseClientError) {
    const server = error.serverCode ? ` / ${error.serverCode}` : ''
    return `License error (${error.code}${server}): ${error.message}`
  }
  if (error instanceof Error)
    return error.message
  return String(error)
}

async function showFatal(error: unknown): Promise<void> {
  const message = describeError(error)
  await writeLog(`fatal: ${message}`)
  // app.exit 不触发正常清理：先关掉状态窗、移除托盘图标，Windows 上不留幽灵图标
  closeStartupWindow()
  tray?.destroy()
  tray = null
  // 用户已经在启动阶段要求退出：不再弹「无法启动」
  if (quitRequested) {
    // app.exit 只是排队退出，不会中止当前函数：必须 return，否则仍会弹出同步模态框
    app.exit(0)
    return
  }
  dialog.showErrorBox('MB Browser cannot start', message)
  app.exit(1)
}

function installTray(input: {
  name: string
  claims: PackageBrowserHandle['license']
}): void {
  // 浏览器窗口已经出现了：状态窗完成使命，留着只会挡住用户
  closeStartupWindow()
  try {
    const current = ensureTray()
    if (!current)
      return
    const remaining = input.claims?.maxLaunches == null
      ? 'No launch limit'
      : `${Math.max(0, input.claims.maxLaunches - input.claims.launchCountAfter)} launch(es) left`
    const expiry = input.claims?.licenseExpiresAt
      ? `Expires ${input.claims.licenseExpiresAt.slice(0, 10)}`
      : 'No expiry'
    current.setToolTip(`${input.name}\n${remaining}\n${expiry}`)
    current.setContextMenu(Menu.buildFromTemplate([
      { label: input.name, enabled: false },
      { label: remaining, enabled: false },
      { label: expiry, enabled: false },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.quit()
        },
      },
    ]))
  }
  catch (error) {
    void writeLog(`tray failed: ${describeError(error)}`)
  }
}

async function shutdown(reason: string): Promise<void> {
  if (closeCompleted)
    return
  if (shuttingDown)
    return
  shuttingDown = true
  const active = handle
  if (!active) {
    closeCompleted = true
    app.quit()
    return
  }

  try {
    const result = await active.close()
    closeCompleted = true
    await writeLog(`closed reason=${reason} files=${result.fileCount} bytes=${result.plaintextBytes}`)
    closeStartupWindow()
    tray?.destroy()
    tray = null
    app.quit()
  }
  catch (error) {
    const message = describeError(error)
    await writeLog(`close failed reason=${reason}: ${message}`)
    // 置顶的状态窗会盖住无父窗口的报错框
    closeStartupWindow()
    dialog.showErrorBox(
      'MB Browser could not finish cleanly',
      `${message}\n\nYour local profile was left in place so it can be recovered on the next launch.`,
    )
    closeCompleted = true
    app.exit(2)
  }
}

async function main(): Promise<void> {
  const root = packageRoot()
  const manifest = await readBrowserPackageManifest(root)

  // 打包后的壳不认运行时下载 / 代理内核的环境变量覆盖
  const overrides = resolveShellRuntimeOverrides({ isPackaged: app.isPackaged, env: process.env })
  const runtime = manifest.runtime.cloakbrowser
  if (runtime) {
    const entry = await resolvePackageRuntime(root, runtime.entry)
    process.env.CLOAKBROWSER_BINARY_PATH = entry
  }
  else if (!overrides.allowRuntimeDownload) {
    throw new Error('This package is missing its bundled CloakBrowser runtime.')
  }

  const { publicKey, allowedServerOrigin } = licenseConfig()
  if (!publicKey)
    throw new Error('This build is missing the package license public key.')
  // manifest 是包内未认证的明文：许可服务地址必须与构建期注入的 origin 同源
  assertLicenseServerAllowed(manifest.license.serverUrl, allowedServerOrigin, app.isPackaged)

  const machineHash = await getMachineFingerprint()
  await writeLog(`starting package=${manifest.packageId} browser=${manifest.browserId}`)

  configureNetworkRetry({ delaysMs: STANDALONE_RETRY_DELAYS_MS })
  ensureTray()
  showStartupWindow({
    onRequestClose: () => {
      // 浏览器已经起来（状态窗本该已关闭）：走正常关闭
      if (handle) {
        void shutdown('app-quit')
        return
      }
      if (quitRequested)
        return
      quitRequested = true
      setStartupStatus('Quitting once startup finishes…')
      tray?.setToolTip('MB Browser — quitting once startup finishes…')
      void writeLog('startup window closed; quitting once startup finishes')
    },
  })
  app.on('before-quit', (event) => {
    if (closeCompleted)
      return
    event.preventDefault()
    if (!handle) {
      if (!quitRequested) {
        quitRequested = true
        void writeLog('quit requested during startup; closing once the browser is ready')
        tray?.setToolTip('MB Browser — quitting once startup finishes…')
        setStartupStatus('Quitting once startup finishes…')
      }
      return
    }
    if (!shuttingDown)
      void shutdown('app-quit')
  })
  const stopWatchingRetries = watchLicenseRetries()
  try {
    handle = await openPackageBrowser({
      packageRoot: root,
      publicKey,
      machineHash,
      getLegacyMachineHashes: () => resolveLegacyMachineFingerprints(),
      machineLabel: hostname(),
      appVersion: app.getVersion(),
      allowRebind: process.argv.includes('--rebind'),
      launcher: createStandaloneLauncher(),
      proxyCoreBinFallback: overrides.proxyCoreBin,
      activationTimeoutMs: ACTIVATION_TIMEOUT_MS,
      activationTotalTimeoutMs: ACTIVATION_TOTAL_TIMEOUT_MS,
      onProgress: (phase) => {
        void writeLog(`phase=${phase}`)
        setStartupStatus(phaseText(phase))
      },
    })
  }
  finally {
    stopWatchingRetries()
  }

  if (quitRequested) {
    await shutdown('app-quit')
    return
  }

  installTray({ name: manifest.browserName, claims: handle.license })

  void handle.waitForClose().then(() => shutdown('browser-closed'))
}