import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type {
  BrowserLaunchConfig,
  BrowserPackageLaunchConfigV1,
  BrowserPackageManifestV1,
  PackageLicenseSummary,
} from '@mb-browser/shared'
import { LOG_EVENTS, resolveNodePlatform } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { materializeBrowserExtensions } from '../browser/extensions-materialize.js'
import { startProxyCore, type ProxyCoreHandle } from '../browser/proxy-core.js'
import {
  resolveAutoGeoForProxy,
  resolveLaunchConfigFromApi,
} from '../browser/resolve-launch-config.js'
import { coreChild } from '../diagnostics/logger.js'
import { createExportTempDir, type ExportTempDir } from './export-cleanup.js'
import { assertSafeLocalId } from '../sync/safe-path.js'
import { buildBrowserPackage, PackageExportError, preflightPackageExport, throwIfExportAborted } from './export.js'
import type { FreeDiskBytes } from './disk-space.js'
import type { encryptPayload } from './payload.js'
import type { BrowserPackageRuntimeSnapshot } from './export.js'

/**
 * ADR-022：导出编排。
 * 停止且同步完成的 Browser → 短锁 → 读配置/扩展/storageState → 签发许可 → 组装加密包。
 * 不 pull：导出的是本机冻结状态；Desktop 导出前应先 Stop（Stop 会先上传）。
 */

export type ExportPackagePhase =
  | 'checking'
  | 'locking'
  | 'reading_config'
  | 'materializing_extensions'
  | 'downloading_storage_state'
  | 'creating_license'
  | 'building_package'
  | 'done'

export interface ExportBrowserPackageLicenseInput {
  maxLaunches?: number | null
  expiresAt?: string | null
  mode?: 'strict' | 'lease'
  leaseSeconds?: number
  leaseLaunches?: number
  bindMode?: 'single' | 'none'
  note?: string | null
}

export interface ExportBrowserPackageOptions {
  api: ApiClient
  browserId: string
  /** Desktop/CLI 的 browsers 根目录；源 profile = `<browsersDir>/<browserId>`。 */
  browsersDir: string
  /** 新包目录；必须不存在或为空。 */
  packageRoot: string
  license: ExportBrowserPackageLicenseInput
  appVersion: string
  sourceMachineId: string
  chromiumVersion?: string | null
  runtime?: BrowserPackageRuntimeSnapshot
  /** 开发/桌面注入；打包环境应返回随包 mihomo。 */
  getProxyCoreBin?: () => string | null | undefined
  fetchImpl?: typeof globalThis.fetch
  onProgress?: (phase: ExportPackagePhase) => void
  /** Desktop 传入：确认本机没有运行中的实例。 */
  assertNotRunning?: () => Promise<void>
  /** 测试注入：可用磁盘字节数。 */
  freeDiskBytes?: FreeDiskBytes
  /** 测试注入：替换加密实现。 */
  encryptPayloadImpl?: typeof encryptPayload
  /**
   * 中止导出（Desktop 退出时）。在各阶段之间与逐文件复制 / 加密时检查，
   * 中止后走正常的失败清理：删 staging、清输出目录、撤销许可、释放锁。
   */
  signal?: AbortSignal
  /** 明文 staging / 扩展缓存 / 代理临时目录的父目录；默认系统临时目录。 */
  tempRoot?: string
}

export interface ExportBrowserPackageResult {
  manifest: BrowserPackageManifestV1
  license: PackageLicenseSummary
  warnings: string[]
}

/**
 * 导出失败且撤销许可也失败时，原始错误上会带这个许可 id——
 * 服务端留下了一张未使用但有效的许可，需要到 Admin 手动吊销。
 */
export function getOrphanedPackageLicenseId(error: unknown): string | null {
  const id = (error as { orphanedLicenseId?: unknown } | null)?.orphanedLicenseId
  return typeof id === 'string' && id ? id : null
}

