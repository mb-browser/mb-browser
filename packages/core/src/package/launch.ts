import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  BrowserLaunchConfig,
  BrowserPackageLaunchConfigV1,
  BrowserPackageManifestV1,
  BrowserPlatform,
  PackageActivatePurpose,
  PackageLaunchTokenClaims,
  ProxyCoreProfileConfig,
  ProxyEndpointProfileConfig,
  ProxyProfileConfig,
  ResolvedLaunchProxy,
} from '@mb-browser/shared'
import {
  BROWSER_PACKAGE_LAUNCH_CONFIG_FILE,
  BROWSER_PACKAGE_PROFILE_DIR,
  BROWSER_PACKAGE_STORAGE_STATE_FILE,
  isBrowserPlatform,
  resolveNodePlatform,
} from '@mb-browser/shared'
import type { BrowserLauncher, BrowserSession } from '../browser/browser-launcher.js'
import { precheckBrowserSession, formatSessionPrecheckFailure } from '../browser/session-precheck.js'
import { markChromiumExitNormal } from '../browser/session-boot.js'
import {
  applyPortableAuthToContext,
  MB_COOKIE_QUARANTINE_DIR,
  quarantineForeignCookieStore,
  readCookiePlatform,
  writeCookiePlatform,
} from '../browser/portable-auth.js'
import {
  isBrowserProcessRunning,
  terminateBrowserProcess,
  waitForBrowserDirProcessExit,
} from '../browser/process-exit.js'
import { socks5UpstreamForEndpoint, startProxyCore, type ProxyCoreHandle, type ProxyCoreSource, type ProxySocks5Upstream } from '../browser/proxy-core.js'
import { writeFileAtomic } from '../fs/atomic-write.js'
import { activatePackageLicense, type ActivatedPackageLicense, type PackageLicenseClientError } from './license.js'
import { readFreeDiskBytes, requiredDiskBytes } from './disk-space.js'
import {
  BrowserPackageError,
  ensureInstallRoot,
  readBrowserPackageLicenseKey,
  readBrowserPackageManifest,
  resolvePackagePaths,
  resolvePackageRuntime,
} from './manifest.js'
import {
  clearPlaintextPayload,
  decryptPayload,
  listPayloadFiles,
  payloadPath,
  readPayloadIndex,
  syncPayload,
  type PayloadSyncResult,
} from './payload.js'

/**
 * ADR-022：离线包启动。
 * 授权 → 解密 payload → 准备 profile/代理 → 启动浏览器 → 关闭时增量回写并清理明文。
 * 本模块不 import ApiClient；除许可服务外不访问云端。
 */

export type PackageLaunchPhase =
  /** 授权（扣次数）之前的本地预检。 */
  | 'preflight'
  | 'verifying_license'
  | 'recovering'
  | 'decrypting'
  | 'preparing_profile'
  | 'starting_proxy'
  | 'launching_browser'
  | 'running'
  | 'finalizing'

export type PackageLaunchErrorCode =
  | 'package_payload_invalid'
  | 'package_launch_config_invalid'
  | 'package_extension_missing'
  | 'package_proxy_core_missing'
  /** manifest 声明的 Chromium 运行时不在包内。 */
  | 'package_runtime_missing'
  /** 剩余磁盘空间不足以解密 profile。 */
  | 'package_disk_space_insufficient'
  | 'package_recovery_failed'
  /** Chromium 仍在使用 profile 目录；此时回写或清理都会丢数据，什么都不动。 */
  | 'package_browser_still_running'
  | 'package_session_invalid'
  | 'package_launch_failed'
  | 'package_finalize_failed'
  /** 许可已耗尽/到期，回写崩溃残留明文成功，但浏览器无法启动。 */
  | 'package_license_unusable_after_recovery'

export class PackageLaunchError extends Error {
  constructor(
    readonly code: PackageLaunchErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'PackageLaunchError'
  }
}

export interface OpenPackageBrowserOptions {
  packageRoot: string
  /** 构建时内置的 ECDSA P-256 公钥（base64 SPKI）；不能来自包内可改文件。 */
  publicKey: string
  machineHash: string
  /**
   * 指纹算法迁移：本机按旧算法的指纹哈希。只在指纹对不上时才调用（Windows 上要起 PowerShell）。
   * 用于让旧绑定自动改绑，并避免把「算法变了」误判成「换了机器」。
   */
  getLegacyMachineHashes?: () => Promise<string[]>
  machineLabel?: string | null
  appVersion?: string | null
  allowRebind?: boolean
  launcher: BrowserLauncher
  fetchImpl?: typeof globalThis.fetch
  /** 许可请求的单次超时（standalone 无界面，用更短的超时尽快给出结论）。 */
  activationTimeoutMs?: number
  /** 一次许可申请的总时限（含所有重试）。 */
  activationTotalTimeoutMs?: number
  /** 测试注入：跳过许可服务，直接使用给定 DEK。 */
  licenseOverride?: { dek: Buffer, claims?: PackageLaunchTokenClaims }
  onProgress?: (phase: PackageLaunchPhase) => void
  /**
   * 包内没有随带代理内核时使用的二进制（开发态的 `MB_PROXY_CORE_BIN`）。
   * 打包后的壳必须传 null，见 `resolveShellRuntimeOverrides`。
   */
  proxyCoreBinFallback?: string | null
  /** 测试注入：返回 dataRoot 所在卷的可用字节数；默认 `fs.statfs`。 */
  freeDiskBytes?: (path: string) => Promise<number>
  /** 测试注入：Chromium 进程的等待与终止；默认与 Desktop Stop 路径相同的实现。 */
  browserProcess?: PackageBrowserProcessControl
}

