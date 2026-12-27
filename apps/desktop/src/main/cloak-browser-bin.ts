import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import {
  RUNTIME_REASON_STATE,
  summarizeErrorDetail,
  type LaunchErrorCode,
  type RuntimeComponentReason,
  type RuntimeComponentStatus,
} from '@mb-browser/shared'
import { binaryInfo, type BinaryInfo } from 'cloakbrowser'
import { type BinariesLock, type CloakBrowserFileLock, readBinariesLock } from './binaries-lock.js'

/**
 * 供应链：CloakBrowser 运行时完整性校验。
 *
 * `cloakbrowser` 在下载时验证签名 manifest + archive checksum；本模块在启动前
 * 再校验**已安装**的关键可执行文件（Windows chrome.exe/chrome.dll、macOS 入口 +
 * Chromium Framework、Linux chrome）与 `scripts/binaries.lock.json` 一致。
 * 这样安装后被替换的二进制不会进入启动链（fail-closed）。
 *
 * 缓存按 path + mtime + size；下载首次安装时 binaryInfo().installed=false，
 * 交由 cloakbrowser 下载/签名校验，下一次启动再进入本校验。
 * `CLOAKBROWSER_BINARY_PATH` 是用户显式本地回退，无法与 pin 匹配，只告警。
 */
export class CloakBrowserBinaryError extends Error {
  /** 稳定错误码，renderer 据此给出具体文案。 */
  readonly code = 'browser_binary_invalid' satisfies LaunchErrorCode

  /** 具体原因，供「本机运行环境状态」分类展示。 */
  constructor(message: string, readonly reason: RuntimeComponentReason = 'check_failed') {
    super(message)
    this.name = 'CloakBrowserBinaryError'
  }
}

// path:mtime:size -> 已校验摘要；进程内复用，文件变化会重算。
const verified = new Map<string, string>()

function readLock(): BinariesLock {
  try {
    return readBinariesLock()
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new CloakBrowserBinaryError(message, /missing/i.test(message) ? 'lock_missing' : 'lock_invalid')
  }
}

function resolveInside(root: string, relativePath: string): string {
  const absolute = resolve(root, relativePath)
  const normalizedRoot = resolve(root)
  if (absolute !== normalizedRoot && !absolute.startsWith(`${normalizedRoot}${sep}`))
    throw new CloakBrowserBinaryError(`binaries.lock.json path escapes install dir: ${relativePath}`, 'lock_invalid')
  return absolute
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })
}

async function verifyFile(path: string, expected: CloakBrowserFileLock): Promise<void> {
  if (!existsSync(path))
    throw new CloakBrowserBinaryError(`CloakBrowser file missing: ${path}`, 'file_missing')

  const stat = statSync(path)
  if (stat.size !== expected.size) {
    throw new CloakBrowserBinaryError(
      `CloakBrowser file size mismatch (${path}): expected ${expected.size}, got ${stat.size}`,
      'size_mismatch',
    )
  }

  const cacheKey = `${stat.mtimeMs}:${stat.size}`
  if (verified.get(path) === cacheKey)
    return

  const actual = await sha256File(path)
  if (actual !== expected.sha256.toLowerCase()) {
    throw new CloakBrowserBinaryError(
      `CloakBrowser file sha256 mismatch (${path}): expected ${expected.sha256}, got ${actual}`,
      'sha256_mismatch',
    )
  }
  verified.set(path, cacheKey)
}

/** 校验已安装的 pinned 构建；调用方已确认 installed。 */
async function verifyInstalled(info: BinaryInfo): Promise<number> {
  const lock = readLock()
  const key = `${process.platform}-${process.arch}`
  const expected = lock.cloakbrowserBrowser?.[key]
  if (!expected) {
    throw new CloakBrowserBinaryError(
      `binaries.lock.json has no entry for ${key}; update scripts/binaries.lock.json`,
      'platform_unsupported',
    )
  }
  if (info.version !== expected.version) {
    throw new CloakBrowserBinaryError(
      `CloakBrowser version mismatch: expected ${expected.version}, got ${info.version}`,
      'version_mismatch',
    )
  }
  if (info.tier !== 'free') {
    throw new CloakBrowserBinaryError(
      `CloakBrowser tier "${info.tier}" is not covered by binaries.lock.json; only the pinned free build is allowed`,
      'tier_mismatch',
    )
  }

  const root = info.cacheDir
  for (const file of expected.files)
    await verifyFile(resolveInside(root, file.path), file)
  return expected.files.length
}

/**
 * 校验当前已安装的 CloakBrowser；未安装时返回（首次下载路径）。
 * 失败抛 CloakBrowserBinaryError，调用方不得继续启动。
 */
export async function verifyCloakBrowserBinary(): Promise<void> {
  const override = process.env.CLOAKBROWSER_BINARY_PATH?.trim()
  if (override) {
    console.warn('[cloakbrowser] CLOAKBROWSER_BINARY_PATH set; skipping pinned binary sha256 verification')
    return
  }

  const info = binaryInfo()
  if (!info.installed || !info.binaryPath)
    return

  const count = await verifyInstalled(info)
  console.log(`[cloakbrowser] verified ${count} binary file(s) for ${process.platform}-${process.arch} ${info.version}`)
}

/**
 * 「本机运行环境状态」用：与启动前校验同一套规则，但不抛错，归类成状态。
 * 未下载不算故障：首次启动浏览器时由 cloakbrowser 下载并校验签名。
 */
export async function inspectCloakBrowserBinary(): Promise<RuntimeComponentStatus> {
  const override = process.env.CLOAKBROWSER_BINARY_PATH?.trim()
  if (override) {
    return existsSync(override)
      ? { id: 'browser_core', state: 'ok', version: null, reason: 'override_unverified', path: override }
      : {
          id: 'browser_core',
          state: 'missing',
          version: null,
          reason: 'file_missing',
          detail: `CLOAKBROWSER_BINARY_PATH points to a missing file: ${override}`,
          path: override,
        }
  }

  let info: BinaryInfo | null = null
  try {
    info = binaryInfo()
    if (!info.installed || !info.binaryPath)
      return { id: 'browser_core', state: 'missing', version: null, reason: 'not_downloaded', path: null }
    await verifyInstalled(info)
    return { id: 'browser_core', state: 'ok', version: info.version, path: info.binaryPath }
  }
  catch (error) {
    const reason: RuntimeComponentReason = error instanceof CloakBrowserBinaryError ? error.reason : 'check_failed'
    return {
      id: 'browser_core',
      state: RUNTIME_REASON_STATE[reason],
      version: info?.version ?? null,
      reason,
      detail: summarizeErrorDetail(error instanceof Error ? error.message : error, 400),
      path: info?.binaryPath ?? null,
    }
  }
}
