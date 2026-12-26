import type { BrowserContext, BrowserContextOptions } from 'playwright-core'
import type { BrowserLaunchConfig, ResolvedLaunchProxy, StartPhase } from '@mb-browser/shared'

export type CloakBrowserProxyOption = string | ResolvedLaunchProxy

export interface CloakBrowserLaunchFields {
  userAgent?: string
  proxy?: CloakBrowserProxyOption
  timezone?: string
  locale?: string
  geoip?: boolean
  humanize?: boolean
  viewport?: { width: number, height: number } | null
}

export function resolveLaunchProxy(config: BrowserLaunchConfig): CloakBrowserProxyOption | undefined {
  if (config.proxy?.server) {
    const server = config.proxy.server.includes('://')
      ? config.proxy.server
      : `http://${config.proxy.server}`
    const proxy: ResolvedLaunchProxy = { server }
    if (config.proxy.username)
      proxy.username = config.proxy.username
    if (config.proxy.password)
      proxy.password = config.proxy.password
    if (config.proxy.bypass)
      proxy.bypass = config.proxy.bypass
    return proxy
  }
  if (config.proxyConfig)
    return config.proxyConfig
  return undefined
}

export function buildCloakBrowserLaunchFields(config: BrowserLaunchConfig): CloakBrowserLaunchFields {
  const fields: CloakBrowserLaunchFields = {}

  if (config.userAgent)
    fields.userAgent = config.userAgent

  const proxy = resolveLaunchProxy(config)
  if (proxy)
    fields.proxy = proxy

  if (config.timezone)
    fields.timezone = config.timezone
  if (config.locale)
    fields.locale = config.locale
  if (config.geoip)
    fields.geoip = true
  if (config.humanize)
    fields.humanize = true
  if (config.viewport)
    fields.viewport = config.viewport

  return fields
}

export interface LaunchBrowserOptions {
  browserDir: string
  config: BrowserLaunchConfig
  storageState: unknown | null
  /** Desktop 启动细分进度（可选）。 */
  onProgress?: (phase: StartPhase) => void
}

export interface BrowserSession {
  context: BrowserContext
  pid: number | null
  /** 订阅用户关闭 CloakBrowser 的事件；返回用于停止轮询的 dispose。 */
  watchShutdown: (onShutdown: () => void) => () => void
  close(): Promise<void>
}

export interface BrowserLauncher {
  launch(options: LaunchBrowserOptions): Promise<BrowserSession>
}

export function buildLaunchArgs(config: BrowserLaunchConfig): string[] {
  const args = [
    '--fingerprint-storage-quota=500',
    // 主路径：复用 Chromium SessionRestore（标签列表 + 前台选中）
    '--restore-last-session',
    '--no-first-run',
    '--no-default-browser-check',
  ]
  if (config.fingerprintSeed)
    args.push(`--fingerprint=${config.fingerprintSeed}`)
  // CloakBrowser 只传 --lang/--fingerprint-locale，navigator.language 仍可能跟随系统；
  // 显式补 --accept-lang，让导航请求语言与 geo locale 一致（ADR-021）。
  if (config.locale)
    args.push(`--lang=${config.locale}`, `--accept-lang=${config.locale}`)
  // ADR-021 §3：有代理时阻断 WebRTC 走真实网卡（防 IP 泄漏）
  if (config.proxy || config.proxyConfig)
    args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
  // ADR-020：扩展目录来自启动前物化；--disable-extensions-except 保证只加载登记项
  if (config.extensionDirs && config.extensionDirs.length > 0) {
    const dirs = config.extensionDirs.join(',')
    args.push(`--disable-extensions-except=${dirs}`, `--load-extension=${dirs}`)
  }
  return args
}

/**
 * Playwright launchPersistentContext 会在 argv 末尾强制加 about:blank，
 * 与 --restore-last-session 叠在一起就会多一个空白标签再被关掉。
 * 经 CloakBrowser launchOptions.ignoreDefaultArgs 滤掉（须同时保留 Cloak 原 ignore）。
 */
export const CLOAK_IGNORE_DEFAULT_ARGS = [
  '--enable-automation',
  '--enable-unsafe-swiftshader',
  'about:blank',
] as const


export type { BrowserContextOptions }