export interface PackageBrowserProcessControl {
  /** 等到没有进程使用该 user-data 目录，或超时。 */
  waitForExit: (browserDir: string, timeoutMs: number) => Promise<void>
  isRunning: (browserDir: string) => Promise<boolean>
  terminate: (browserDir: string, pid: number | null, options?: { gracefulMs?: number }) => Promise<void>
}

const defaultBrowserProcess: PackageBrowserProcessControl = {
  waitForExit: waitForBrowserDirProcessExit,
  isRunning: isBrowserProcessRunning,
  terminate: terminateBrowserProcess,
}

/** 正常关闭后等 Chromium 自己退出的上限；与 Desktop 的 stopProcessWaitMs 同量级。 */
const CLOSE_PROCESS_WAIT_MS = 15_000
/** 壳被杀后重启：残留的 Chromium 多半不会自己退出，短等之后直接终止。 */
const RECOVERY_PROCESS_WAIT_MS = 5_000
const TERMINATE_GRACEFUL_MS = 2_000

/**
 * 回写密文、清理明文之前确认没有 Chromium 进程还在用 profile 目录。
 * `context.close()` 返回不等于进程已退出：主进程或子进程可能还在落盘，
 * 此时加密会漏掉最后一批写入，删明文则是在进程脚下抽文件。
 * 等待 → 终止 → 复查；仍在运行就抛错，调用方不得回写也不得清理。
 */
async function ensureBrowserExited(input: {
  control: PackageBrowserProcessControl
  browserDir: string
  pid: number | null
  waitMs: number
}): Promise<void> {
  const { control, browserDir } = input
  await control.waitForExit(browserDir, input.waitMs)
  if (!(await control.isRunning(browserDir)))
    return
  await control.terminate(browserDir, input.pid, { gracefulMs: TERMINATE_GRACEFUL_MS })
  if (await control.isRunning(browserDir)) {
    throw new PackageLaunchError(
      'package_browser_still_running',
      'the browser process is still running; close it and start again. Local data was left untouched',
    )
  }
}

export interface PackageCloseResult extends PayloadSyncResult {
  durationMs: number
}

export interface PackageBrowserHandle {
  browserId: string
  manifest: BrowserPackageManifestV1
  /** 本次启动的服务端授权声明；strict 模式仅用于展示。 */
  license: PackageLaunchTokenClaims | null
  session: BrowserSession
  /** 用户关闭浏览器窗口时 resolve；调用方随后必须 close() 完成回写。 */
  waitForClose(): Promise<void>
  close(): Promise<PackageCloseResult>
}

interface PreparedLaunchConfig {
  config: BrowserPackageLaunchConfigV1
  extensionDirs: string[]
}

interface PreparedProxy {
  proxy: ResolvedLaunchProxy | null
  proxyConfig: string | null
  stop: () => Promise<void>
}

function legacyProxyConfig(proxy: ResolvedLaunchProxy | null): string | null {
  if (!proxy)
    return null
  try {
    const url = new URL(proxy.server.includes('://') ? proxy.server : `http://${proxy.server}`)
    if (proxy.username)
      url.username = proxy.username
    if (proxy.password)
      url.password = proxy.password
    return url.toString()
  }
  catch {
    return proxy.server
  }
}

function endpointProxy(config: ProxyEndpointProfileConfig): {
  proxy: ResolvedLaunchProxy
  proxyConfig: string | null
} {
  const proxy: ResolvedLaunchProxy = { server: config.server }
  if (config.username)
    proxy.username = config.username
  if (config.password)
    proxy.password = config.password
  if (config.bypass)
    proxy.bypass = config.bypass
  return { proxy, proxyConfig: legacyProxyConfig(proxy) }
}

function safeRelativeDir(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized))
    throw new PackageLaunchError('package_launch_config_invalid', `extension dir is absolute: ${value}`)
  const parts = normalized.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..'))
    throw new PackageLaunchError('package_launch_config_invalid', `extension dir escapes data root: ${value}`)
  return normalized
}

