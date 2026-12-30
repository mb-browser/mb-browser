import { randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  BrowserPackageLaunchConfigV1,
  BrowserPackageManifestV1,
  BrowserPackagePayloadIndexV1,
  BrowserPackageRuntimeEntry,
  BrowserPlatform,
} from '@mb-browser/shared'
import {
  BROWSER_PACKAGE_EXTENSIONS_DIR,
  BROWSER_PACKAGE_FORMAT,
  BROWSER_PACKAGE_INDEX_FILE,
  BROWSER_PACKAGE_LAUNCH_CONFIG_FILE,
  BROWSER_PACKAGE_PROFILE_DIR,
  BROWSER_PACKAGE_STORAGE_STATE_FILE,
  isBrowserPlatform,
} from '@mb-browser/shared'
import { shouldExcludeBrowserSyncPath } from '../sync/exclude-paths.js'
import {
  clearPlaintextPayload,
  encryptPayload,
  type PayloadWriteResult,
} from './payload.js'
import { createExportTempDir } from './export-cleanup.js'
import { resolvePackagePaths, writeBrowserPackageLicenseKey, writeBrowserPackageManifest } from './manifest.js'
import { readFreeDiskBytes, requiredDiskBytes, type FreeDiskBytes } from './disk-space.js'
import { packageLaunchNeedsProxyCore } from './launch.js'

/**
 * ADR-022：本地组装导出包。
 * 只做“把本地已冻结的数据写成加密包”；许可签发、锁、pull 由上层编排。
 */

export type PackageExportErrorCode =
  | 'package_root_not_empty'
  | 'package_source_missing'
  | 'package_extension_invalid'
  | 'package_storage_state_invalid'
  | 'package_launch_config_invalid'
  | 'package_export_proxy_core_missing'
  | 'package_lease_not_implemented'
  /** 临时目录或输出目录所在卷空间不足。 */
  | 'package_disk_space_insufficient'
  /** 导出被中止（应用退出等）；明文与半成品已清理。 */
  | 'package_export_aborted'

export class PackageExportError extends Error {
  constructor(
    readonly code: PackageExportErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'PackageExportError'
  }
}

/** 在耗时步骤之间调用；中止后尽快走到 finally 清理明文。 */
export function throwIfExportAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw new PackageExportError('package_export_aborted', 'package export was aborted')
}

export interface BrowserPackageLicenseSnapshot {
  id: string
  serverUrl: string
  maxLaunches: number | null
  expiresAt: string | null
  mode: 'strict' | 'lease'
  leaseSeconds: number
  leaseLaunches: number
}

export interface BrowserPackageRuntimeSnapshot {
  cloakbrowser: BrowserPackageRuntimeEntry | null
  proxyCore: BrowserPackageRuntimeEntry | null
}

export interface BuildBrowserPackageInput {
  packageRoot: string
  /** 导出端 Browser 元数据。 */
  browser: {
    id: string
    name: string
    platform: BrowserPlatform
    chromiumVersion?: string | null
  }
  license: BrowserPackageLicenseSnapshot
  licenseKey: string
  /** 32 字节 payload key；服务端只保留 KEK 包装副本。 */
  dek: Buffer
  /** 本地 `browsers/<id>` 目录。 */
  sourceBrowserDir: string
  /** 已物化的扩展目录；sha256 必须匹配目录名。 */
  extensions: Array<{ sha256: string, dir: string }>
  /** 跨机登录权威源；没有则为 null。 */
  storageState: unknown | null
  launchConfig: BrowserPackageLaunchConfigV1
  runtime?: BrowserPackageRuntimeSnapshot
  appVersion: string
  sourceMachineId: string
  packageId?: string
  now?: number
  /** 测试注入：替换加密实现（模拟加密中途失败）。 */
  encryptPayloadImpl?: typeof encryptPayload
  /** 明文 staging 的父目录；默认系统临时目录。 */
  stagingParent?: string
  /** 中止导出（应用退出）。 */
  signal?: AbortSignal
}

export interface BuildBrowserPackageResult {
  manifest: BrowserPackageManifestV1
  index: BrowserPackagePayloadIndexV1
  payload: PayloadWriteResult
}

function safeRelative(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized))
    throw new PackageExportError('package_launch_config_invalid', `launch path is absolute: ${value}`)
  const parts = normalized.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..'))
    throw new PackageExportError('package_launch_config_invalid', `launch path escapes data root: ${value}`)
  return normalized
}

export async function assertEmptyPackageRoot(packageRoot: string): Promise<void> {
  try {
    const entries = await readdir(packageRoot)
    if (entries.length > 0)
      throw new PackageExportError('package_root_not_empty', `package root is not empty: ${packageRoot}`)
  }
  catch (error) {
    if (error instanceof PackageExportError)
      throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await mkdir(packageRoot, { recursive: true })
      return
    }
    throw error
  }
}

