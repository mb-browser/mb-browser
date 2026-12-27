import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  RUNTIME_REASON_STATE,
  summarizeErrorDetail,
  type LaunchErrorCode,
  type RuntimeComponentReason,
  type RuntimeComponentStatus,
} from '@mb-browser/shared'
import { app } from 'electron'

/**
 * ADR-021：定位本地代理内核（mihomo）。
 * 优先级：MB_PROXY_CORE_BIN → 打包资源 proxy-core/ → 开发态 vendor/proxy-core/。
 * 找不到返回 null，由 BrowserController 在启动绑定 core 档案的实例时 fail-fast。
 *
 * 供应链：打包/开发候选必须与同目录 proxy-core.lock.json 的 binarySha256 匹配；
 * 不匹配、缺 lock 或平台不匹配都抛错（fail-closed）。MB_PROXY_CORE_BIN 为显式开发覆盖，
 * 不参与 hash 校验；生产不应设置。
 */
export class ProxyCoreBinaryError extends Error {
  /** 稳定错误码，renderer 据此给出具体文案。 */
  readonly code = 'proxy_core_binary_invalid' satisfies LaunchErrorCode

  /** 具体原因，供「本机运行环境状态」分类展示。 */
  constructor(message: string, readonly reason: RuntimeComponentReason = 'check_failed') {
    super(message)
    this.name = 'ProxyCoreBinaryError'
  }
}

interface ProxyCoreLockAsset {
  binarySha256?: string
  binarySize?: number
}

interface ProxyCoreLock {
  version?: string
  assets?: Record<string, ProxyCoreLockAsset>
}

// path:mtime:size 已校验缓存；文件被替换/修改后会重新计算。
const verified = new Map<string, string>()

/** 校验通过返回 lock 固定的版本号（lock 没写版本时为 null）。 */
function verifyBinary(path: string): string | null {
  const lockPath = join(dirname(path), 'proxy-core.lock.json')
  if (!existsSync(lockPath)) {
    throw new ProxyCoreBinaryError(
      `proxy core lock missing next to binary (${lockPath}); run pnpm proxy:core:fetch`,
      'lock_missing',
    )
  }

  let lock: ProxyCoreLock
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8')) as ProxyCoreLock
  }
  catch (error) {
    throw new ProxyCoreBinaryError(`invalid proxy core lock (${lockPath}): ${String(error)}`, 'lock_invalid')
  }

  const key = `${process.platform}-${process.arch}`
  const asset = lock.assets?.[key]
  const expected = asset?.binarySha256?.toLowerCase()
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new ProxyCoreBinaryError(
      `proxy core lock has no binarySha256 for ${key}; update scripts/proxy-core.lock.json`,
      'platform_unsupported',
    )
  }

  const stat = statSync(path)
  if (asset?.binarySize && stat.size !== asset.binarySize) {
    throw new ProxyCoreBinaryError(
      `proxy core binary size mismatch (${path}): expected ${asset.binarySize}, got ${stat.size}`,
      'size_mismatch',
    )
  }

  const version = lock.version ?? null
  const cacheKey = `${path}:${stat.mtimeMs}:${stat.size}`
  if (verified.get(path) === cacheKey)
    return version

  const actual = createHash('sha256').update(readFileSync(path)).digest('hex')
  if (actual !== expected) {
    throw new ProxyCoreBinaryError(
      `proxy core binary sha256 mismatch (${path}): expected ${expected}, got ${actual}`,
      'sha256_mismatch',
    )
  }
  verified.set(path, cacheKey)
  return version
}

function overrideBin(): string | null {
  return process.env.MB_PROXY_CORE_BIN?.trim() || null
}

function binaryCandidates(): string[] {
  const name = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo'
  return [
    join(process.resourcesPath, 'proxy-core', name),
    join(app.getAppPath(), 'vendor', 'proxy-core', name),
  ]
}

export function resolveProxyCoreBin(): string | null {
  const override = overrideBin()
  if (override) {
    // 显式开发覆盖：允许自定义构建；生产环境应使用随包二进制并通过 lock 校验。
    console.warn('[proxy-core] MB_PROXY_CORE_BIN override bypasses sha256 verification')
    return override
  }

  for (const path of binaryCandidates()) {
    if (!existsSync(path))
      continue
    verifyBinary(path)
    return path
  }
  return null
}

/**
 * 「本机运行环境状态」用：走与启动链相同的定位与 lock 校验，但不抛错，归类成状态。
 */
export function inspectProxyCoreBinary(): RuntimeComponentStatus {
  const override = overrideBin()
  if (override) {
    return existsSync(override)
      ? { id: 'proxy_core', state: 'ok', version: null, reason: 'override_unverified', path: override }
      : {
          id: 'proxy_core',
          state: 'missing',
          version: null,
          reason: 'file_missing',
          detail: `MB_PROXY_CORE_BIN points to a missing file: ${override}`,
          path: override,
        }
  }

  const path = binaryCandidates().find(candidate => existsSync(candidate)) ?? null
  if (!path) {
    return {
      id: 'proxy_core',
      state: 'missing',
      version: null,
      reason: 'file_missing',
      detail: `proxy core binary not found in ${binaryCandidates().join(', ')}`,
      path: null,
    }
  }
  try {
    return { id: 'proxy_core', state: 'ok', version: verifyBinary(path), path }
  }
  catch (error) {
    const reason: RuntimeComponentReason = error instanceof ProxyCoreBinaryError ? error.reason : 'check_failed'
    return {
      id: 'proxy_core',
      state: RUNTIME_REASON_STATE[reason],
      version: null,
      reason,
      detail: summarizeErrorDetail(error instanceof Error ? error.message : error, 400),
      path,
    }
  }
}