async function readLaunchConfig(dataRoot: string): Promise<PreparedLaunchConfig> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(dataRoot, ...BROWSER_PACKAGE_LAUNCH_CONFIG_FILE.split('/')), 'utf8'))
  }
  catch (error) {
    throw new PackageLaunchError('package_launch_config_invalid', 'launch config is missing or invalid', error)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new PackageLaunchError('package_launch_config_invalid', 'launch config must be an object')
  const record = parsed as Record<string, unknown>
  if (record.format !== 1)
    throw new PackageLaunchError('package_launch_config_invalid', 'unsupported launch config format')
  if (!record.launch || typeof record.launch !== 'object' || Array.isArray(record.launch))
    throw new PackageLaunchError('package_launch_config_invalid', 'launch config payload is missing')

  const sourcePlatform = typeof record.sourcePlatform === 'string' ? record.sourcePlatform : ''
  if (!isBrowserPlatform(sourcePlatform))
    throw new PackageLaunchError('package_launch_config_invalid', 'launch config sourcePlatform is invalid')

  const extensionRelDirs = Array.isArray(record.extensionDirs) ? record.extensionDirs : []
  if (!extensionRelDirs.every(item => typeof item === 'string'))
    throw new PackageLaunchError('package_launch_config_invalid', 'extensionDirs must be strings')

  const extensionDirs: string[] = []
  for (const item of extensionRelDirs as string[]) {
    const relative = safeRelativeDir(item)
    const absolute = join(dataRoot, ...relative.split('/'))
    try {
      const info = await stat(absolute)
      if (!info.isDirectory())
        throw new Error('not a directory')
    }
    catch (error) {
      throw new PackageLaunchError('package_extension_missing', `extension dir is missing: ${relative}`, error)
    }
    extensionDirs.push(absolute)
  }

  const launchRecord = record.launch as Record<string, unknown>
  const { extensionDirs: _ignored, geoLookupPending: _pending, ...launchFields } = launchRecord
  const proxyProfileRaw = record.proxyProfile
  let proxyProfile: BrowserPackageLaunchConfigV1['proxyProfile'] = null
  if (proxyProfileRaw !== null && proxyProfileRaw !== undefined) {
    if (!proxyProfileRaw || typeof proxyProfileRaw !== 'object' || Array.isArray(proxyProfileRaw))
      throw new PackageLaunchError('package_launch_config_invalid', 'proxyProfile is invalid')
    const profileRecord = proxyProfileRaw as Record<string, unknown>
    if (profileRecord.kind !== 'endpoint' && profileRecord.kind !== 'core')
      throw new PackageLaunchError('package_launch_config_invalid', 'proxyProfile kind is invalid')
    if (!profileRecord.config || typeof profileRecord.config !== 'object' || Array.isArray(profileRecord.config))
      throw new PackageLaunchError('package_launch_config_invalid', 'proxyProfile config is invalid')
    proxyProfile = {
      kind: profileRecord.kind,
      config: profileRecord.config as ProxyProfileConfig,
    }
  }

  return {
    config: {
      format: 1,
      launch: launchFields as BrowserPackageLaunchConfigV1['launch'],
      proxyProfile,
      extensionDirs: (extensionRelDirs as string[]).map(safeRelativeDir),
      sourcePlatform,
      sourceMachineId: typeof record.sourceMachineId === 'string' ? record.sourceMachineId : '',
    },
    extensionDirs,
  }
}

async function readStorageState(path: string): Promise<unknown | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  }
  catch {
    return null
  }
}

async function prepareProfile(input: {
  dataRoot: string
  browserDir: string
  machineHash: string
  getLegacyMachineHashes: () => Promise<string[]>
  currentPlatform: BrowserPlatform
}): Promise<{ storageState: unknown | null, injected: boolean }> {
  const hostMarker = join(input.dataRoot, '.mb-package-host')
  const recordedHost = await readFile(hostMarker, 'utf8').then(value => value.trim()).catch(() => null)
  const recordedPlatform = await readCookiePlatform(input.browserDir)
  let sameHost = recordedHost === input.machineHash
  // 记录的是本机按旧算法的指纹：机器没换，不能隔离 Cookies 并回灌导出时的旧登录态
  if (!sameHost && recordedHost)
    sameHost = (await input.getLegacyMachineHashes()).includes(recordedHost)
  const needsInjection = !sameHost || recordedPlatform !== input.currentPlatform
  if (!needsInjection)
    return { storageState: null, injected: false }

  const moved = await quarantineForeignCookieStore(input.browserDir)
  if (moved.length > 0)
    await pruneCookieQuarantine(input.browserDir)
  const storageState = await readStorageState(
    join(input.dataRoot, ...BROWSER_PACKAGE_STORAGE_STATE_FILE.split('/')),
  )
  return { storageState, injected: true }
}

/**
 * 隔离目录现在随密文保留（见 payload.ts）；只留最近一份，避免指纹反复变化时无限增长。
 * 子目录名是隔离时的毫秒时间戳。
 */
async function pruneCookieQuarantine(browserDir: string): Promise<void> {
  const root = join(browserDir, MB_COOKIE_QUARANTINE_DIR)
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const stamps = entries
    .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => Number(right) - Number(left))
  for (const stale of stamps.slice(1))
    await rm(join(root, stale), { recursive: true, force: true }).catch(() => {})
}

