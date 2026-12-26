import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

/**
 * `scripts/binaries.lock.json` 的读取与 CloakBrowser 版本锁定。
 *
 * 本模块**不能 import `cloakbrowser`**：库在加载时就读取 `CLOAKBROWSER_DOWNLOAD_URL`，
 * 版本锁定必须在它加载前写进环境变量（见 cloak-pin-env.ts）。
 */

export interface CloakBrowserFileLock {
  path: string
  size: number
  sha256: string
}

/**
 * 上游没有为该版本发布 SHA256SUMS.sig 时的例外（目前只有 linux-arm64 的 145）。
 * cloakbrowser 的官方下载路径强制要求签名，只能改走「自建镜像」模式：
 * 用同源 SHA256SUMS 校验压缩包，再由我们在首次启动前校验解包后的文件哈希。
 */
export interface CloakBrowserUnsignedUpstream {
  /** 下载根地址，库会请求 `<downloadUrl>/chromium-v<version>/<archive>` */
  downloadUrl: string
  /** 记录用：人工核对过的压缩包 sha256（库只用同源 SHA256SUMS 校验） */
  archiveSha256: string
}

export interface CloakBrowserBrowserLock {
  version: string
  unsignedUpstream?: CloakBrowserUnsignedUpstream
  files: CloakBrowserFileLock[]
}

export interface BinariesLock {
  cloakbrowserPackage?: string
  cloakbrowserBrowser?: Record<string, CloakBrowserBrowserLock>
}

export class BinariesLockError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BinariesLockError'
  }
}

export function resolveBinariesLockPath(): string | null {
  const candidates = [
    join(process.resourcesPath ?? '', 'binaries.lock.json'),
    join(app.getAppPath(), '..', '..', 'scripts', 'binaries.lock.json'),
  ]
  return candidates.find(path => existsSync(path)) ?? null
}

export function readBinariesLock(): BinariesLock {
  const path = resolveBinariesLockPath()
  if (!path)
    throw new BinariesLockError('binaries.lock.json missing; reinstall or run pnpm check:binaries')
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as BinariesLock
  }
  catch (error) {
    throw new BinariesLockError(`invalid binaries.lock.json (${path}): ${String(error)}`)
  }
}

/** Chromium 版本串的主版本号；解析不了返回 0。 */
export function chromiumMajor(version: string): number {
  const match = /^(\d+)\./.exec(version.trim())
  return match ? Number.parseInt(match[1]!, 10) : 0
}

/**
 * 计算要写入的 CloakBrowser 环境变量（纯函数，便于测试）。
 *
 * - 所有平台锁定同一个 Chromium 主版本（ADR-024），否则一个平台写过的 profile
 *   在主版本更旧的平台上会被拒绝打开；这里只按 lock 写 `CLOAKBROWSER_VERSION`。
 * - 用户显式设置了 `CLOAKBROWSER_BINARY_PATH`（本地浏览器回退）时不干预。
 * - 已有的同名变量（开发者手动覆盖）不覆盖。
 */
export function cloakBrowserPinEnv(
  lock: BinariesLock,
  platformKey: string,
  env: Record<string, string | undefined>,
): Record<string, string> {
  if (env.CLOAKBROWSER_BINARY_PATH?.trim())
    return {}
  const entry = lock.cloakbrowserBrowser?.[platformKey]
  if (!entry?.version)
    return {}

  const out: Record<string, string> = {}
  if (!env.CLOAKBROWSER_VERSION?.trim())
    out.CLOAKBROWSER_VERSION = entry.version
  if (entry.unsignedUpstream?.downloadUrl && !env.CLOAKBROWSER_DOWNLOAD_URL?.trim())
    out.CLOAKBROWSER_DOWNLOAD_URL = entry.unsignedUpstream.downloadUrl
  return out
}
