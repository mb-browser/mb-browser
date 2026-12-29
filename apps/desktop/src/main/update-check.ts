import { app, BrowserWindow, net, shell } from 'electron'
import {
  latestReleaseApiUrl,
  parseLatestRelease,
  parseReleasesRepo,
  releasePageUrl,
  repoPageUrl,
  shouldNotifyUpdate,
  SOURCE_REPO,
} from '@mb-browser/shared'
import { secureHandle } from './ipc/secure-handle.js'
import { getSettings, updateSettings } from './settings-store.js'

/**
 * 应用内新版本提示（不是自动更新）：定期查 GitHub `releases/latest`，
 * 有更新版本时通知 renderer 显示提示条，用户点「下载」后在系统浏览器打开 Release 页面。
 * 安装包未签名，暂不做下载安装（见 desktop-release-hardening.md §5）。
 */

export interface UpdateNotice {
  currentVersion: string
  version: string
}

/** 服务端要求更高的客户端协议（426 client_upgrade_required）：必须升级才能继续使用。 */
export interface UpgradeRequiredNotice {
  currentVersion: string
  /** 构建时配置了发布仓库才能给出下载入口（自建部署的构建可能没有）。 */
  canDownload: boolean
}

const FIRST_CHECK_DELAY_MS = 30_000
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000

export type FetchJson = (url: string) => Promise<unknown>

/** 一次检查：返回要提示的版本，或 null（无更新 / 已忽略 / 请求失败）。 */
export async function checkForUpdate(options: {
  repo: string
  currentVersion: string
  dismissedVersion?: string | null
  fetchJson: FetchJson
}): Promise<{ version: string, url: string } | null> {
  let body: unknown
  try {
    body = await options.fetchJson(latestReleaseApiUrl(options.repo))
  }
  catch {
    return null
  }
  const latest = parseLatestRelease(options.repo, body)
  if (!latest || !shouldNotifyUpdate(options.currentVersion, latest, options.dismissedVersion))
    return null
  return latest
}

// 用 Chromium 网络栈：跟随系统代理，与用户浏览器一致
async function fetchJsonWithNet(url: string): Promise<unknown> {
  const response = await net.fetch(url, {
    headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'mb-browser-desktop' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok)
    throw new Error(`HTTP ${response.status}`)
  return response.json()
}

let pending: { version: string, url: string } | null = null
let timer: ReturnType<typeof setInterval> | null = null

function toNotice(release: { version: string }): UpdateNotice {
  return { currentVersion: app.getVersion(), version: release.version }
}

function broadcast(channel: 'update:available' | 'update:required', notice: UpdateNotice | UpgradeRequiredNotice | null): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send(channel, notice)
    }
    catch {
      // webContents 可能在检查与发送之间被销毁
    }
  }
}

async function runCheck(repo: string): Promise<void> {
  const found = await checkForUpdate({
    repo,
    currentVersion: app.getVersion(),
    dismissedVersion: getSettings().dismissedUpdateVersion,
    fetchJson: fetchJsonWithNet,
  })
  if (!found || found.version === pending?.version)
    return
  pending = found
  console.log(`[update] new version available: ${found.version}`)
  broadcast('update:available', toNotice(found))
}

const releasesRepo = (): string | null => parseReleasesRepo(import.meta.env.VITE_RELEASES_REPO)
let upgradeRequired = false

function upgradeRequiredNotice(): UpgradeRequiredNotice {
  return { currentVersion: app.getVersion(), canDownload: releasesRepo() !== null }
}

/** 任一 IPC 调用收到 client_upgrade_required 时调用（见 ipc/wrap.ts）；只通知一次。 */
export function reportClientUpgradeRequired(): void {
  if (upgradeRequired)
    return
  upgradeRequired = true
  console.log('[update] server requires a newer client')
  broadcast('update:required', upgradeRequiredNotice())
}

/** 错误带 client_upgrade_required（ApiHttpError / SessionLoginError 都有 code）时上报。 */
export function noteClientUpgradeRequired(err: unknown): void {
  if ((err as { code?: unknown } | null)?.code === 'client_upgrade_required')
    reportClientUpgradeRequired()
}

/** 切换服务器后：新服务器可能接受当前版本，撤掉提示（再收到 426 会重新提示）。 */
export function clearClientUpgradeRequired(): void {
  if (!upgradeRequired)
    return
  upgradeRequired = false
  broadcast('update:required', null)
}

export interface AboutInfo {
  version: string
}

/**
 * 设置页「关于」的外链：renderer 只传链接种类，地址在主进程拼好，传不进任意 URL。
 * 版本发布页优先用构建配置的发布仓库，没配置（自建、开发构建）时用上游仓库。
 */
export function aboutLinkUrl(link: unknown): string | null {
  if (link === 'source')
    return repoPageUrl(SOURCE_REPO)
  if (link === 'releases')
    return releasePageUrl(releasesRepo() ?? SOURCE_REPO)
  return null
}

/**
 * 构建变量 `VITE_RELEASES_REPO` 未设置（自建部署、开发环境）时不检查。
 * renderer 只能拿到版本号；打开的地址由主进程保存，renderer 传不进任意 URL。
 */
export function installUpdateChecker(): void {
  secureHandle('update:get', () => (pending ? toNotice(pending) : null))
  secureHandle('update:dismiss', () => {
    if (pending)
      updateSettings({ dismissedUpdateVersion: pending.version })
    pending = null
  })
  secureHandle('update:open', async () => {
    if (pending)
      await shell.openExternal(pending.url)
  })
  secureHandle('update:required-get', () => (upgradeRequired ? upgradeRequiredNotice() : null))
  secureHandle('about:get', (): AboutInfo => ({ version: app.getVersion() }))
  secureHandle('about:open', async (_event, link: unknown) => {
    const url = aboutLinkUrl(link)
    if (url)
      await shell.openExternal(url)
  })
  secureHandle('update:open-latest', async () => {
    const repo = releasesRepo()
    if (repo)
      await shell.openExternal(releasePageUrl(repo))
  })

  const repo = releasesRepo()
  if (!repo || !app.isPackaged || timer)
    return
  setTimeout(() => void runCheck(repo), FIRST_CHECK_DELAY_MS).unref?.()
  timer = setInterval(() => void runCheck(repo), CHECK_INTERVAL_MS)
  timer.unref?.()
}
