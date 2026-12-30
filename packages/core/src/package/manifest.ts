import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  BROWSER_PACKAGE_DATA_DIR,
  BROWSER_PACKAGE_EXTENSIONS_DIR,
  BROWSER_PACKAGE_FORMAT,
  BROWSER_PACKAGE_INSTALL_ROOT_FILE,
  BROWSER_PACKAGE_LICENSE_KEY_FILE,
  BROWSER_PACKAGE_MANIFEST_FILE,
  BROWSER_PACKAGE_PAYLOAD_DIR,
  BROWSER_PACKAGE_PROFILE_DIR,
  isBrowserPlatform,
  type BrowserPackageManifestV1,
} from '@mb-browser/shared'

export type BrowserPackageErrorCode =
  | 'manifest_missing'
  | 'manifest_invalid'
  | 'license_key_missing'
  | 'install_root_mismatch'
  | 'runtime_missing'
  /** manifest 的许可服务地址与构建期注入的 origin 不同源。 */
  | 'license_server_not_allowed'

export class BrowserPackageError extends Error {
  constructor(
    readonly code: BrowserPackageErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'BrowserPackageError'
  }
}

export interface BrowserPackagePaths {
  packageRoot: string
  manifestPath: string
  licenseKeyPath: string
  dataRoot: string
  installRootFile: string
  payloadRoot: string
  indexFile: string
  filesRoot: string
  profileRoot: string
  extensionsRoot: string
}

