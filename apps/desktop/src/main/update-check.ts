import { app, BrowserWindow, net, shell } from 'electron'
import {
  latestReleaseApiUrl,
  parseLatestRelease,
  parseReleasesRepo,
  shouldNotifyUpdate,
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

function broadcast(notice: UpdateNotice): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('update:available', notice)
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
  broadcast(toNotice(found))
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

  const repo = parseReleasesRepo(import.meta.env.VITE_RELEASES_REPO)
  if (!repo || !app.isPackaged || timer)
    return
  setTimeout(() => void runCheck(repo), FIRST_CHECK_DELAY_MS).unref?.()
  timer = setInterval(() => void runCheck(repo), CHECK_INTERVAL_MS)
  timer.unref?.()
}