async function copyBrowserProfile(source: string, target: string, signal?: AbortSignal): Promise<void> {
  const sourceInfo = await stat(source).catch(() => null)
  if (!sourceInfo || !sourceInfo.isDirectory())
    throw new PackageExportError('package_source_missing', `browser profile not found: ${source}`)

  async function walk(sourceDir: string, targetDir: string, relativeDir: string): Promise<void> {
    const entries = await readdir(sourceDir, { withFileTypes: true })
    for (const entry of entries) {
      throwIfExportAborted(signal)
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      if (shouldExcludeBrowserSyncPath(relativePath))
        continue
      const sourcePath = join(sourceDir, entry.name)
      const targetPath = join(targetDir, entry.name)
      if (entry.isDirectory()) {
        await mkdir(targetPath, { recursive: true })
        await walk(sourcePath, targetPath, relativePath)
        continue
      }
      if (entry.isFile()) {
        await mkdir(dirname(targetPath), { recursive: true })
        await copyFile(sourcePath, targetPath)
      }
      // symlink 等一律跳过，避免导出时穿透到 profile 外。
    }
  }

  await mkdir(target, { recursive: true })
  await walk(source, target, '')
}

async function copyDirectory(source: string, target: string, signal?: AbortSignal): Promise<void> {
  const info = await stat(source).catch(() => null)
  if (!info || !info.isDirectory())
    throw new PackageExportError('package_extension_invalid', `extension dir not found: ${source}`)
  await mkdir(target, { recursive: true })
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    throwIfExportAborted(signal)
    const sourcePath = join(source, entry.name)
    const targetPath = join(target, entry.name)
    if (entry.isDirectory()) {
      await copyDirectory(sourcePath, targetPath, signal)
      continue
    }
    if (entry.isFile())
      await copyFile(sourcePath, targetPath)
  }
}

async function directoryBytes(dir: string): Promise<number> {
  let total = 0
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory())
      total += await directoryBytes(path)
    else if (entry.isFile())
      total += (await stat(path).catch(() => null))?.size ?? 0
  }
  return total
}

/**
 * 签发许可之前的本地检查。任何一项失败都不应在服务端留下许可。
 * - 输出目录为空（不存在则创建）；
 * - 源 profile 存在；
 * - 临时目录（明文 staging）与输出目录（密文）所在卷都放得下 profile。
 */
export async function preflightPackageExport(input: {
  packageRoot: string
  sourceBrowserDir: string
  stagingParent?: string
  freeDiskBytes?: FreeDiskBytes
  /** 测试注入：两个路径是否在同一个卷；默认比较 `stat().dev`。 */
  sameVolume?: (left: string, right: string) => Promise<boolean>
}): Promise<void> {
  const packageRoot = resolve(input.packageRoot)
  await assertEmptyPackageRoot(packageRoot)
  const info = await stat(input.sourceBrowserDir).catch(() => null)
  if (!info || !info.isDirectory())
    throw new PackageExportError('package_source_missing', `browser profile not found: ${input.sourceBrowserDir}`)

  const plaintextBytes = await directoryBytes(input.sourceBrowserDir)
  const stagingParent = input.stagingParent ?? tmpdir()
  // 明文 staging 与密文输出在同一个卷时两份数据同时存在，余量要合并计算
  const shared = await (input.sameVolume ?? isSameVolume)(stagingParent, packageRoot).catch(() => false)
  const targets: Array<[string, number]> = shared
    ? [[packageRoot, requiredDiskBytes(plaintextBytes) + plaintextBytes]]
    : [[stagingParent, requiredDiskBytes(plaintextBytes)], [packageRoot, requiredDiskBytes(plaintextBytes)]]
  for (const [target, required] of targets) {
    const free = await readFreeDiskBytes(target, input.freeDiskBytes)
    if (free != null && free < required) {
      throw new PackageExportError(
        'package_disk_space_insufficient',
        `not enough free disk space at ${target} (need ${required} bytes, have ${free})`,
      )
    }
  }
}

async function isSameVolume(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([stat(left), stat(right)])
  return a.dev === b.dev
}