async function writeProfileMarker(input: {
  dataRoot: string
  browserDir: string
  machineHash: string
  currentPlatform: BrowserPlatform
}): Promise<void> {
  await writeFile(
    join(input.dataRoot, '.mb-package-host'),
    `${input.machineHash}\n`,
    { encoding: 'utf8', mode: 0o600 },
  )
  await writeCookiePlatform(input.browserDir, input.currentPlatform)
}

type PackageProxyPlan =
  | { core: null, direct: { proxy: ResolvedLaunchProxy | null, proxyConfig: string | null } }
  | { core: ProxyCoreSource, direct: null }

/**
 * 包内代理怎么起：core 档案与带认证的 SOCKS5（Chromium 不支持 SOCKS5 认证）经本地内核，其余交给浏览器直连。
 * 导出（写 manifest.requirements.proxyCore）与启动共用这一条规则，两边不会分叉。
 */
function planPackageProxy(launchConfig: BrowserPackageLaunchConfigV1): PackageProxyPlan {
  const profile = launchConfig.proxyProfile
  if (profile?.kind === 'core')
    return { core: profile.config as ProxyCoreProfileConfig, direct: null }
  const direct = profile
    ? endpointProxy(profile.config as ProxyEndpointProfileConfig)
    : { proxy: launchConfig.launch.proxy ?? null, proxyConfig: launchConfig.launch.proxyConfig ?? null }
  let socks: ProxySocks5Upstream | null
  try {
    socks = socks5UpstreamForEndpoint(direct.proxy)
  }
  catch (error) {
    throw new PackageLaunchError('package_launch_config_invalid', 'invalid socks5 proxy in package', error)
  }
  return socks ? { core: socks, direct: null } : { core: null, direct }
}

/** 该包启动时是否要用代理内核（导出时写进 manifest，组装与启动预检据此要求随包 mihomo）。 */
export function packageLaunchNeedsProxyCore(launchConfig: BrowserPackageLaunchConfigV1): boolean {
  return planPackageProxy(launchConfig).core !== null
}

async function startPackageProxy(input: {
  manifest: BrowserPackageManifestV1
  packageRoot: string
  dataRoot: string
  launchConfig: BrowserPackageLaunchConfigV1
  proxyCoreBinFallback?: string | null
}): Promise<PreparedProxy> {
  const plan = planPackageProxy(input.launchConfig)
  if (!plan.core)
    return { ...plan.direct, stop: async () => {} }
  const source = plan.core

  let bin: string | null = null
  const runtime = input.manifest.runtime.proxyCore
  if (runtime?.entry) {
    try {
      bin = await resolvePackageRuntime(input.packageRoot, runtime.entry)
    }
    catch (error) {
      throw new PackageLaunchError('package_proxy_core_missing', 'bundled proxy core is missing', error)
    }
  }
  // core 不自己读环境变量；是否接受覆盖由壳按 isPackaged 决定
  if (!bin)
    bin = input.proxyCoreBinFallback?.trim() || null
  if (!bin)
    throw new PackageLaunchError('package_proxy_core_missing', 'proxy core binary is not configured')

  let core: ProxyCoreHandle
  try {
    core = await startProxyCore({
      bin,
      dir: join(input.dataRoot, '.proxy-core'),
      profile: source,
    })
  }
  catch (error) {
    throw new PackageLaunchError('package_launch_failed', 'failed to start bundled proxy core', error)
  }

  return {
    proxy: { server: `http://127.0.0.1:${core.port}` },
    proxyConfig: null,
    stop: () => core.stop(),
  }
}

/**
 * `.mb-run` 带阶段。
 * - running：明文可能比密文新，需回写；
 * - sealed：密文已是最新，只剩清理明文，**绝不**再 syncPayload（残余明文不完整，会把缺失文件当成删除）。
 *
 * 标记存在但内容不是这两种之一（空文件、半截 JSON、无 phase）时失败关闭。
 * 猜成 running 会对可能残缺的明文回写并删掉「缺失」文件的密文；猜成 sealed 会删掉尚未回写的明文。
 */
type RunPhase = 'running' | 'sealed'

const RUN_MARKER = '.mb-run'

const RUN_MARKER_READ_ATTEMPTS = 4
const RUN_MARKER_READ_RETRY_MS = 50

/**
 * 只有 ENOENT 才是「无标记」。
 * 其余错误（Windows 上杀软 / 索引器短暂占用导致的 EPERM / EBUSY / EIO 等）若当成无标记，
 * recoverRun 会清空尚未回写的明文；所以短间隔重试，仍失败就抛错、什么都不清理。
 */