export async function exportBrowserPackage(
  options: ExportBrowserPackageOptions,
): Promise<ExportBrowserPackageResult> {
  const progress = (phase: ExportPackagePhase) => {
    // 已成功写完的包不因为最后一刻的中止而报失败
    if (phase !== 'done')
      throwIfExportAborted(options.signal)
    options.onProgress?.(phase)
  }
  const tempRoot = options.tempRoot ?? tmpdir()
  const instanceId = randomUUID()
  const packageId = randomUUID()
  const warnings: string[] = []

  progress('checking')
  await options.assertNotRunning?.()
  // 本地检查全部在加锁、签发许可之前
  if ((options.license.mode ?? 'strict') !== 'strict') {
    throw new PackageExportError(
      'package_lease_not_implemented',
      'lease mode is not implemented in the packaged client yet; use strict',
    )
  }
  // browserId 来自 renderer / CLI，拼本地路径前校验
  assertSafeLocalId('browserId', options.browserId)
  const sourceBrowserDir = join(options.browsersDir, options.browserId)
  await preflightPackageExport({
    packageRoot: options.packageRoot,
    sourceBrowserDir,
    stagingParent: options.tempRoot,
    freeDiskBytes: options.freeDiskBytes,
  })

  progress('locking')
  await options.api.acquireLock({
    browserId: options.browserId,
    instanceId,
    ttlSeconds: 1800,
  })

  let extensionCache: string | null = null
  let extensionTemp: ExportTempDir | null = null
  let proxyCore: ProxyCoreHandle | null = null
  let dek: Buffer | null = null
  let createdLicenseId: string | null = null
  let succeeded = false

  try {
    progress('reading_config')
    const browser = await options.api.getBrowser(options.browserId)
    const boundProfile = await options.api.getBrowserProxyProfile(options.browserId)
    let launchConfig: BrowserLaunchConfig = await resolveLaunchConfigFromApi({
      api: options.api,
      browserId: options.browserId,
      fetchImpl: options.fetchImpl,
    })

    if (boundProfile?.kind === 'core') {
      const bin = options.getProxyCoreBin?.() ?? process.env.MB_PROXY_CORE_BIN?.trim()
      if (!bin)
        throw new PackageExportError('package_export_proxy_core_missing', 'proxy core binary is not configured')
      if (!(await stat(bin).then(info => info.isFile()).catch(() => false)))
        throw new PackageExportError('package_export_proxy_core_missing', `proxy core binary not found: ${bin}`)
      const proxyTemp = await createExportTempDir(tempRoot, 'mb-export-proxy-')
      const proxyDir = proxyTemp.path
      try {
        proxyCore = await startProxyCore({
          bin,
          dir: proxyDir,
          profile: boundProfile.config as import('@mb-browser/shared').ProxyCoreProfileConfig,
        })
        const geo = await resolveAutoGeoForProxy({
          api: options.api,
          browserId: options.browserId,
          proxy: { server: `http://127.0.0.1:${proxyCore.port}` },
          fetchImpl: options.fetchImpl,
        })
        launchConfig = {
          ...launchConfig,
          timezone: geo.timezone,
          locale: geo.locale,
          countryCode: geo.countryCode,
          proxy: null,
          proxyConfig: null,
          geoLookupPending: false,
        }
      }
      finally {
        await proxyCore?.stop().catch(() => {})
        proxyCore = null
        await proxyTemp.release()
        await rm(proxyDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    progress('materializing_extensions')
    extensionTemp = await createExportTempDir(tempRoot, 'mb-export-ext-')
    extensionCache = extensionTemp.path
    const extensionDirsAbs = await materializeBrowserExtensions({
      api: options.api,
      browserId: options.browserId,
      cacheRoot: extensionCache,
    })
    const extensions = extensionDirsAbs.map(dir => ({
      sha256: basename(dir),
      dir,
    }))
    const extensionDirs = extensions.map(extension => `.mb-extensions/${extension.sha256}`)

    progress('downloading_storage_state')
    const storageState = await options.api
      .downloadStorageState(options.browserId, instanceId)
      .catch(() => null)
    if (!storageState)
      warnings.push('storage-state.json is missing; cross-machine login state may be incomplete')

    progress('creating_license')
    const created = await options.api.createBrowserPackageLicense(options.browserId, {
      browserId: options.browserId,
      packageId,
      maxLaunches: options.license.maxLaunches ?? null,
      expiresAt: options.license.expiresAt ?? null,
      mode: options.license.mode ?? 'strict',
      leaseSeconds: options.license.leaseSeconds,
      leaseLaunches: options.license.leaseLaunches,
      bindMode: options.license.bindMode ?? 'single',
      note: options.license.note ?? null,
    })
    createdLicenseId = created.license.id
    dek = Buffer.from(created.dek, 'base64')

    const { extensionDirs: _resolvedExtensionDirs, geoLookupPending: _pending, ...launchSnapshot } = launchConfig
    const launchPackageConfig: BrowserPackageLaunchConfigV1 = {
      format: 1,
      launch: launchSnapshot,
      proxyProfile: boundProfile
        ? { kind: boundProfile.kind, config: boundProfile.config }
        : null,
      extensionDirs,
      sourcePlatform: resolveNodePlatform(process.platform),
      sourceMachineId: options.sourceMachineId,
    }

    progress('building_package')
    const { manifest } = await buildBrowserPackage({
      packageRoot: options.packageRoot,
      browser: {
        id: browser.id,
        name: browser.name,
        platform: resolveNodePlatform(process.platform),
        chromiumVersion: options.chromiumVersion ?? null,
      },
      license: {
        id: created.license.id,
        serverUrl: options.api.getBaseUrl(),
        maxLaunches: created.license.maxLaunches,
        expiresAt: created.license.expiresAt,
        mode: created.license.mode,
        leaseSeconds: created.license.leaseSeconds,
        leaseLaunches: created.license.leaseLaunches,
      },
      licenseKey: created.licenseKey,
      dek,
      sourceBrowserDir,
      extensions,
      storageState,
      launchConfig: launchPackageConfig,
      runtime: options.runtime ?? { cloakbrowser: null, proxyCore: null },
      appVersion: options.appVersion,
      sourceMachineId: options.sourceMachineId,
      packageId,
      encryptPayloadImpl: options.encryptPayloadImpl,
      stagingParent: options.tempRoot,
      signal: options.signal,
    })

    succeeded = true
    progress('done')
    return { manifest, license: created.license, warnings }
  }
  catch (error) {
    // 组包失败时撤销刚签发、尚未激活的许可（尽力而为，不覆盖原始错误）
    if (!succeeded && createdLicenseId) {
      const licenseId = createdLicenseId
      await options.api.abandonBrowserPackageLicense(options.browserId, licenseId).catch((abandonError) => {
        // 撤销失败不能静默——服务端留下了一张有效许可，交给调用方提示用户去 Admin 吊销
        coreChild({ phase: 'PackageExport', browserId: options.browserId }).warn(
          LOG_EVENTS.packageExportLicenseAbandonFail,
          'failed to abandon the license of a failed export; revoke it in Admin',
          { err: abandonError, licenseId },
        )
        if (error && typeof error === 'object')
          (error as { orphanedLicenseId?: string }).orphanedLicenseId = licenseId
      })
    }
    throw error
  }
  finally {
    dek?.fill(0)
    await options.api.releaseLock({ browserId: options.browserId, instanceId }).catch(() => {})
    await extensionTemp?.release()
    if (extensionCache)
      await rm(extensionCache, { recursive: true, force: true }).catch(() => {})
  }
}