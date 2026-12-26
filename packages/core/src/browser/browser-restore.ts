import { access, copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { BrowserPlatform } from '@mb-browser/shared'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { SyncClient } from '../sync/client.js'
import { coreChild } from '../diagnostics/logger.js'
import { extractBundleTarGzip } from '../sync/bundle-tar.js'
import { assertSafeLocalId } from '../sync/safe-path.js'
import { isBrowserProcessRunning } from './process-exit.js'
import {
  planPortableAuth,
  quarantineForeignCookieStore,
  readCookiePlatform,
  resolveCurrentCookiePlatform,
  writeCookiePlatform,
  type PortableAuthMode,
} from './portable-auth.js'

/**
 * --restore-last-session 使用的 Chromium 会话文件。
 * 空的 `Default/Sessions/` 目录不算有会话（否则预检会 hard-fail 阻断 Start）。
 */
export async function hasSavedSessionData(browserDir: string): Promise<boolean> {
  const fileMarkers = [
    join(browserDir, 'Default', 'Last Session'),
    join(browserDir, 'Default', 'Current Session'),
  ]
  for (const path of fileMarkers) {
    try {
      const info = await stat(path)
      if (info.isFile())
        return true
    }
    catch {
      // 尝试下一个标记
    }
  }

  const sessionsDir = join(browserDir, 'Default', 'Sessions')
  try {
    const names = await readdir(sessionsDir)
    for (const name of names) {
      if (name.startsWith('.'))
        continue
      try {
        const info = await stat(join(sessionsDir, name))
        if (info.isFile())
          return true
      }
      catch {
        // 跳过不可读条目
      }
    }
  }
  catch {
    // 缺少 Sessions/ 目录
  }
  return false
}

/** path → `${mtimeMs}:${size}`；用于关窗后判断 Session 是否已刷盘。 */
export type SessionDiskFingerprint = Map<string, string>

export type SessionFlushWaitResult = 'process-exited' | 'session-flushed' | 'timeout'

async function listSessionFingerprintPaths(browserDir: string): Promise<string[]> {
  const defaultDir = join(browserDir, 'Default')
  const paths = [
    join(defaultDir, 'Last Session'),
    join(defaultDir, 'Current Session'),
    join(defaultDir, 'Last Tabs'),
    join(defaultDir, 'Current Tabs'),
  ]
  try {
    const names = await readdir(join(defaultDir, 'Sessions'))
    for (const name of names) {
      if (name.startsWith('.'))
        continue
      paths.push(join(defaultDir, 'Sessions', name))
    }
  }
  catch {
    // Sessions/ 可能尚不存在
  }
  return paths
}

/** 采集 Session 相关文件的 mtime/size 指纹。 */
export async function captureSessionDiskFingerprint(
  browserDir: string,
): Promise<SessionDiskFingerprint> {
  const map: SessionDiskFingerprint = new Map()
  for (const path of await listSessionFingerprintPaths(browserDir)) {
    try {
      const info = await stat(path)
      if (info.isFile())
        map.set(path, `${info.mtimeMs}:${info.size}`)
    }
    catch {
      // 文件可能刚被替换/删除
    }
  }
  return map
}

export function sessionDiskFingerprintChanged(
  before: SessionDiskFingerprint,
  after: SessionDiskFingerprint,
): boolean {
  const keys = new Set([...before.keys(), ...after.keys()])
  for (const key of keys) {
    if (before.get(key) !== after.get(key))
      return true
  }
  return false
}

/** Tabs/Last Tabs 是否已更新；只写 Session 不足以恢复标签。 */
export function sessionDiskTabsChanged(
  before: SessionDiskFingerprint,
  after: SessionDiskFingerprint,
): boolean {
  const keys = new Set([...before.keys(), ...after.keys()])
  for (const key of keys) {
    const name = basename(key)
    if (!name.startsWith('Tabs_') && name !== 'Last Tabs')
      continue
    if (before.get(key) !== after.get(key))
      return true
  }
  return false
}

/** 诊断用：列出 Session 相关文件的大小/mtime；超时时帮助判断是“没写”还是“写得慢”。 */
export async function describeSessionDiskState(browserDir: string): Promise<string> {
  const entries: string[] = []
  for (const path of await listSessionFingerprintPaths(browserDir)) {
    try {
      const info = await stat(path)
      if (info.isFile())
        entries.push(`${basename(path)}=${info.size}B@${new Date(info.mtimeMs).toISOString()}`)
    }
    catch {
      // 文件不存在
    }
  }
  return entries.length > 0 ? entries.join(', ') : '(no session files)'
}

/**
 * Chromium 正常退出时会把最新 Sessions/Session_*、Tabs_* 提升为 Last Session/Last Tabs；
 * 被强制 terminate 时不会。这里手动提升最新一对，避免下次启动“有 Session 数据但恢复不出标签”。
 */
export async function promoteLatestSessionFiles(browserDir: string): Promise<boolean> {
  const defaultDir = join(browserDir, 'Default')
  const sessionsDir = join(defaultDir, 'Sessions')
  let names: string[]
  try {
    names = await readdir(sessionsDir)
  }
  catch {
    return false
  }

  const newest = async (prefix: string): Promise<string | null> => {
    let best: { path: string, mtimeMs: number } | null = null
    for (const name of names) {
      if (name.startsWith('.') || !name.startsWith(prefix))
        continue
      const path = join(sessionsDir, name)
      try {
        const info = await stat(path)
        if (!info.isFile())
          continue
        if (!best || info.mtimeMs > best.mtimeMs)
          best = { path, mtimeMs: info.mtimeMs }
      }
      catch {
        // 文件可能刚被替换
      }
    }
    return best?.path ?? null
  }

  const session = await newest('Session_')
  if (!session)
    return false
  const tabs = await newest('Tabs_')
  const lastSessionPath = join(defaultDir, 'Last Session')
  const lastTabsPath = join(defaultDir, 'Last Tabs')
  if (!tabs) {
    // 只有 Session、没有 Tabs：若已有完整快照，不要用半个 Session 覆盖它。
    try {
      await access(lastSessionPath)
      await access(lastTabsPath)
      return false
    }
    catch {
      // 没有完整快照，允许仅提升 Session
    }
  }
  try {
    const last = await stat(lastSessionPath)
    const sessionInfo = await stat(session)
    if (last.mtimeMs >= sessionInfo.mtimeMs)
      return false
  }
  catch {
    // Last Session 不存在 → 需要提升
  }

  // Chromium 退出前常仍持有 Session/Tabs 句柄（扩展会拉长关停窗口）：短退避重试，
  // 仍被占用则放弃本次提升，交给 terminate 之后的 promote 路径处理。
  try {
    await copyFileWithRetry(session, lastSessionPath)
    if (tabs)
      await copyFileWithRetry(tabs, lastTabsPath)
  }
  catch {
    return false
  }
  return true
}

async function copyFileWithRetry(
  from: string,
  to: string,
  attempts = 3,
  delayMs = 250,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await copyFile(from, to)
      return
    }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
      if (!retryable || attempt === attempts - 1)
        throw err
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

/**
 * 关窗后等待：进程自行退出（1B），或 Session 指纹相对 baseline 变化（1C）。
 * 超时仍返回 timeout，由调用方决定是否 terminate。
 */
export async function waitForSessionFlushOrProcessExit(
  browserDir: string,
  options: {
    baseline: SessionDiskFingerprint
    maxWaitMs?: number
    pollMs?: number
    /** 必须看到 Tabs/Last Tabs 更新才算刷盘完成（避免只写 Session 就提前 terminate）。 */
    requireTabsChange?: boolean
  },
): Promise<SessionFlushWaitResult> {
  const maxWaitMs = options.maxWaitMs ?? 4_000
  const pollMs = options.pollMs ?? 200
  const { baseline, requireTabsChange = false } = options
  const deadline = Date.now() + maxWaitMs

  while (Date.now() < deadline) {
    if (!(await isBrowserProcessRunning(browserDir)))
      return 'process-exited'

    const current = await captureSessionDiskFingerprint(browserDir)
    if (sessionDiskFingerprintChanged(baseline, current)
      && (!requireTabsChange || sessionDiskTabsChanged(baseline, current))) {
      return 'session-flushed'
    }

    await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  if (!(await isBrowserProcessRunning(browserDir)))
    return 'process-exited'

  const finalFp = await captureSessionDiskFingerprint(browserDir)
  if (sessionDiskFingerprintChanged(baseline, finalFp))
    return 'session-flushed'

  return 'timeout'
}

/** launchPersistentContext 写入的 Chromium user-data 标记。 */
export async function hasLocalBrowserData(browserDir: string): Promise<boolean> {
  for (const marker of ['Default', 'Local State']) {
    try {
      await access(join(browserDir, marker))
      return true
    }
    catch {
      // 尝试下一个标记
    }
  }
  return false
}

/**
 * 无 head 但有 bundle 的遗留数据：直接解包。没有 bundle 返回 false。
 * 下载或解包失败抛出——吞掉会以解到一半的目录启动，Stop 再把它推成 head。
 */
export async function restoreBrowserBundleIfAvailable(
  sync: SyncClient,
  browserId: string,
  browserDir: string,
): Promise<boolean> {
  assertSafeLocalId('browserId', browserId)
  const bundleDir = join(browserDir, '..', 'bundles')
  await mkdir(bundleDir, { recursive: true })
  const tarPath = join(bundleDir, `${browserId}-restore.tar.gz`)

  const downloaded = await sync.downloadBundle(browserId, tarPath)
  if (!downloaded)
    return false

  try {
    await extractBundleTarGzip(tarPath, browserDir)
    coreChild({ phase: 'BrowserRestore', browserId }).info(LOG_EVENTS.browserRestoreSuccess, 'restored bundle')
    return true
  }
  catch (err) {
    coreChild({ phase: 'BrowserRestore', browserId }).error(LOG_EVENTS.browserRestoreFail, 'failed to extract bundle', { err })
    throw err
  }
  finally {
    await rm(tarPath, { force: true }).catch(() => {})
  }
}

export interface PrepareBrowserDirForLaunchOptions {
  /** 默认 `resolveNodePlatform(process.platform)`。 */
  platform?: BrowserPlatform
}

export interface PrepareBrowserDirForLaunchResult {
  useLocalSession: boolean
  storageState: unknown | null
  /** 跨 OS：已隔离密文 Cookie，并用云端 storageState 作为登录权威源。 */
  portableAuthMode: PortableAuthMode
  /** 供 UI 提示：已尝试用 portable auth 恢复登录。 */
  portableAuthRestored: boolean
}

/**
 * 准备启动目录。
 * - 空目录：bundle → 否则 storageState
 * - 已有 profile：同 OS 用本地 Cookies；跨 OS 隔离密文 Cookie 并下载 storageState 注入
 *
 * storageState 下载失败（非 404）一律抛出，由调用方中止启动；
 * 跨 OS 分支先下载成功再隔离 Cookie，失败时本地目录不动。
 */
export async function prepareBrowserDirForLaunch(
  sync: SyncClient,
  browserId: string,
  browserDir: string,
  options?: PrepareBrowserDirForLaunchOptions,
): Promise<PrepareBrowserDirForLaunchResult> {
  const platform = options?.platform ?? resolveCurrentCookiePlatform()
  await mkdir(browserDir, { recursive: true })

  let useLocalSession = await hasLocalBrowserData(browserDir)
  if (!useLocalSession) {
    const restored = await restoreBrowserBundleIfAvailable(sync, browserId, browserDir)
    if (restored)
      useLocalSession = true
  }

  // 空目录：仅 storageState（无 profile Cookies）
  if (!useLocalSession) {
    const storageState = await sync.downloadStorageState(browserId)
    return {
      useLocalSession: false,
      storageState,
      portableAuthMode: storageState ? 'inject' : 'none',
      portableAuthRestored: Boolean(storageState),
    }
  }

  const recorded = await readCookiePlatform(browserDir)
  const plan = planPortableAuth(recorded, platform)

  // 无戳记：尝试软注入云端 storageState（升级前 profile / 首次跨 OS），不 quarantine
  if (!recorded) {
    const storageState = await sync.downloadStorageState(browserId)
    if (storageState) {
      return {
        useLocalSession: true,
        storageState,
        portableAuthMode: 'inject',
        portableAuthRestored: true,
      }
    }
    await writeCookiePlatform(browserDir, platform)
    return {
      useLocalSession: true,
      storageState: null,
      portableAuthMode: 'none',
      portableAuthRestored: false,
    }
  }

  // 同 OS：本地 Cookies 权威
  if (plan.mode === 'none') {
    return {
      useLocalSession: true,
      storageState: null,
      portableAuthMode: 'none',
      portableAuthRestored: false,
    }
  }

  // 跨 OS：下载 portable storageState 成功（含「云端没有」）之后才隔离密文 Cookie
  const storageState = await sync.downloadStorageState(browserId)
  if (plan.quarantineCookies)
    await quarantineForeignCookieStore(browserDir)

  return {
    useLocalSession: true,
    storageState,
    portableAuthMode: 'inject',
    portableAuthRestored: Boolean(storageState),
  }
}
