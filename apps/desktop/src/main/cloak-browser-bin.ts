import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { LaunchErrorCode } from '@mb-browser/shared'
import { app } from 'electron'
import { binaryInfo } from 'cloakbrowser'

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

  constructor(message: string) {
    super(message)
    this.name = 'CloakBrowserBinaryError'
  }
}

interface CloakBrowserFileLock {
  path: string
  size: number
  sha256: string
}

interface CloakBrowserBrowserLock {
  version: string
  files: CloakBrowserFileLock[]
}

interface BinariesLock {
  cloakbrowserPackage?: string
  cloakbrowserBrowser?: Record<string, CloakBrowserBrowserLock>
}

// path:mtime:size -> 已校验摘要；进程内复用，文件变化会重算。
const verified = new Map<string, string>()

function resolveLockPath(): string | null {
  const candidates = [
    join(process.resourcesPath, 'binaries.lock.json'),
    join(app.getAppPath(), '..', '..', 'scripts', 'binaries.lock.json'),
  ]
  return candidates.find(path => existsSync(path)) ?? null
}

function readLock(): BinariesLock {
  const path = resolveLockPath()
  if (!path)
    throw new CloakBrowserBinaryError('binaries.lock.json missing; reinstall or run pnpm check:binaries')

  try {
    return JSON.parse(readFileSync(path, 'utf8')) as BinariesLock
  }
  catch (error) {
    throw new CloakBrowserBinaryError(`invalid binaries.lock.json (${path}): ${String(error)}`)
  }
}

function resolveInside(root: string, relativePath: string): string {
  const absolute = resolve(root, relativePath)
  const normalizedRoot = resolve(root)
  if (absolute !== normalizedRoot && !absolute.startsWith(`${normalizedRoot}${sep}`))
    throw new CloakBrowserBinaryError(`binaries.lock.json path escapes install dir: ${relativePath}`)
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
    throw new CloakBrowserBinaryError(`CloakBrowser file missing: ${path}`)

  const stat = statSync(path)
  if (stat.size !== expected.size) {
    throw new CloakBrowserBinaryError(
      `CloakBrowser file size mismatch (${path}): expected ${expected.size}, got ${stat.size}`,
    )
  }

  const cacheKey = `${stat.mtimeMs}:${stat.size}`
  if (verified.get(path) === cacheKey)
    return

  const actual = await sha256File(path)
  if (actual !== expected.sha256.toLowerCase()) {
    throw new CloakBrowserBinaryError(
      `CloakBrowser file sha256 mismatch (${path}): expected ${expected.sha256}, got ${actual}`,
    )
  }
  verified.set(path, cacheKey)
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

  const lock = readLock()
  const key = `${process.platform}-${process.arch}`
  const expected = lock.cloakbrowserBrowser?.[key]
  if (!expected) {
    throw new CloakBrowserBinaryError(
      `binaries.lock.json has no entry for ${key}; update scripts/binaries.lock.json`,
    )
  }
  if (info.version !== expected.version) {
    throw new CloakBrowserBinaryError(
      `CloakBrowser version mismatch: expected ${expected.version}, got ${info.version}`,
    )
  }
  if (info.tier !== 'free') {
    throw new CloakBrowserBinaryError(
      `CloakBrowser tier "${info.tier}" is not covered by binaries.lock.json; only the pinned free build is allowed`,
    )
  }

  const root = info.cacheDir
  for (const file of expected.files)
    await verifyFile(resolveInside(root, file.path), file)

  console.log(`[cloakbrowser] verified ${expected.files.length} binary file(s) for ${key} ${expected.version}`)
}