async function readRunPhase(dataRoot: string): Promise<RunPhase | null> {
  let raw: string | null = null
  let lastError: unknown = null
  for (let attempt = 0; attempt < RUN_MARKER_READ_ATTEMPTS; attempt += 1) {
    try {
      raw = await readFile(join(dataRoot, RUN_MARKER), 'utf8')
      break
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return null
      lastError = error
      if (attempt < RUN_MARKER_READ_ATTEMPTS - 1)
        await new Promise(resolve => setTimeout(resolve, RUN_MARKER_READ_RETRY_MS))
    }
  }
  if (raw === null) {
    throw new PackageLaunchError(
      'package_recovery_failed',
      'run marker exists but cannot be read; local data was left untouched',
      lastError,
    )
  }
  let phase: unknown
  try {
    phase = (JSON.parse(raw) as { phase?: unknown } | null)?.phase
  }
  catch {
    phase = undefined
  }
  if (phase === 'running' || phase === 'sealed')
    return phase
  throw new PackageLaunchError(
    'package_recovery_failed',
    'run marker is corrupt; cannot tell whether the local profile was saved. Local data was left untouched',
  )
}

/** 崩溃后留在磁盘上的明文大小；解密会原地覆盖它们，不额外占空间。 */
async function existingPlaintextBytes(dataRoot: string): Promise<number> {
  let total = 0
  for (const relativePath of await listPayloadFiles(dataRoot).catch(() => [] as string[]))
    total += (await stat(payloadPath(dataRoot, relativePath)).catch(() => null))?.size ?? 0
  return total
}

/** 临时文件 → fsync → rename。只 rename 不 fsync 的话，断电后可能留下一个空标记。 */
async function writeRunMarker(dataRoot: string, data: { phase: RunPhase } & Record<string, unknown>): Promise<void> {
  await writeFileAtomic(join(dataRoot, RUN_MARKER), `${JSON.stringify(data)}\n`, { mode: 0o600 })
}

async function recoverRun(input: {
  dataRoot: string
  key: Buffer
  indexExists: boolean
  packageId: string
}): Promise<void> {
  const marker = join(input.dataRoot, RUN_MARKER)
  const phase = await readRunPhase(input.dataRoot)
  if (!phase) {
    // 崩溃在解密中途 / 上次 finalize 已清理：清掉可能残留的明文。
    await clearPlaintextPayload(input.dataRoot)
    return
  }

  if (phase === 'sealed') {
    await clearPlaintextPayload(input.dataRoot)
    await rm(marker, { force: true })
    return
  }

  const files = await listPayloadFiles(input.dataRoot)
  if (files.length === 0) {
    // 标记写在解密之后：running 却无明文 = 上次明文已清空、只差删标记，密文不受影响
    await rm(marker, { force: true })
    return
  }

  if (!input.indexExists) {
    throw new PackageLaunchError(
      'package_recovery_failed',
      'run marker exists but the encrypted payload index is missing',
    )
  }

  const index = await readPayloadIndex({
    dataRoot: input.dataRoot,
    key: input.key,
    packageId: input.packageId,
  })
  await syncPayload({
    dataRoot: input.dataRoot,
    key: input.key,
    index,
    packageId: input.packageId,
  })
  await writeRunMarker(input.dataRoot, { phase: 'sealed' })
  await clearPlaintextPayload(input.dataRoot)
  await rm(marker, { force: true })
}

async function finalizeRun(input: {
  dataRoot: string
  browserDir: string
  key: Buffer
  index: Awaited<ReturnType<typeof readPayloadIndex>>
  packageId: string
  control: PackageBrowserProcessControl
  pid: number | null
}): Promise<PayloadSyncResult> {
  // 进程没退干净就不回写、不清理；错误码原样抛出，不包成 finalize_failed
  await ensureBrowserExited({
    control: input.control,
    browserDir: input.browserDir,
    pid: input.pid,
    waitMs: CLOSE_PROCESS_WAIT_MS,
  })
  try {
    // 强制关窗/进程退出后 Chromium 可能记为 Crashed；下次预检会把它当 error。
    await markChromiumExitNormal(input.browserDir).catch(() => {})
    const result = await syncPayload({
      dataRoot: input.dataRoot,
      key: input.key,
      index: input.index,
      packageId: input.packageId,
    })
    // 先标记 sealed 再清明文；清理中途崩溃时恢复只清理、不回写。
    // syncPayload 返回时密文与索引已刷盘，sealed 标记本身也是 fsync 后才 rename
    await writeRunMarker(input.dataRoot, { phase: 'sealed' })
    await clearPlaintextPayload(input.dataRoot)
    await rm(join(input.dataRoot, RUN_MARKER), { force: true })
    return result
  }
  catch (error) {
    throw new PackageLaunchError(
      'package_finalize_failed',
      'failed to re-encrypt the local profile; data was left in place for recovery',
      error,
    )
  }
}

/**
 * 授权会在服务端扣 1 次，所以一切**不需要 DEK** 的本地检查都放在授权之前，
 * 本地问题不再白扣次数。需要解密后才能做的检查（会话预检、launch 配置、代理配置）仍在授权之后，
 * 见 docs/adr/022-portable-package-license.md。
 */
