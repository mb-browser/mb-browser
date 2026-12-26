import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AppSettings } from '@mb-browser/core'
import { createCliRuntime } from './cli-runtime.js'
import type { ValueFlagName } from './flags.js'
import {
  exportBrowserPackage,
  getOrphanedPackageLicenseId,
  getVersion,
  sweepStaleExportTempDirs,
  type ExportBrowserPackageLicenseInput,
} from '@mb-browser/core'

/**
 * ADR-022：CLI 导出单个 Browser 为加密包。
 * 只生成 package（不含 Electron 壳与运行时）；Windows 单应用用
 * scripts/assemble-standalone-win.mjs 组装。
 */

export function printBrowserPackageHelp(): void {
  console.log('  mb-browser browsers export-package <browserId> --out <dir>')
  console.log('      [--max-launches 10] [--expires-at 2027-01-01T00:00:00Z]')
  console.log('      [--mode strict|lease] [--lease-seconds 300] [--lease-launches 1]')
  console.log('      [--bind single|none] [--browsers-dir <path>] [--note <text>]')
}

const CLI_EXPORT_SWEEP_MIN_AGE_MS = 60 * 60 * 1000

export interface RunBrowserPackageExportOptions {
  settings: AppSettings
  browserId: string
  outDir: string
  browsersDir?: string
  license: ExportBrowserPackageLicenseInput
}

/** CLI 与 Desktop 默认 userData 的 browsers 目录一致；可用 --browsers-dir 覆盖。 */
export function defaultCliBrowsersDir(platform = process.platform): string {
  const appName = '@mb-browser/desktop'
  if (platform === 'win32')
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), appName, 'browsers')
  if (platform === 'darwin')
    return join(homedir(), 'Library', 'Application Support', appName, 'browsers')
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), appName, 'browsers')
}

function parsePositiveInt(value: string | undefined, label: string): number | undefined {
  if (value === undefined)
    return undefined
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed <= 0)
    throw new Error(`${label} must be a positive integer`)
  return parsed
}

export async function runBrowserPackageExport(options: RunBrowserPackageExportOptions): Promise<void> {
  if (!options.settings.accessToken)
    throw new Error('Not signed in. Run: mb-browser login <admin> --admin')

  const { api } = createCliRuntime(options.settings)
  const packageRoot = resolve(options.outDir)
  const browsersDir = resolve(options.browsersDir ?? defaultCliBrowsersDir())

  // 清掉以前被中断的导出留下的明文；只清超过 1 小时的，避免误删并行的另一个 CLI 导出
  await sweepStaleExportTempDirs({ minAgeMs: CLI_EXPORT_SWEEP_MIN_AGE_MS }).catch(() => [])

  // Ctrl-C / kill：中止导出并等它清理明文、撤销许可，再以信号对应的退出码结束
  const abort = new AbortController()
  const onSignal = (): void => abort.abort()
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  let result: Awaited<ReturnType<typeof exportBrowserPackage>>
  try {
    result = await exportBrowserPackage({
      api,
      browserId: options.browserId,
      browsersDir,
      packageRoot,
      license: options.license,
      appVersion: getVersion(),
      sourceMachineId: options.settings.machineId,
      getProxyCoreBin: () => process.env.MB_PROXY_CORE_BIN?.trim() || null,
      signal: abort.signal,
    })
  }
  catch (error) {
    const orphaned = getOrphanedPackageLicenseId(error)
    if (orphaned)
      console.error(`Warning: license ${orphaned} was issued but could not be revoked. Revoke it in Admin.`)
    throw error
  }
  finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }

  console.log(JSON.stringify({
    ok: true,
    packageRoot,
    browserId: options.browserId,
    manifest: result.manifest,
    license: result.license,
    warnings: result.warnings,
  }, null, 2))
}

export function parseCliLicenseInput(
  flagValue: (name: ValueFlagName) => string | undefined,
): ExportBrowserPackageLicenseInput {
  const mode = flagValue('mode')
  if (mode && mode !== 'strict' && mode !== 'lease')
    throw new Error('--mode must be strict or lease')
  if (mode === 'lease')
    throw new Error('--mode lease is not implemented in the packaged client yet; use strict')
  const bind = flagValue('bind')
  if (bind && bind !== 'single' && bind !== 'none')
    throw new Error('--bind must be single or none')

  return {
    maxLaunches: parsePositiveInt(flagValue('max-launches'), '--max-launches') ?? null,
    expiresAt: flagValue('expires-at') ?? null,
    mode: mode === 'lease' ? 'lease' : 'strict',
    leaseSeconds: parsePositiveInt(flagValue('lease-seconds'), '--lease-seconds'),
    leaseLaunches: parsePositiveInt(flagValue('lease-launches'), '--lease-launches'),
    bindMode: bind === 'none' ? 'none' : 'single',
    note: flagValue('note') ?? null,
  }
}