export function resolvePackagePaths(packageRoot: string): BrowserPackagePaths {
  const root = resolve(packageRoot)
  const dataRoot = join(root, BROWSER_PACKAGE_DATA_DIR)
  return {
    packageRoot: root,
    manifestPath: join(root, BROWSER_PACKAGE_MANIFEST_FILE),
    licenseKeyPath: join(root, BROWSER_PACKAGE_LICENSE_KEY_FILE),
    dataRoot,
    installRootFile: join(root, BROWSER_PACKAGE_INSTALL_ROOT_FILE),
    payloadRoot: join(root, BROWSER_PACKAGE_PAYLOAD_DIR),
    indexFile: join(root, BROWSER_PACKAGE_PAYLOAD_DIR, 'index.json.enc'),
    filesRoot: join(root, BROWSER_PACKAGE_PAYLOAD_DIR, 'files'),
    profileRoot: join(dataRoot, BROWSER_PACKAGE_PROFILE_DIR),
    extensionsRoot: join(dataRoot, BROWSER_PACKAGE_EXTENSIONS_DIR),
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BrowserPackageError('manifest_invalid', `${label} must be an object`)
  return value as Record<string, unknown>
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new BrowserPackageError('manifest_invalid', `${label} must be a non-empty string`)
  return value
}

function asOptionalNumber(value: unknown, label: string): number | null {
  if (value === undefined || value === null)
    return null
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new BrowserPackageError('manifest_invalid', `${label} must be a number or null`)
  return value
}

function assertSafeId(value: string, label: string): void {
  if (value.includes('/') || value.includes('\\') || value === '.' || value === '..')
    throw new BrowserPackageError('manifest_invalid', `${label} is not a safe id`)
}

export function validateBrowserPackageManifest(value: unknown): BrowserPackageManifestV1 {
  const record = asRecord(value, 'manifest')
  if (record.format !== BROWSER_PACKAGE_FORMAT)
    throw new BrowserPackageError('manifest_invalid', 'unsupported package format')

  const packageId = asString(record.packageId, 'packageId')
  const browserId = asString(record.browserId, 'browserId')
  assertSafeId(packageId, 'packageId')
  assertSafeId(browserId, 'browserId')

  const source = asRecord(record.source, 'source')
  const license = asRecord(record.license, 'license')
  const payload = asRecord(record.payload, 'payload')
  const runtime = asRecord(record.runtime, 'runtime')
  const install = asRecord(record.install, 'install')

  const serverUrl = asString(license.serverUrl, 'license.serverUrl')
  try {
    const parsed = new URL(serverUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new Error('unsupported protocol')
  }
  catch {
    throw new BrowserPackageError('manifest_invalid', 'license.serverUrl is not a valid HTTP(S) URL')
  }

  const mode = license.mode === 'lease' ? 'lease' : license.mode === 'strict' ? 'strict' : null
  if (!mode)
    throw new BrowserPackageError('manifest_invalid', 'license.mode is invalid')
  const sourcePlatform = asString(source.platform, 'source.platform')
  if (!isBrowserPlatform(sourcePlatform))
    throw new BrowserPackageError('manifest_invalid', 'source.platform is invalid')
  const expiresAt = typeof license.expiresAt === 'string' ? license.expiresAt : null
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt)))
    throw new BrowserPackageError('manifest_invalid', 'license.expiresAt is not a valid ISO date')
  const maxLaunches = asOptionalNumber(license.maxLaunches, 'license.maxLaunches')
  if (maxLaunches !== null && (!Number.isInteger(maxLaunches) || maxLaunches <= 0))
    throw new BrowserPackageError('manifest_invalid', 'license.maxLaunches must be a positive integer or null')
  const leaseSeconds = typeof license.leaseSeconds === 'number' ? license.leaseSeconds : 300
  if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0)
    throw new BrowserPackageError('manifest_invalid', 'license.leaseSeconds must be a positive integer')
  const leaseLaunches = typeof license.leaseLaunches === 'number' ? license.leaseLaunches : 1
  if (!Number.isInteger(leaseLaunches) || leaseLaunches <= 0)
    throw new BrowserPackageError('manifest_invalid', 'license.leaseLaunches must be a positive integer')

  const algorithm = payload.algorithm
  if (algorithm !== 'aes-256-gcm')
    throw new BrowserPackageError('manifest_invalid', 'unsupported payload algorithm')

  if (install.pinned !== true)
    throw new BrowserPackageError('manifest_invalid', 'install.pinned must be true')

  return {
    format: BROWSER_PACKAGE_FORMAT,
    packageId,
    browserId,
    browserName: typeof record.browserName === 'string' ? record.browserName : browserId,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date(0).toISOString(),
    source: {
      platform: sourcePlatform,
      machineId: typeof source.machineId === 'string' ? source.machineId : '',
      appVersion: typeof source.appVersion === 'string' ? source.appVersion : '',
      chromiumVersion: typeof source.chromiumVersion === 'string' ? source.chromiumVersion : null,
    },
    license: {
      id: asString(license.id, 'license.id'),
      serverUrl: serverUrl.replace(/\/+$/, ''),
      maxLaunches,
      expiresAt,
      mode,
      leaseSeconds,
      leaseLaunches,
    },
    payload: {
      algorithm,
      indexFile: 'data/.payload/index.json.enc',
      fileCount: typeof payload.fileCount === 'number' ? payload.fileCount : 0,
      plaintextBytes: typeof payload.plaintextBytes === 'number' ? payload.plaintextBytes : 0,
      ciphertextBytes: typeof payload.ciphertextBytes === 'number' ? payload.ciphertextBytes : 0,
    },
    runtime: {
      cloakbrowser: validateRuntimeEntry(runtime.cloakbrowser, 'runtime.cloakbrowser'),
      proxyCore: validateRuntimeEntry(runtime.proxyCore, 'runtime.proxyCore'),
    },
    requirements: validateRequirements(record.requirements),
    install: { pinned: true },
  }
}

function validateRequirements(value: unknown): BrowserPackageManifestV1['requirements'] {
  // 缺省（字段出现之前导出的包）视为不要求；出现了就必须是布尔，避免手改成字符串绕过预检
  if (value === null || value === undefined)
    return { proxyCore: false }
  const record = asRecord(value, 'requirements')
  if (record.proxyCore !== undefined && typeof record.proxyCore !== 'boolean')
    throw new BrowserPackageError('manifest_invalid', 'requirements.proxyCore must be a boolean')
  return { proxyCore: record.proxyCore === true }
}

function validateRuntimeEntry(value: unknown, label: string): BrowserPackageManifestV1['runtime']['cloakbrowser'] {
  if (value === null || value === undefined)
    return null
  const record = asRecord(value, label)
  const entry = asString(record.entry, `${label}.entry`)
  if (isAbsolute(entry))
    throw new BrowserPackageError('manifest_invalid', `${label}.entry must be relative`)
  const platform = asString(record.platform, `${label}.platform`)
  if (!isBrowserPlatform(platform))
    throw new BrowserPackageError('manifest_invalid', `${label}.platform is invalid`)
  return {
    platform,
    version: typeof record.version === 'string' ? record.version : null,
    entry: entry.replace(/\\/g, '/'),
  }
}