async function preflightPackageLaunch(input: {
  options: OpenPackageBrowserOptions
  manifest: BrowserPackageManifestV1
  paths: ReturnType<typeof resolvePackagePaths>
}): Promise<void> {
  const { options, manifest, paths } = input
  if (!options.machineHash)
    throw new PackageLaunchError('package_launch_failed', 'machine fingerprint is unavailable')

  // 标记不可读或已损坏，在授权之前就失败，不白扣次数
  const phase = await readRunPhase(paths.dataRoot)
  // 上次的壳被杀而 Chromium 还活着时，恢复（回写或清理）会和它抢文件；同样在授权之前拦住
  if (phase) {
    await ensureBrowserExited({
      control: options.browserProcess ?? defaultBrowserProcess,
      browserDir: join(paths.dataRoot, BROWSER_PACKAGE_PROFILE_DIR, manifest.browserId),
      pid: null,
      waitMs: RECOVERY_PROCESS_WAIT_MS,
    })
  }
  const indexExists = await stat(paths.indexFile).then(info => info.isFile()).catch(() => false)
  if (!indexExists) {
    throw phase
      ? new PackageLaunchError('package_recovery_failed', 'run marker exists but the encrypted payload index is missing')
      : new PackageLaunchError('package_payload_invalid', 'encrypted payload index is missing')
  }

  const chromium = manifest.runtime.cloakbrowser
  if (chromium?.entry) {
    await resolvePackageRuntime(options.packageRoot, chromium.entry).catch((error) => {
      throw new PackageLaunchError('package_runtime_missing', 'bundled Chromium runtime is missing', error)
    })
  }
  const proxyCore = manifest.runtime.proxyCore
  if (proxyCore?.entry) {
    await resolvePackageRuntime(options.packageRoot, proxyCore.entry).catch((error) => {
      throw new PackageLaunchError('package_proxy_core_missing', 'bundled proxy core is missing', error)
    })
  }
  // 启动配置是加密的，授权前看不到；靠导出时写下的 requirements 在扣次数之前拦住「需要内核却没带」
  else if (manifest.requirements.proxyCore && !options.proxyCoreBinFallback?.trim()) {
    throw new PackageLaunchError(
      'package_proxy_core_missing',
      'this package needs the proxy core (node profile or authenticated SOCKS5), but none is bundled',
    )
  }

  // 解密需要的余量：明文大小 × 1.1 + 64 MiB（Chromium 运行期临时文件）；无法获取时不阻塞
  const required = requiredDiskBytes(manifest.payload.plaintextBytes ?? 0)
  const rawFree = await readFreeDiskBytes(paths.dataRoot, options.freeDiskBytes)
  // 崩溃后残留的明文会在恢复后被清掉或被解密覆盖，计入可用空间，否则大 profile 崩溃后永远报空间不足
  const free = rawFree == null ? null : rawFree + (phase ? await existingPlaintextBytes(paths.dataRoot) : 0)
  if (free != null && free < required) {
    throw new PackageLaunchError(
      'package_disk_space_insufficient',
      `not enough free disk space to decrypt the profile (need ${required} bytes, have ${free})`,
    )
  }
}

/**
 * 许可已经不能用于正常启动（耗尽 / 到期）时，用恢复专用授权把上次崩溃留下的明文回写为密文。
 *
 * - 只有 `.mb-run` = running 才需要 DEK；没有标记 / 已 sealed 时启动会被许可拒绝，这里**不动**本地数据。
 * - 恢复授权被拒（吊销、从未启动过、老服务端）或回写失败时返回 false，保留原错误与现场；
 *   明文与标记都还在，下次能恢复时再来。
 * - 返回 true 表示确实完成了一次回写（明文已封回密文、标记已清）。
 */
async function sealLeftoverPlaintext(input: {
  error: unknown
  paths: ReturnType<typeof resolvePackagePaths>
  manifest: BrowserPackageManifestV1
  activateRecovery: () => Promise<ActivatedPackageLicense>
}): Promise<boolean> {
  if (!isPackageLicenseError(input.error))
    return false
  const serverCode = input.error.serverCode
  if (serverCode !== 'package_license_exhausted' && serverCode !== 'package_license_expired')
    return false

  const phase = await readRunPhase(input.paths.dataRoot).catch(() => null)
  if (phase !== 'running')
    return false

  let recovery: ActivatedPackageLicense
  try {
    recovery = await input.activateRecovery()
  }
  catch {
    return false
  }
  try {
    if (!recovery.recoveryOnly)
      return false
    const indexExists = await stat(input.paths.indexFile).then(info => info.isFile()).catch(() => false)
    await recoverRun({
      dataRoot: input.paths.dataRoot,
      key: recovery.dek,
      indexExists,
      packageId: input.manifest.packageId,
    })
    return true
  }
  catch {
    return false
  }
  finally {
    recovery.dek.fill(0)
  }
}

