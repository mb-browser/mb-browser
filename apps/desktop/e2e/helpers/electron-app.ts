import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import electronPath from 'electron'
import type { ElectronApplication, Page } from '@playwright/test'
import { _electron as electron } from '@playwright/test'
import type { E2eRuntimeState } from './runtime-state.js'

export interface DesktopLaunchOptions {
  runtime: E2eRuntimeState
  cdpPort: number
  desktopRoot: string
  /**
   * fake 不启动真实 Chromium，并使用缩短的同步/关停 timings。
   * 需要真实会话恢复的用例保持默认 'real'。
   */
  launcher?: 'fake' | 'real'
  /** 追加/覆盖给 Electron 的环境变量，用于单个用例调整 E2E 行为 */
  env?: Record<string, string>
  /** 追加给 Electron 的命令行参数（如 `--background`） */
  extraArgs?: string[]
}

function isPackagedSmoke(): boolean {
  return Boolean(process.env.E2E_DESKTOP_EXECUTABLE?.trim())
}

function desktopArgs(options: DesktopLaunchOptions): string[] {
  // 原生 Linux 全量：无 X11 时走 Wayland；VM 内 chrome-sandbox 未配置时禁用沙箱。
  // 两者都由矩阵脚本通过环境变量显式开启，不影响 Windows/macOS。
  const extraArgs: string[] = []
  if (process.platform === 'linux') {
    const ozone = process.env.E2E_DESKTOP_OZONE_PLATFORM
      ?? (process.env.WAYLAND_DISPLAY ? 'wayland' : undefined)
    if (ozone)
      extraArgs.push(`--ozone-platform=${ozone}`)
  }
  if (process.env.E2E_DESKTOP_NO_SANDBOX === '1')
    extraArgs.push('--no-sandbox')
  extraArgs.push(...(options.extraArgs ?? []))
  // 打包 smoke：AppImage/安装包二进制自带 app 路径，不能再传 '.'。
  return isPackagedSmoke() ? extraArgs : ['.', ...extraArgs]
}

function desktopExecutable(): string {
  return process.env.E2E_DESKTOP_EXECUTABLE?.trim()
    || (electronPath as unknown as string)
}

function desktopEnv(options: DesktopLaunchOptions): NodeJS.ProcessEnv {
  const { runtime, cdpPort } = options
  const fast = options.launcher === 'fake'
  return {
    ...process.env,
    MB_BROWSER_E2E: '1',
    MB_BROWSER_SETTINGS_PATH: runtime.settingsPath,
    MB_BROWSER_BROWSERS_DIR: runtime.browsersDir,
    MB_BROWSER_E2E_CDP_PORT: String(cdpPort),
    ...(fast ? {
      MB_BROWSER_E2E_FAKE_LAUNCHER: '1',
      MB_BROWSER_E2E_FAST_TIMINGS: '1',
    } : {}),
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    // 平台守卫在 E2E 下放行支持矩阵外的开发机（如 Intel Mac / Windows ARM64 / Debian）；用例可用 env 覆盖
    MB_BROWSER_E2E_ALLOW_UNSUPPORTED_PLATFORM: '1',
    // 单实例锁按 userData 区分——E2E 用 fixture 内的独立 userData，
    // 不与本机已安装 / 正在运行的 Desktop 抢锁；用例可用 env 覆盖
    MB_BROWSER_E2E_USER_DATA_PATH: join(runtime.fixtureDir, 'user-data'),
    ...options.env,
  }
}

export async function launchDesktopApp(options: DesktopLaunchOptions): Promise<ElectronApplication> {
  await mkdir(options.runtime.browsersDir, { recursive: true })
  return electron.launch({
    executablePath: desktopExecutable(),
    args: desktopArgs(options),
    cwd: options.desktopRoot,
    env: desktopEnv(options),
  })
}

/**
 * 用于“启动即退出”的用例：Playwright 的 electron.launch 需要 app 存活到 CDP 就绪，
 * 进程提前退出会表现为 session closed；这里直接 spawn，只等待退出码。
 */
export async function spawnDesktopProcess(options: DesktopLaunchOptions): Promise<ChildProcess> {
  await mkdir(options.runtime.browsersDir, { recursive: true })
  const child = spawn(desktopExecutable(), desktopArgs(options), {
    cwd: options.desktopRoot,
    env: desktopEnv(options),
    stdio: 'ignore',
  })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  return child
}

function isControlPanelPage(url: string): boolean {
  return url.includes('index.html') && !url.includes('dash.cloudflare.com')
}

async function waitForControlPanelWindow(app: ElectronApplication): Promise<Page> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    for (const page of app.windows()) {
      if (isControlPanelPage(page.url()))
        return page
    }

    try {
      const page = await app.waitForEvent('window', {
        predicate: p => isControlPanelPage(p.url()),
        timeout: Math.max(1_000, deadline - Date.now()),
      })
      return page
    }
    catch {
      // 继续轮询已有窗口
    }
  }

  const urls = app.windows().map(p => p.url()).join(', ')
  throw new Error(`Control panel window not found. Open windows: ${urls || '(none)'}`)
}

export async function waitForHomePage(app: ElectronApplication): Promise<Page> {
  const page = await waitForControlPanelWindow(app)
  page.on('console', msg => console.log(`[renderer] ${msg.text()}`))
  page.on('pageerror', err => console.error(`[renderer:error] ${err.message}`))

  await page.waitForLoadState('domcontentloaded')
  if (page.url().includes('#/login'))
    throw new Error('Desktop opened login page — check E2E settings seed / token')
  await page.getByRole('heading', { name: /Browsers|浏览器/ }).waitFor({ timeout: 60_000 })
  return page
}