export async function readBrowserPackageManifest(packageRoot: string): Promise<BrowserPackageManifestV1> {
  const paths = resolvePackagePaths(packageRoot)
  let raw: string
  try {
    raw = await readFile(paths.manifestPath, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new BrowserPackageError('manifest_missing', `package manifest not found: ${paths.manifestPath}`)
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    throw new BrowserPackageError('manifest_invalid', 'package manifest is not valid JSON')
  }
  return validateBrowserPackageManifest(parsed)
}

export async function writeBrowserPackageManifest(input: {
  packageRoot: string
  manifest: BrowserPackageManifestV1
}): Promise<void> {
  const paths = resolvePackagePaths(input.packageRoot)
  await mkdir(dirname(paths.manifestPath), { recursive: true })
  const temp = `${paths.manifestPath}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, `${JSON.stringify(input.manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, paths.manifestPath)
}

export async function readBrowserPackageLicenseKey(packageRoot: string): Promise<string> {
  const paths = resolvePackagePaths(packageRoot)
  try {
    const value = (await readFile(paths.licenseKeyPath, 'utf8')).trim()
    if (!value)
      throw new BrowserPackageError('license_key_missing', 'license.key is empty')
    return value
  }
  catch (error) {
    if (error instanceof BrowserPackageError)
      throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new BrowserPackageError('license_key_missing', `license key not found: ${paths.licenseKeyPath}`)
    throw error
  }
}

export async function writeBrowserPackageLicenseKey(packageRoot: string, licenseKey: string): Promise<void> {
  const paths = resolvePackagePaths(packageRoot)
  await mkdir(dirname(paths.licenseKeyPath), { recursive: true })
  await writeFile(paths.licenseKeyPath, `${licenseKey.trim()}\n`, { encoding: 'utf8', mode: 0o600 })
}

function normalizeForCompare(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * ADR-022：首次启动写入安装根；之后移动目录即拒绝启动。
 * allowRebind 交给显式的维护命令，不默认开启。
 */
export async function ensureInstallRoot(input: {
  packageRoot: string
  allowRebind?: boolean
}): Promise<string> {
  const paths = resolvePackagePaths(input.packageRoot)
  const current = resolve(paths.packageRoot)
  const marker = paths.installRootFile
  await mkdir(dirname(marker), { recursive: true })

  let stored: string | null = null
  try {
    stored = (await readFile(marker, 'utf8')).trim() || null
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
  }

  if (stored && normalizeForCompare(stored) !== normalizeForCompare(current)) {
    if (!input.allowRebind) {
      throw new BrowserPackageError(
        'install_root_mismatch',
        `package was installed at ${stored}; refusing to run from ${current}`,
      )
    }
  }

  if (!stored || input.allowRebind || normalizeForCompare(stored) !== normalizeForCompare(current))
    await writeFile(marker, `${current}\n`, { encoding: 'utf8', mode: 0o600 })

  return current
}

/** runtime 入口必须在包根内部且是普通文件。 */
export async function resolvePackageRuntime(root: string, relativeEntry: string): Promise<string> {
  const packageRoot = resolve(root)
  const candidate = resolve(packageRoot, ...relativeEntry.split('/'))
  const rel = relative(packageRoot, candidate)
  if (!rel || rel.startsWith('..') || isAbsolute(rel))
    throw new BrowserPackageError('runtime_missing', `runtime entry escapes package root: ${relativeEntry}`)
  if (rel.includes(`..${sep}`))
    throw new BrowserPackageError('runtime_missing', `runtime entry escapes package root: ${relativeEntry}`)
  try {
    const info = await stat(candidate)
    if (!info.isFile())
      throw new BrowserPackageError('runtime_missing', `runtime entry is not a file: ${candidate}`)
  }
  catch (error) {
    if (error instanceof BrowserPackageError)
      throw error
    throw new BrowserPackageError('runtime_missing', `runtime entry not found: ${candidate}`)
  }
  return candidate
}