export async function openPackageBrowser(
  options: OpenPackageBrowserOptions,
): Promise<PackageBrowserHandle> {
  const paths = resolvePackagePaths(options.packageRoot)
  const manifest = await readBrowserPackageManifest(options.packageRoot)
  await ensureInstallRoot({ packageRoot: options.packageRoot, allowRebind: options.allowRebind })
  const licenseKey = await readBrowserPackageLicenseKey(options.packageRoot)
  const currentPlatform = resolveNodePlatform(process.platform)

  const browserProcess = options.browserProcess ?? defaultBrowserProcess
  const progress = (phase: PackageLaunchPhase) => options.onProgress?.(phase)
  progress('preflight')
  await preflightPackageLaunch({ options, manifest, paths })
  progress('verifying_license')

  let legacyHashes: Promise<string[]> | null = null
  const legacyMachineHashes = (): Promise<string[]> => {
    legacyHashes ??= options.getLegacyMachineHashes
      ? options.getLegacyMachineHashes().catch(() => [])
      : Promise.resolve([])
    return legacyHashes
  }

  let dek: Buffer
  let claims: PackageLaunchTokenClaims | null = null
  if (options.licenseOverride) {
    dek = Buffer.from(options.licenseOverride.dek)
    claims = options.licenseOverride.claims ?? null
  }
  else {
    const runActivation = (purpose?: PackageActivatePurpose, legacy?: string[]) => activatePackageLicense({
      serverUrl: manifest.license.serverUrl,
      licenseKey,
      packageId: manifest.packageId,
      licenseId: manifest.license.id,
      machineHash: options.machineHash,
      legacyMachineHashes: legacy,
      machineLabel: options.machineLabel ?? null,
      appVersion: options.appVersion ?? null,
      publicKey: options.publicKey,
      purpose,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.activationTimeoutMs,
      totalTimeoutMs: options.activationTotalTimeoutMs,
    })
    const activateWithLegacyRetry = async (purpose?: PackageActivatePurpose): Promise<ActivatedPackageLicense> => {
      try {
        // 恢复授权只给「在本机启动过」的许可，服务端按激活记录判定。本机若只以旧算法指纹
        // 启动过（bind_mode none 不会返回 machine_mismatch 触发重试），首个请求就要带上旧指纹。
        const legacy = purpose === 'recover' ? await legacyMachineHashes() : undefined
        return await runActivation(purpose, legacy?.length ? legacy : undefined)
      }
      catch (err) {
        // 许可绑定的是本机按旧算法的指纹：带上旧哈希重试一次，由服务端改绑。绑定校验先于计数，失败的那次不扣次数。
        if (!isPackageLicenseError(err) || err.serverCode !== 'package_license_machine_mismatch')
          throw err
        const legacy = await legacyMachineHashes()
        if (legacy.length === 0)
          throw err
        return runActivation(purpose, legacy)
      }
    }

    let activated: ActivatedPackageLicense
    try {
      activated = await activateWithLegacyRetry()
    }
    catch (error) {
      // 许可已经耗尽 / 到期，但上次崩溃留下的明文可能还在磁盘上。
      // 用一次「恢复专用」授权（不计数、不能启动）把它回写为密文，再把原错误抛给用户。
      if (await sealLeftoverPlaintext({
        error,
        paths,
        manifest,
        activateRecovery: () => activateWithLegacyRetry('recover'),
      })) {
        const reason = isPackageLicenseError(error) && error.serverCode === 'package_license_expired'
          ? 'expired'
          : 'exhausted'
        throw new PackageLaunchError(
          'package_license_unusable_after_recovery',
          `the license is ${reason}, so the browser cannot be launched. The profile left by the last crash was re-encrypted and saved.`,
          error,
        )
      }
      throw error
    }
    dek = activated.dek
    claims = activated.claims
  }

  let index: Awaited<ReturnType<typeof readPayloadIndex>> | null = null
  let proxy: PreparedProxy | null = null
  let session: BrowserSession | null = null
  let decrypted = false
  let finalized = false

  try {
    progress('recovering')
    const indexExists = await stat(paths.indexFile).then(() => true).catch(() => false)
    await recoverRun({
      dataRoot: paths.dataRoot,
      key: dek,
      indexExists,
      packageId: manifest.packageId,
    })

    progress('decrypting')
    index = await readPayloadIndex({
      dataRoot: paths.dataRoot,
      key: dek,
      packageId: manifest.packageId,
    })
    try {
      await decryptPayload({ dataRoot: paths.dataRoot, key: dek, index })
    }
    catch (error) {
      // 解密中途失败不留半截明文
      await clearPlaintextPayload(paths.dataRoot).catch(() => {})
      throw error
    }
    decrypted = true

    await mkdir(paths.dataRoot, { recursive: true })
    await writeRunMarker(paths.dataRoot, {
      phase: 'running',
      browserId: manifest.browserId,
      startedAt: new Date().toISOString(),
    })

    const browserDir = join(paths.dataRoot, BROWSER_PACKAGE_PROFILE_DIR, manifest.browserId)
    await stat(browserDir).catch((error) => {
      throw new PackageLaunchError('package_payload_invalid', 'decrypted browser profile is missing', error)
    })

    // 崩溃/强杀后先修正 exit_type，避免每次启动都在预检阶段失败并消耗次数。
    await markChromiumExitNormal(browserDir).catch(() => {})
    const precheck = await precheckBrowserSession(browserDir)
    if (!precheck.ok)
      throw new PackageLaunchError('package_session_invalid', formatSessionPrecheckFailure(precheck))

    progress('preparing_profile')
    const preparedProfile = await prepareProfile({
      dataRoot: paths.dataRoot,
      browserDir,
      machineHash: options.machineHash,
      getLegacyMachineHashes: legacyMachineHashes,
      currentPlatform,
    })

    // 上次崩溃可能留下明文 mihomo 配置；启动前清掉。
    await rm(join(paths.dataRoot, '.proxy-core'), { recursive: true, force: true }).catch(() => {})

    const preparedLaunch = await readLaunchConfig(paths.dataRoot)
    progress('starting_proxy')
    proxy = await startPackageProxy({
      manifest,
      packageRoot: options.packageRoot,
      dataRoot: paths.dataRoot,
      launchConfig: preparedLaunch.config,
      proxyCoreBinFallback: options.proxyCoreBinFallback ?? null,
    })

    const config: BrowserLaunchConfig = {
      ...preparedLaunch.config.launch,
      extensionDirs: preparedLaunch.extensionDirs,
      geoLookupPending: false,
      proxy: proxy.proxy,
      proxyConfig: proxy.proxyConfig,
    }

    progress('launching_browser')
    session = await options.launcher.launch({
      browserDir,
      config,
      storageState: preparedProfile.storageState,
    })

    if (preparedProfile.injected && preparedProfile.storageState)
      await applyPortableAuthToContext(session.context, preparedProfile.storageState).catch(() => {})

    await writeProfileMarker({
      dataRoot: paths.dataRoot,
      browserDir,
      machineHash: options.machineHash,
      currentPlatform,
    })

    progress('running')

    let resolveClose: () => void = () => {}
    const closeSignal = new Promise<void>((resolve) => {
      resolveClose = resolve
    })
    const disposeWatch = session.watchShutdown(() => resolveClose())
    const onContextClose = () => resolveClose()
    session.context.once('close', onContextClose)

    const activeSession = session
    const activeProxy = proxy
    const activeIndex = index
    let closing: Promise<PackageCloseResult> | null = null
    const startedAt = Date.now()

    const handle: PackageBrowserHandle = {
      browserId: manifest.browserId,
      manifest,
      license: claims,
      session: activeSession,
      waitForClose: () => closeSignal,
      close: () => {
        closing ??= (async () => {
          disposeWatch()
          try {
            activeSession.context.off('close', onContextClose)
          }
          catch {
            // context 可能已销毁
          }
          let closeError: unknown = null
          try {
            await activeSession.close()
          }
          catch (error) {
            closeError = error
          }
          try {
            await activeProxy.stop()
          }
          catch (error) {
            closeError = closeError ?? error
          }
          try {
            progress('finalizing')
            const result = await finalizeRun({
              dataRoot: paths.dataRoot,
              browserDir,
              key: dek,
              index: activeIndex,
              packageId: manifest.packageId,
              control: browserProcess,
              pid: activeSession.pid,
            })
            finalized = true
            return { ...result, durationMs: Date.now() - startedAt }
          }
          finally {
            dek.fill(0)
          }
          // closeError 不阻断数据回写；回写失败会以 PackageLaunchError 抛出。
        })().catch((error) => {
          if (error instanceof PackageLaunchError)
            throw error
          throw new PackageLaunchError('package_launch_failed', 'failed to close packaged browser', error)
        })
        return closing
      },
    }
    return handle
  }
  catch (error) {
    try {
      await session?.close()
    }
    catch {
      // 继续回收
    }
    try {
      await proxy?.stop()
    }
    catch {
      // 继续回收
    }
    if (decrypted && index && !finalized) {
      try {
        await finalizeRun({
          dataRoot: paths.dataRoot,
          browserDir: join(paths.dataRoot, BROWSER_PACKAGE_PROFILE_DIR, manifest.browserId),
          key: dek,
          index,
          packageId: manifest.packageId,
          control: browserProcess,
          pid: session?.pid ?? null,
        })
      }
      catch {
        // 保留明文与 .mb-run，下次启动恢复；原始错误更重要
      }
    }
    dek.fill(0)
    if (error instanceof PackageLaunchError || isPackageLicenseError(error) || error instanceof BrowserPackageError)
      throw error
    throw new PackageLaunchError('package_launch_failed', 'failed to launch packaged browser', error)
  }
}

function isPackageLicenseError(error: unknown): error is PackageLicenseClientError {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'PackageLicenseClientError')
}