/** 失败时清空本次写入的输出目录内容（入口已断言输出目录原本为空）。 */
async function clearPackageRoot(packageRoot: string): Promise<void> {
  const entries = await readdir(packageRoot).catch(() => [] as string[])
  for (const name of entries)
    await rm(join(packageRoot, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
}

export async function buildBrowserPackage(
  input: BuildBrowserPackageInput,
): Promise<BuildBrowserPackageResult> {
  if (!isBrowserPlatform(input.browser.platform))
    throw new PackageExportError('package_launch_config_invalid', 'browser platform is invalid')
  const dek = Buffer.from(input.dek)
  if (dek.byteLength !== 32)
    throw new PackageExportError('package_launch_config_invalid', 'DEK must be 32 bytes')

  const packageRoot = resolve(input.packageRoot)
  await assertEmptyPackageRoot(packageRoot)
  throwIfExportAborted(input.signal)

  const packageId = input.packageId ?? randomUUID()
  const paths = resolvePackagePaths(packageRoot)

  // 明文（profile、storage-state、含代理密钥的 launch 配置）只放在系统临时目录下的私有目录，
  // 密文直接写入输出目录；无论成败都清理 staging，失败时清空输出目录。
  const stagingDir = await createExportTempDir(input.stagingParent ?? tmpdir(), 'mb-export-stage-')
  const staging = stagingDir.path
  const dataRoot = join(staging, 'data')
  let succeeded = false
  try {
    const launchConfig: BrowserPackageLaunchConfigV1 = {
      format: 1,
      launch: input.launchConfig.launch,
      proxyProfile: input.launchConfig.proxyProfile,
      extensionDirs: input.launchConfig.extensionDirs.map(safeRelative),
      sourcePlatform: input.browser.platform,
      sourceMachineId: input.sourceMachineId,
    }
    if (launchConfig.sourcePlatform !== input.launchConfig.sourcePlatform)
      throw new PackageExportError('package_launch_config_invalid', 'launch config platform mismatch')

    // 1. 复制冻结 profile（排除缓存与同步本地状态）
    const targetProfile = join(dataRoot, BROWSER_PACKAGE_PROFILE_DIR, input.browser.id)
    await copyBrowserProfile(input.sourceBrowserDir, targetProfile, input.signal)

    // 2. 扩展：内容寻址目录
    for (const extension of input.extensions) {
      if (!/^[0-9a-f]{64}$/.test(extension.sha256))
        throw new PackageExportError('package_extension_invalid', `invalid extension sha256: ${extension.sha256}`)
      if (!launchConfig.extensionDirs.includes(`${BROWSER_PACKAGE_EXTENSIONS_DIR}/${extension.sha256}`))
        throw new PackageExportError('package_launch_config_invalid', `extension dir is not referenced: ${extension.sha256}`)
      await copyDirectory(
        extension.dir,
        join(dataRoot, BROWSER_PACKAGE_EXTENSIONS_DIR, extension.sha256),
        input.signal,
      )
    }

    // 3. 跨机登录权威源
    if (input.storageState !== null && input.storageState !== undefined) {
      const path = join(dataRoot, ...BROWSER_PACKAGE_STORAGE_STATE_FILE.split('/'))
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `${JSON.stringify(input.storageState)}\n`, { encoding: 'utf8', mode: 0o600 })
    }

    // 4. 冻结启动配置（含代理密钥，随后整体加密）
    const launchPath = join(dataRoot, ...BROWSER_PACKAGE_LAUNCH_CONFIG_FILE.split('/'))
    await mkdir(dirname(launchPath), { recursive: true })
    await writeFile(launchPath, `${JSON.stringify(launchConfig, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })

    // 5. 加密 payload：明文在 staging，密文写到输出目录的 data；随后立即清掉明文
    throwIfExportAborted(input.signal)
    const payload = await (input.encryptPayloadImpl ?? encryptPayload)({
      dataRoot,
      key: dek,
      packageId,
      outputRoot: paths.dataRoot,
      signal: input.signal,
    }).catch((error) => {
      // 加密循环抛的是 signal.reason；统一成导出错误码
      throwIfExportAborted(input.signal)
      throw error
    })
    await clearPlaintextPayload(dataRoot)
    throwIfExportAborted(input.signal)

    const manifest: BrowserPackageManifestV1 = {
      format: BROWSER_PACKAGE_FORMAT,
      packageId,
      browserId: input.browser.id,
      browserName: input.browser.name,
      createdAt: new Date(input.now ?? Date.now()).toISOString(),
      source: {
        platform: input.browser.platform,
        machineId: input.sourceMachineId,
        appVersion: input.appVersion,
        chromiumVersion: input.browser.chromiumVersion ?? null,
      },
      license: {
        id: input.license.id,
        serverUrl: input.license.serverUrl.replace(/\/+$/, ''),
        maxLaunches: input.license.maxLaunches,
        expiresAt: input.license.expiresAt,
        mode: input.license.mode,
        leaseSeconds: input.license.leaseSeconds,
        leaseLaunches: input.license.leaseLaunches,
      },
      payload: {
        algorithm: 'aes-256-gcm',
        indexFile: BROWSER_PACKAGE_INDEX_FILE,
        fileCount: payload.fileCount,
        plaintextBytes: payload.plaintextBytes,
        ciphertextBytes: payload.ciphertextBytes,
      },
      runtime: input.runtime ?? { cloakbrowser: null, proxyCore: null },
      requirements: { proxyCore: packageLaunchNeedsProxyCore(input.launchConfig) },
      install: { pinned: true },
    }

    await writeBrowserPackageManifest({ packageRoot, manifest })
    await writeBrowserPackageLicenseKey(packageRoot, input.licenseKey)
    succeeded = true
    return { manifest, index: payload.index, payload }
  }
  finally {
    dek.fill(0)
    await stagingDir.release()
    await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
    if (!succeeded)
      await clearPackageRoot(packageRoot)
  }
}

/** 测试/诊断：生成随机 DEK（生产由许可服务返回）。 */
export function generatePackageDekForTests(): Buffer {
  return randomBytes(32)
}