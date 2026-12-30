import { randomUUID } from 'node:crypto'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  LOG_EVENTS,
  type Browser,
  type BrowserLaunchConfig,
  type BrowserSyncVersion,
  type StartPhase,
  type SyncPhase,
} from '@mb-browser/shared'
import { coreChild } from '../diagnostics/logger.js'
import type { BrowserContext } from 'playwright-core'
import type { MbRuntime } from '../runtime/mb-runtime.js'
import { ApiHttpError } from '../api/client.js'
import { createSyncClient } from '../sync/client.js'
import { loadLocalSyncState, LOCAL_SYNC_STATE_FILENAME } from '../sync/local-sync-state.js'
import { buildBrowserManifest } from '../sync/browser-manifest.js'
import { readPullPending } from '../sync/pull-pending.js'
import { assertSafeLocalId, SyncIntegrityError } from '../sync/safe-path.js'
import { detectSyncConflict, SyncConflictError } from '../sync/sync-conflict.js'
import { resolveBrowserTimings, type BrowserTimings } from './timings.js'
import type { BrowserLauncher } from './browser-launcher.js'
import { isContextOpen } from './browser-context-utils.js'
import { hasLocalBrowserData, prepareBrowserDirForLaunch } from './browser-restore.js'
import {
  applyPortableAuthToContext,
  writeCookiePlatform,
} from './portable-auth.js'
import { reportSyncFailure } from './sync-failure-report.js'
import { markChromiumExitNormal } from './session-boot.js'
import { resolveAutoGeoForProxy, resolveLaunchConfigFromApi } from './resolve-launch-config.js'
import {
  formatSessionPrecheckFailure,
  precheckBrowserSession,
  type SessionPrecheckResult,
} from './session-precheck.js'
import {
  abandonBrowserSyncShutdown,
  runBrowserSyncShutdown,
  startSyncAgent,
  type SyncAgentHandle,
} from './sync-agent.js'
import { pullBrowserSync, uploadBrowserSync } from '../sync/version-sync.js'
import { SyncPullFailedError } from '../sync/sync-pull-error.js'
import { SyncLockKeeper, SyncLockLostError } from '../sync/lock-keeper.js'
import { StartCancelledError } from './start-cancelled.js'
import { StopAbandonedError } from './stop-abandoned.js'
import { materializeBrowserExtensions } from './extensions-materialize.js'
import { appendProxyCoreLogTail, LEGACY_PROXY_CORE_DIRNAME, proxyCoreRuntimeDir, socks5UpstreamForEndpoint, startProxyCore, type ProxyCoreHandle, type ProxyCoreSource } from './proxy-core.js'
import { SessionExpiredError } from '../auth/session-refresh.js'
import {
  assessForceUploadHint,
  type ForceUploadHint,
} from './force-upload-hint.js'

export interface RunningInstance {
  instanceId: string
  browserId: string
  pid: number | null
  status: 'starting' | 'running' | 'stopping' | 'syncing' | 'stopped' | 'error'
  syncPhase?: SyncPhase
  /** 失败时停留在哪个同步阶段；重试开始时清除。 */
  failedSyncPhase?: SyncPhase
  startPhase?: StartPhase
  error?: string
  /** 本会话关窗 / Stop 不上传（启动时选定）。 */
  skipUploadOnStop?: boolean
  /** 锁已被接管（续期返回 lock_lost）：停止周期上传，关闭时不上传。 */
  lockLost?: boolean
  /** 本会话启动时已尝试用 portable storageState 恢复跨 OS 登录。 */
  portableAuthRestored?: boolean
}

/** 启动时发现「本地脏 + 云端 head 前进」的处置策略。 */
export type SyncConflictPolicy = 'abort' | 'use_cloud' | 'use_local'

export interface StartBrowserOptions {
  /** 本会话关闭时跳过云端上传，避免旧实例覆盖远端。 */
  skipUploadOnStop?: boolean
  /** 冲突策略：默认 abort 抛 SyncConflictError，由 renderer 三选。 */
  conflictPolicy?: SyncConflictPolicy
}

export interface StopInstanceOptions {
  fromBrowserClose?: boolean
  /** 跳过云端上传；只关闭 Browser 并释放锁。 */
  skipSync?: boolean
  /** 诊断用：停止请求来源（ipc / lifecycle / stale / shutdown / takeover / restart）。 */
  source?: string
}

export interface StopAllInstancesOptions {
  skipSync?: boolean
}

interface ManagedInstance {
  instance: RunningInstance
  context: BrowserContext | null
  syncAgent: SyncAgentHandle | null
  browserDir: string
  lockAcquired: boolean
  /** 持锁续期器，生命周期从 acquire 到 Stop 上传结束，独立于心跳。 */
  lockKeeper?: SyncLockKeeper
  /** ADR-021：该实例的本地代理内核（VLESS 等），随实例启停。 */
  proxyCore?: ProxyCoreHandle
  abandonRequested?: boolean
  /** 启动时用户选的「本会话不上传」；与丢锁后临时置位的 instance.skipUploadOnStop 区分。 */
  userSkipUpload: boolean
  /** 带上传的 Stop 进行中时存在；实例被放弃时 abort，上传在下一个检查点中止且不 push。 */
  stopAbort?: AbortController
  disposeLifecycleWatch?: () => void
  /** 已回调给 UI 的接管请求，避免 10s 轮询重复弹窗/通知。 */
  seenTakeoverIds: Set<string>
  /** 启动中收到 Stop 时 abort；start 在每个 await 之后检查并回滚。 */
  startAbort?: AbortController
  /** start 结束（成功 / 失败 / 取消回滚完成）时 resolve。 */
  startSettled?: Promise<void>
  /** 进行中的 Stop；重复 Stop 返回同一个 Promise。 */
  stopPromise?: Promise<void>
  /** 进行中的放弃流程；期间到达的任何 Stop 都返回它，不再重新进入上传。 */
  abandonPromise?: Promise<void>
}

export interface BrowserControllerDeps {
  getRuntime: () => MbRuntime
  getBrowsersDir: () => string
  getMachineId: () => string
  getPlatform: () => import('@mb-browser/shared').BrowserPlatform
  /** ADR-021：本地代理内核可执行文件（Desktop 打包路径；缺省回落 MB_PROXY_CORE_BIN）。 */
  getProxyCoreBin?: () => string | null | undefined
  launcher: BrowserLauncher
  onInstancesChanged?: () => void
  isShuttingDown?: () => boolean
  onFullBackupPrompt?: (reason: string) => Promise<'full' | 'delta'>
  /** 运行中实例收到接管请求：desktop 弹窗让持有者决定 */
  onTakeoverIncoming?: (payload: { instanceId: string, request: import('@mb-browser/shared').TakeoverRequest }) => void
  /** 测试注入的短 timings（心跳/轮询/关停等待）；生产省略。 */
  timings?: Partial<BrowserTimings>
}

/**
 * 启动配置（代理、密钥、geo）解析失败。启动必须中止——
 * 退回「无代理」配置等于用真实 IP、宿主机时区启动。可重试；code 经 IPC 透传。
 */
export class LaunchConfigError extends Error {
  readonly code = 'launch_config_failed'

  constructor(readonly cause: unknown) {
    super(`Launch config failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'LaunchConfigError'
  }
}

/** source abort 时带着同一个 reason abort target。 */
function forwardAbort(source: AbortSignal, target: AbortController): void {
  if (source.aborted) {
    target.abort(source.reason)
    return
  }
  source.addEventListener('abort', () => target.abort(source.reason), { once: true })
}

export class BrowserController {
  private instances = new Map<string, ManagedInstance>()
  private heartbeatTimers = new Map<string, ReturnType<typeof setInterval>>()
  private takeoverTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly timings: BrowserTimings
  /** 每个 Browser 一条串行队列（start / forceUpload / resolveSyncConflict / fork）。 */
  private readonly browserQueues = new Map<string, Promise<unknown>>()
  /** 每个 Browser 的取消代数；Stop 时加一，入队时记下的代数与之不符即视为已取消。 */
  private readonly cancelGenerations = new Map<string, number>()
  /** 进行中的 stopAllInstances 数量；大于 0 时不接受新的排队操作。 */
  private shutdownDepth = 0

  constructor(private readonly deps: BrowserControllerDeps) {
    this.timings = resolveBrowserTimings(deps.timings)
  }

  private notifyInstancesChanged(): void {
    this.deps.onInstancesChanged?.()
  }

  private isShutdownInProgress(): boolean {
    return this.shutdownDepth > 0 || this.deps.isShuttingDown?.() === true
  }

  private bumpCancelGeneration(browserId: string): void {
    this.cancelGenerations.set(browserId, (this.cancelGenerations.get(browserId) ?? 0) + 1)
  }

  /**
   * 同一 Browser 的生命周期操作串行执行；Stop 不排队（它要能取消进行中的 start）。
   * 排队期间收到 Stop / 退出的操作在出队时直接拒绝——它们还没有实例，Stop 取消不到。
   * fn 收到的 assertActive 用于在「登记实例之前的等待」之后复查。
   */
  private exclusive<T>(browserId: string, fn: (assertActive: () => void) => Promise<T>): Promise<T> {
    // 所有排队操作的入口；非法 id 不入队、不发请求
    try {
      assertSafeLocalId('browserId', browserId)
    }
    catch (err) {
      return Promise.reject(err)
    }
    if (this.isShutdownInProgress())
      return Promise.reject(new StartCancelledError(browserId))
    const generation = this.cancelGenerations.get(browserId) ?? 0
    const assertActive = () => {
      if (this.isShutdownInProgress() || (this.cancelGenerations.get(browserId) ?? 0) !== generation)
        throw new StartCancelledError(browserId)
    }
    const prev = this.browserQueues.get(browserId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(() => {
      assertActive()
      return fn(assertActive)
    })
    const tail = run.then(() => {}, () => {})
    this.browserQueues.set(browserId, tail)
    void tail.then(() => {
      if (this.browserQueues.get(browserId) === tail)
        this.browserQueues.delete(browserId)
    })
    return run
  }

  /**
   * 创建续期器（间隔沿用心跳间隔，测试可注入短值）。
   * 传 baselineDir 时，锁过期后可凭「head 仍等于该目录的影子版本」恢复持锁；
   * 一次性操作（强制上传、保留云端拉取）不传，丢锁即中止。
   */
  private createLockKeeper(
    browserId: string,
    instanceId: string,
    onLockLost?: () => void,
    baselineDir?: string,
  ): SyncLockKeeper {
    return new SyncLockKeeper({
      api: this.api,
      browserId,
      instanceId,
      ttlSeconds: 600,
      intervalMs: this.timings.heartbeatIntervalMs,
      onLockLost,
      getLocalVersion: baselineDir
        ? async () => (await loadLocalSyncState(baselineDir))?.version ?? null
        : undefined,
    })
  }

  /** 锁被接管：停止周期上传；Stop 时先尝试重新抢锁，抢不到才不上传。 */
  private markLockLost(managed: ManagedInstance): void {
    const { instance } = managed
    if (instance.lockLost)
      return
    instance.lockLost = true
    instance.skipUploadOnStop = true
    managed.syncAgent?.setPeriodicUploadEnabled(false)
    this.notifyInstancesChanged()
  }

  private get api() {
    return this.deps.getRuntime().api
  }

  /** 拼本地路径的唯一入口，browserId 必须是单个安全路径段。 */
  private browserDir(browserId: string): string {
    assertSafeLocalId('browserId', browserId)
    return join(this.deps.getBrowsersDir(), browserId)
  }

  async listBrowsers(): Promise<Browser[]> {
    if (this.deps.isShuttingDown?.())
      return []
    try {
      return await this.api.listBrowsers()
    }
    catch (err) {
      if (this.deps.isShuttingDown?.())
        return []
      // 鉴权失败必须上抛，否则 UI 会误显示「尚无浏览器」
      if (err instanceof SessionExpiredError)
        throw err
      coreChild({ phase: 'BrowserController' }).error(LOG_EVENTS.browserListFail, 'failed to list browsers', { err })
      return []
    }
  }

  async createBrowser(name: string): Promise<Browser> {
    return this.api.createBrowser({ name })
  }

  /** 手动 / Start 共用：本地 Session 磁盘预检（不启动 Chromium）。 */
  async precheckSession(browserId: string): Promise<SessionPrecheckResult> {
    const browserDir = this.browserDir(browserId)
    await mkdir(browserDir, { recursive: true })
    return precheckBrowserSession(browserDir)
  }

  /**
   * 未运行时强制 full 上传本机 profile（关窗失败 / 锁冲突后补推）。
   * 锁被其它存活实例占用时 API 会 409，不抢活锁。
   */
  async forceUploadBrowser(browserId: string): Promise<BrowserSyncVersion> {
    return this.exclusive(browserId, () => this.forceUploadUnlocked(browserId))
  }

  private async forceUploadUnlocked(browserId: string): Promise<BrowserSyncVersion> {
    const busy = [...this.instances.values()].find((m) => {
      if (m.instance.browserId !== browserId)
        return false
      const s = m.instance.status
      return s === 'starting' || s === 'running' || s === 'stopping' || s === 'syncing'
    })
    if (busy)
      throw new Error('Browser is running. Stop it before force upload.')

    const browserDir = this.browserDir(browserId)
    // 本机没有 profile 数据时拒绝（不建目录、不抢锁、不发写请求）——
    // force 会跳过 parent 校验，空 manifest 会直接成为 head
    if (!(await this.hasUploadableLocalData(browserDir))) {
      throw new SyncIntegrityError(
        'This machine has no profile data for this browser; refusing to overwrite the cloud with an empty profile',
        'local_profile_empty',
      )
    }

    const instanceId = randomUUID()
    const log = coreChild({
      phase: 'BrowserController.forceUpload',
      browserId,
      instanceId,
    })

    // 强制上传全程续期；锁丢失即中止且不 push
    const keeper = this.createLockKeeper(browserId, instanceId)
    await keeper.acquire()
    try {
      log.info(LOG_EVENTS.browserForceUploadStart, 'force full upload start')
      const version = await uploadBrowserSync({
        api: this.api,
        browserId,
        instanceId,
        browserDir,
        mode: 'full',
        // 覆盖 head，避免并发/落后 baseline 时 409
        force: true,
        signal: keeper.signal,
      })
      log.info(LOG_EVENTS.browserForceUploadSuccess, 'force full upload done', {
        version: version.version,
        uploadedBytes: version.uploadedBytes,
      })
      return version
    }
    finally {
      await keeper.release().catch((err) => {
        log.warn(LOG_EVENTS.browserForceUploadReleaseLockFail, 'force upload release lock failed', {
          err,
        })
      })
    }
  }

  /** 目录存在、有 profile 标记且同步范围内至少有一个文件。 */
  private async hasUploadableLocalData(browserDir: string): Promise<boolean> {
    if (!(await hasLocalBrowserData(browserDir)))
      return false
    return Object.keys(await buildBrowserManifest(browserDir)).length > 0
  }

  /** 是否建议显示「强制上传」（本机相对上次成功上传有变更等）。 */
  async getForceUploadHint(browserId: string): Promise<ForceUploadHint> {
    const browserDir = this.browserDir(browserId)
    const head = await this.api.getSyncHead(browserId).catch(() => null)
    return assessForceUploadHint(browserDir, head)
  }

  async start(
    browserId: string,
    config: BrowserLaunchConfig = {},
    options?: StartBrowserOptions,
  ): Promise<RunningInstance> {
    // 同一 Browser 的 start 串行——并发两次 start 只会启动一个浏览器，第二次拿到同一个实例
    return this.exclusive(browserId, assertActive => this.startUnlocked(browserId, config, options, assertActive))
  }

  private async startUnlocked(
    browserId: string,
    config: BrowserLaunchConfig,
    options: StartBrowserOptions | undefined,
    assertActive: () => void,
  ): Promise<RunningInstance> {
    const skipUploadOnStop = options?.skipUploadOnStop === true
    const stale = [...this.instances.entries()].find(
      ([, m]) => m.instance.browserId === browserId
        && (m.instance.status === 'running'
          || m.instance.status === 'starting'
          || m.instance.status === 'stopping'
          || m.instance.status === 'syncing'),
    )
    if (stale) {
      const [staleId, managed] = stale
      if (managed.instance.status === 'starting') {
        // 串行队列下不应出现；保险起见等那次 start 结束，绝不把启动中的实例当 stale 清理
        await managed.startSettled
        const current = this.instances.get(staleId)
        if (current?.instance.status === 'running')
          return current.instance
      }
      else if (managed.instance.status === 'running' && managed.context && isContextOpen(managed.context)) {
        return managed.instance
      }
      else if (managed.instance.status === 'stopping' || managed.instance.status === 'syncing') {
        // 同一 Browser 的 stop 尚未完成（flush/terminate/上传）：等它结束后再启动，
        // 否则新进程会与旧进程争用同一 profile，Session 恢复随机失败。
        await managed.stopPromise?.catch(() => {})
        await this.waitUntilInstanceRemoved(staleId)
      }
      else {
        // 重复 start 使启动中的实例被停止：观测点
        coreChild({ phase: 'BrowserController', browserId, instanceId: staleId }).warn(
          LOG_EVENTS.browserStartStale,
          'start found active instance; stopping before relaunch',
          { staleStatus: managed.instance.status, hadContext: managed.context !== null },
        )
        // 内部清理不算用户的 Stop：不推进取消代数，否则会误拒排在后面的 start
        await this.stopInstanceInternal(staleId, { source: 'stale' }).catch(() => {})
      }
      // 上面的等待期间可能收到 Stop / 退出；此时还没登记实例，Stop 取消不到，自己复查
      assertActive()
    }

    const instanceId = randomUUID()
    const browserDir = this.browserDir(browserId)
    const log = coreChild({ phase: 'BrowserController', browserId, instanceId })

    const instance: RunningInstance = {
      instanceId,
      browserId,
      pid: null,
      status: 'starting',
      startPhase: 'acquiring_lock',
      skipUploadOnStop: skipUploadOnStop || undefined,
    }

    const managed: ManagedInstance = {
      instance,
      context: null,
      syncAgent: null,
      browserDir,
      lockAcquired: false,
      userSkipUpload: skipUploadOnStop,
      seenTakeoverIds: new Set(),
      startAbort: new AbortController(),
    }
    let settleStart!: () => void
    managed.startSettled = new Promise<void>((resolve) => {
      settleStart = resolve
    })
    this.instances.set(instanceId, managed)
    this.notifyInstancesChanged()

    const reportStart = (phase: StartPhase) => {
      instance.startPhase = phase
      this.notifyInstancesChanged()
    }
    // 每个 await 之后检查是否已被 Stop 取消；取消则抛出，由 catch 统一回滚
    const checkpoint = () => {
      if (managed.startAbort?.signal.aborted)
        throw new StartCancelledError(browserId)
    }

    try {
      // 旧版本把代理配置（含凭据）写在 browserDir/.proxy-core，删除残留
      await rm(join(browserDir, LEGACY_PROXY_CORE_DIRNAME), { recursive: true, force: true }).catch(() => {})

      reportStart('acquiring_lock')
      // acquire 成功即开始续期，贯穿拉取、扩展物化与启动（首个心跳在启动之后）
      const keeper = this.createLockKeeper(browserId, instanceId, () => this.markLockLost(managed), browserDir)
      managed.lockKeeper = keeper
      await keeper.acquire()
      managed.lockAcquired = true
      checkpoint()
      // 抢到锁之后才建目录，抢锁失败不留下空目录
      await mkdir(browserDir, { recursive: true })

      reportStart('pulling_sync')
      // 冲突检测必须在 pull 覆盖本地之前；默认 abort 交给 renderer 三选
      // 读 head 失败即启动失败，不能当作「云端为空」继续
      const head = await this.api.getSyncHead(browserId).catch((err) => {
        throw new SyncPullFailedError(err)
      })
      // 本地有变更但与 head 内容一致（上次 push 已生效、影子没记下）时对齐影子，不算冲突
      // 影子读不了（EBUSY / EACCES）或 head 记录取不到时中止，不当作「基线未知」去问用户
      const conflict = await detectSyncConflict(browserDir, head, browserId, this.api).catch((err) => {
        throw new SyncPullFailedError(err)
      })
      // 保留云端：必须忽略本地基线走全量对账——增量拉取只写链上变过的文件，
      // 本地改过而链上没动的文件会原样留下，并被记进影子当作「已同步」
      let discardLocalBaseline = false
      if (conflict) {
        const policy = options?.conflictPolicy ?? 'abort'
        if (policy === 'abort')
          throw new SyncConflictError(conflict)
        if (policy === 'use_cloud')
          discardLocalBaseline = true
        if (policy === 'use_local') {
          // 保留本机：先把本地状态推成新 head，随后 pull 自然 noop
          log.warn(LOG_EVENTS.syncConflict, 'sync conflict: keeping local', { changedFiles: conflict.changedFiles })
          await uploadBrowserSync({
            api: this.api,
            browserId,
            instanceId,
            browserDir,
            mode: 'full',
            force: true,
            signal: keeper.signal,
          })
        }
      }

      const sync = createSyncClient({ api: this.api, instanceId })
      // 拉取失败即启动失败（外层 catch 释放锁、实例标 error）；
      // 只有云端确认无 head 时 pull 返回 noop，才允许以空白 profile 启动
      await pullBrowserSync({
        api: this.api,
        browserId,
        browserDir,
        instanceId,
        discardLocalBaseline,
      }).catch((err) => {
        log.error(LOG_EVENTS.syncPullFail, 'sync pull failed; aborting start', { err })
        throw new SyncPullFailedError(err)
      })
      // 拉取期间锁被接管 → 中止启动
      keeper.throwIfLost()
      checkpoint()
      // storage-state 下载或遗留 bundle 解包失败同样中止启动——
      // 以登出态 / 半个目录启动，周期抓取与 Stop 会把它写回云端
      const prepared = await prepareBrowserDirForLaunch(sync, browserId, browserDir, {
        platform: this.deps.getPlatform(),
      }).catch((err) => {
        log.error(LOG_EVENTS.syncPullFail, 'preparing browser dir failed; aborting start', { err })
        throw new SyncPullFailedError(err)
      })
      const { storageState, portableAuthMode, portableAuthRestored } = prepared
      checkpoint()

      // 预检看的是拉取之后、即将交给 Chromium 的目录；拉取前的本地状态可能马上被覆盖。
      // 硬崩溃留下的 exit_type 先修正再查（与导出包启动一致），否则崩溃过的 profile 永远过不了预检；
      // 只在不是 Normal 时改写 Preferences，避免刚拉取的目录无故变脏
      reportStart('prechecking_session')
      let precheck = await precheckBrowserSession(browserDir)
      if (precheck.checks.some(c => c.id === 'exit_type' && !c.ok)) {
        log.warn('session.precheck.exit_type_repaired', 'last exit was unclean; marking exit_type Normal before launch')
        await markChromiumExitNormal(browserDir)
        precheck = await precheckBrowserSession(browserDir)
      }
      if (!precheck.ok)
        throw new Error(formatSessionPrecheckFailure(precheck))
      checkpoint()

      // ADR-020：扩展物化在 profile 拉取之后、Chromium 启动之前；失败即启动失败。
      reportStart('materializing_extensions')
      const extT0 = Date.now()
      const extensionDirs = await materializeBrowserExtensions({
        api: this.api,
        browserId,
        cacheRoot: join(this.deps.getBrowsersDir(), '.mb-extensions'),
      })
      if (extensionDirs.length > 0) {
        log.info(LOG_EVENTS.browserExtensionMaterialize, 'browser extensions materialized', {
          dirs: extensionDirs.length,
          durationMs: Date.now() - extT0,
        })
      }

      // ADR-021：绑定的代理档案优先于 legacy proxy_*；core 档案按实例起停本地内核。
      // 任何一步失败都必须中止启动（绝不静默直连）。
      let effectiveConfig: BrowserLaunchConfig
        = extensionDirs.length > 0 ? { ...config, extensionDirs } : config
      const boundProfile = await this.api.getBrowserProxyProfile(browserId)
      if (boundProfile?.kind === 'endpoint') {
        const proxy = boundProfile.config as import('@mb-browser/shared').ProxyEndpointProfileConfig
        effectiveConfig = {
          ...effectiveConfig,
          proxy: {
            server: proxy.server,
            username: proxy.username ?? undefined,
            password: proxy.password ?? undefined,
            bypass: proxy.bypass ?? undefined,
          },
        }
      }
      // 内核来源：core 档案；或带认证的 SOCKS5 端点（档案或 Browser 自定义代理）——Chromium 不支持 SOCKS5 认证
      const coreSource: ProxyCoreSource | null = boundProfile && boundProfile.kind !== 'endpoint'
        ? boundProfile.config as import('@mb-browser/shared').ProxyCoreProfileConfig
        : socks5UpstreamForEndpoint(effectiveConfig.proxy)
      if (coreSource) {
        const bin = this.deps.getProxyCoreBin?.() ?? process.env.MB_PROXY_CORE_BIN?.trim()
        if (!bin)
          throw new Error('Proxy core binary is not configured (browser uses a local-core proxy profile or an authenticated SOCKS5 proxy)')
        const core = await startProxyCore({
          bin,
          dir: proxyCoreRuntimeDir(this.deps.getBrowsersDir(), instanceId),
          profile: coreSource,
        })
        managed.proxyCore = core
        effectiveConfig = {
          ...effectiveConfig,
          // bypass 对本地端口没有意义：内核只有一个出站，所有流量都走它
          proxy: { server: `http://127.0.0.1:${core.port}` },
          proxyConfig: null,
        }
        log.info(LOG_EVENTS.proxyCoreStart, 'proxy core started', { port: core.port, upstream: coreSource.protocol })
      }

      // ADR-021 §4：core 档案的 geo 必须经本地内核探测；失败即中止启动（不回退直连）
      if (effectiveConfig.geoLookupPending) {
        // 经内核查询失败时，真实原因（节点握手超时等）只在内核日志里，拼进错误信息
        const geo = await resolveAutoGeoForProxy({
          api: this.api,
          browserId,
          proxy: effectiveConfig.proxy ?? null,
        }).catch((err) => {
          throw appendProxyCoreLogTail(err, managed.proxyCore)
        })
        effectiveConfig = {
          ...effectiveConfig,
          timezone: geo.timezone,
          locale: geo.locale,
          countryCode: geo.countryCode,
          geoLookupPending: false,
        }
      }

      checkpoint()
      managed.lockKeeper?.throwIfLost()
      const session = await this.deps.launcher.launch({
        browserDir,
        config: effectiveConfig,
        storageState,
        onProgress: reportStart,
      })
      // 先挂到实例上：之后任何失败 / 取消都由 catch 关闭它，不留孤儿浏览器
      managed.context = session.context
      instance.pid = session.pid
      checkpoint()

      if (portableAuthMode === 'inject' && storageState) {
        await applyPortableAuthToContext(session.context, storageState).catch((err) => {
          log.warn(LOG_EVENTS.authPortableInjectFail, 'portable auth inject failed', {
            err,
          })
        })
      }

      await writeCookiePlatform(browserDir, this.deps.getPlatform()).catch(() => {})
      checkpoint()

      managed.disposeLifecycleWatch = session.watchShutdown(() => {
        coreChild({ phase: 'BrowserController', browserId, instanceId }).info(LOG_EVENTS.browserClosed, 'browser closed')
        void this.stopInstance(instanceId, {
          fromBrowserClose: true,
          skipSync: skipUploadOnStop,
          source: 'lifecycle',
        })
      })

      managed.syncAgent = await startSyncAgent(
        this.api,
        browserId,
        instanceId,
        session.context,
        browserDir,
        instance.pid,
        { enablePeriodicUpload: !skipUploadOnStop, timings: this.timings },
      )
      checkpoint()

      // 一切就绪后才进入 running；此前收到的 Stop 都按「取消启动」处理
      instance.status = 'running'
      instance.startPhase = undefined
      if (portableAuthRestored)
        instance.portableAuthRestored = true
      this.notifyInstancesChanged()

      this.startHeartbeat(instanceId)
      this.startTakeoverWatcher(instanceId)
      await this.sendHeartbeat(instanceId)

      coreChild({ phase: 'BrowserController', browserId, instanceId }).info(LOG_EVENTS.browserLaunchSuccess, 'browser started', { pid: instance.pid })
      return instance
    }
    catch (err) {
      const cancelled = err instanceof StartCancelledError
      instance.status = 'error'
      instance.error = err instanceof Error ? err.message : String(err)
      if (cancelled)
        log.info(LOG_EVENTS.browserStartCancelled, 'start cancelled by stop; rolled back')
      else
        log.error(LOG_EVENTS.browserLaunchFail, 'start failed', { err })

      // 回滚——停定时器、关已启动的浏览器（不上传）、释放锁
      managed.disposeLifecycleWatch?.()
      managed.disposeLifecycleWatch = undefined
      managed.syncAgent?.dispose()
      managed.syncAgent = null
      this.stopHeartbeat(instanceId)
      this.stopTakeoverWatcher(instanceId)
      if (managed.context) {
        await abandonBrowserSyncShutdown({
          api: this.api,
          browserId,
          instanceId,
          browserDir,
          browserPid: instance.pid,
          context: managed.context,
          timings: this.timings,
          lock: managed.lockKeeper,
        }).catch((closeErr) => {
          log.warn(LOG_EVENTS.browserAbandonFail, 'rollback close failed', { err: closeErr })
        })
        managed.context = null
      }
      if (managed.lockAcquired) {
        await managed.lockKeeper?.release().catch(() => {})
        managed.lockAcquired = false
      }
      managed.lockKeeper?.dispose()
      // 终态写回 D1：否则实例行会一直停留在 starting，列表行卡在「启动中」。
      await this.sendHeartbeat(instanceId).catch(() => {})
      // ADR-021：启动失败也要回收本地代理内核，避免孤儿进程
      await managed.proxyCore?.stop().catch(() => {})
      managed.proxyCore = undefined
      this.instances.delete(instanceId)
      this.notifyInstancesChanged()
      throw err
    }
    finally {
      settleStart()
    }
  }

  async launchBrowser(
    browserId: string,
    config?: BrowserLaunchConfig,
    options?: StartBrowserOptions,
  ): Promise<RunningInstance> {
    if (config)
      return this.start(browserId, config, options)

    assertSafeLocalId('browserId', browserId)
    // 配置解析失败即启动失败。不再退回「只有 UA / seed」或空配置——
    // 那等于丢掉代理、时区与 locale，以真实 IP 启动，而且正好发生在代理或网络不稳的时候
    const launchConfig = await resolveLaunchConfigFromApi({
      api: this.api,
      browserId,
    }).catch((err) => {
      coreChild({ phase: 'BrowserController', browserId }).error(
        'browser.launch.config_fail',
        'resolving launch config failed; aborting launch',
        { err },
      )
      // 服务端的明确答复（403 / 404 等）与会话过期保留原错误码
      if (err instanceof ApiHttpError || err instanceof SessionExpiredError)
        throw err
      throw new LaunchConfigError(err)
    })
    return this.start(browserId, launchConfig, options)
  }

  /**
   * 停止：
   * - 启动中 → 取消启动并等回滚完成（不上传：启动未完成的目录不是可上传状态）；
   * - 已在停止 / 同步 → 返回同一个进行中的 Promise（应用退出时 stopAll 因此会真正等上传结束）；
   *   但「跳过同步」请求不等进行中的上传（可能卡住），直接放弃该实例；
   * - 否则执行一次停止流程。
   */
  async stopInstance(instanceId: string, options?: StopInstanceOptions): Promise<void> {
    const managed = this.instances.get(instanceId)
    // 同一 Browser 排队中的 start / forceUpload 等一并作废
    if (managed)
      this.bumpCancelGeneration(managed.instance.browserId)
    return this.stopInstanceInternal(instanceId, options)
  }

  private async stopInstanceInternal(instanceId: string, options?: StopInstanceOptions): Promise<void> {
    const managed = this.instances.get(instanceId)
    if (!managed)
      return

    if (managed.instance.status === 'starting' && managed.startAbort) {
      coreChild({ phase: 'BrowserController', browserId: managed.instance.browserId, instanceId }).info(
        LOG_EVENTS.browserStopRequest,
        'stop requested during start; cancelling',
        { source: options?.source ?? 'unknown' },
      )
      managed.startAbort.abort()
      await managed.startSettled
      return
    }

    // 实例正在被放弃（用户已选「跳过同步」）——之后到达的 Stop 不论是否带 skipSync 都等同一次放弃，
    // 否则原 Stop 以 StopAbandonedError 结束、清掉 stopPromise 之后，退出应用 / 接管同意会重新跑完整上传
    if (managed.abandonPromise)
      return managed.abandonPromise

    if (managed.stopPromise) {
      // 进行中的是带上传的停止：放弃后其 catch / 收尾见 abandonRequested 直接返回
      if (options?.skipSync === true && !managed.abandonRequested) {
        await this.abandonInstance(instanceId, { ...options, skipSync: true })
        return
      }
      return managed.stopPromise
    }

    const run = this.stopInstanceOnce(instanceId, managed, options)
    managed.stopPromise = run
    try {
      await run
    }
    finally {
      if (managed.stopPromise === run)
        managed.stopPromise = undefined
    }
  }

  private async stopInstanceOnce(instanceId: string, managed: ManagedInstance, options?: StopInstanceOptions): Promise<void> {
    if (options?.skipSync === true || managed.userSkipUpload) {
      await this.abandonInstance(instanceId, { ...options, skipSync: true })
      return
    }
    // 丢锁不一定是被接管（休眠后过期、对方来过又走了）。先重新抢锁：
    // 抢不到（别人持有）才放弃上传；抢到就正常上传——期间若有人推送过，push 的 parent 校验会拒绝并进入冲突流程
    if (managed.instance.lockLost === true && !(await this.reacquireLostLock(instanceId, managed))) {
      await this.abandonInstance(instanceId, { ...options, skipSync: true })
      return
    }
    const { instance, context, syncAgent } = managed
    if (instance.status === 'stopped')
      return

    // 记录停止来源与到达时的状态，便于定位"启动期出现停止管线"。
    coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).info(
      LOG_EVENTS.browserStopRequest,
      'stop requested',
      {
        source: options?.source ?? 'unknown',
        instanceStatus: instance.status,
        contextAlive: context ? isContextOpen(context) : false,
        fromClose: Boolean(options?.fromBrowserClose),
        skipUpload: false,
      },
    )

    const isRetry = instance.status === 'error'

    managed.disposeLifecycleWatch?.()
    managed.disposeLifecycleWatch = undefined

    instance.status = 'stopping'
    instance.syncPhase = undefined
    instance.error = undefined
    instance.failedSyncPhase = undefined
    this.notifyInstancesChanged()
    this.stopHeartbeat(instanceId)
    this.stopTakeoverWatcher(instanceId)

    const reportProgress = (phase: SyncPhase) => {
      // 已被放弃的实例：后台仍在收尾的上传不再改写它的状态
      if (managed.abandonRequested)
        return
      instance.syncPhase = phase
      if (phase !== 'done')
        instance.status = 'syncing'
      this.notifyInstancesChanged()
    }

    // 实例被放弃（另一个 Stop 请求改选跳过同步）时 abort
    const stopAbort = new AbortController()
    managed.stopAbort = stopAbort
    const abandoned = new Promise<never>((_resolve, reject) => {
      stopAbort.signal.addEventListener('abort', () => reject(stopAbort.signal.reason), { once: true })
    })
    abandoned.catch(() => {})

    let lock = managed.lockKeeper
    try {
      instance.status = 'syncing'
      this.notifyInstancesChanged()

      // 停心跳不停续期——上传期间继续续期，上传结束后由 keeper 释放。
      // 重试（上次失败时锁已释放）需要重新 acquire，否则服务端会以 lock_not_held 拒绝写入。
      if (!lock?.isHeld) {
        lock = this.createLockKeeper(instance.browserId, instanceId, () => this.markLockLost(managed), managed.browserDir)
        await lock.acquire()
        managed.lockKeeper = lock
      }

      // 上传的中止信号 = 丢锁 或 实例被放弃；两者都保证之后不会 push
      const keeper = lock
      const uploadAbort = new AbortController()
      forwardAbort(keeper.signal, uploadAbort)
      forwardAbort(stopAbort.signal, uploadAbort)
      const heldLock = { signal: uploadAbort.signal, release: () => keeper.release() }

      const shutdown = syncAgent && !isRetry
        ? syncAgent.stop({
            fromBrowserClose: options?.fromBrowserClose,
            onProgress: reportProgress,
            onFullBackupPrompt: this.deps.onFullBackupPrompt,
            lock: heldLock,
          })
        : runBrowserSyncShutdown({
            api: this.api,
            browserId: instance.browserId,
            instanceId,
            browserDir: managed.browserDir,
            browserPid: instance.pid,
            context,
            fromBrowserClose: options?.fromBrowserClose,
            onProgress: reportProgress,
            onFullBackupPrompt: this.deps.onFullBackupPrompt,
            timings: this.timings,
            lock: heldLock,
          })
      // 被放弃后，卡住的那个写请求可能在放弃流程释放锁之后才到达服务端，
      // 并被隐式重新授锁；等它结束后补一次释放，不留无人续期的锁
      void shutdown.then(() => {}, () => {}).then(async () => {
        if (managed.abandonRequested)
          await this.api.releaseLock({ browserId: instance.browserId, instanceId }).catch(() => {})
      })
      // 被放弃时不等卡住的请求返回：它在后台自行结束（下一个检查点中止，不 push）
      await Promise.race([shutdown, abandoned])
      managed.lockAcquired = false
    }
    catch (rawErr) {
      // 这次 Stop 原本在等上传；实例已被放弃、数据没有同步，不能当作成功返回
      if (managed.abandonRequested)
        throw new StopAbandonedError(instance.browserId)
      if (!this.instances.has(instanceId))
        return

      // 上传期间锁被接管——已中止且未 push；标记 lockLost，下次 Stop 先尝试重新抢锁
      // lock_not_held：写入被服务端拒绝（别人已持锁），比续期更早发现的同一件事
      // lock_revoked：管理员已吊销本实例；标记丢锁后，下次 Stop 的重新抢锁同样会被拒，直接不上传关闭
      let err = rawErr
      const writeRejected = rawErr instanceof ApiHttpError
        && (rawErr.code === 'lock_not_held' || rawErr.code === 'lock_revoked')
      if (rawErr instanceof SyncLockLostError || lock?.lost || writeRejected) {
        this.markLockLost(managed)
        err = rawErr instanceof SyncLockLostError ? rawErr : new SyncLockLostError(instance.browserId)
      }

      const message = err instanceof Error ? err.message : String(err)
      coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).error(LOG_EVENTS.browserStopFail, 'stop failed', { err })
      const failedPhase = instance.syncPhase
      instance.status = 'error'
      instance.error = message
      instance.failedSyncPhase = failedPhase
      instance.syncPhase = undefined
      this.notifyInstancesChanged()
      reportSyncFailure(this.api, {
        browserId: instance.browserId,
        instanceId,
        phase: failedPhase,
        message,
      })

      // 上传撞 head 时补本地冲突详情，交给 renderer 三选
      if (err instanceof ApiHttpError && err.code === 'sync_conflict') {
        const head = await this.api.getSyncHead(instance.browserId).catch(() => null)
        const info = await detectSyncConflict(managed.browserDir, head, instance.browserId).catch(() => null)
        if (info)
          throw new SyncConflictError(info)
      }
      throw err
    }
    finally {
      if (managed.stopAbort === stopAbort)
        managed.stopAbort = undefined
    }

    if (managed.abandonRequested || !this.instances.has(instanceId))
      return

    instance.status = 'stopped'
    instance.syncPhase = undefined
    // 服务端实例行必须及时变成 stopped，否则紧随其后的 clone/snapshot 会被误判为运行中
    await this.reportStoppedHeartbeat(instance)
    // ADR-021：同步落盘完成后再回收代理内核，避免上传卡住时提前断网
    await managed.proxyCore?.stop().catch(() => {})
    managed.proxyCore = undefined
    this.instances.delete(instanceId)
    this.notifyInstancesChanged()
    coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).info(LOG_EVENTS.browserStopSuccess, 'instance stopped')
  }

  /**
   * 丢锁后的 Stop 先重新抢锁。成功 → 清除 lockLost，交给正常上传流程；
   * 失败（别人持有 / 网络）→ false，调用方放弃上传。
   */
  private async reacquireLostLock(instanceId: string, managed: ManagedInstance): Promise<boolean> {
    const { instance } = managed
    const keeper = this.createLockKeeper(instance.browserId, instanceId, () => this.markLockLost(managed), managed.browserDir)
    try {
      await keeper.acquire()
    }
    catch (err) {
      coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).warn(
        LOG_EVENTS.browserLockLost,
        'lock is still unavailable at stop; closing without upload',
        { err },
      )
      return false
    }
    managed.lockKeeper?.dispose()
    managed.lockKeeper = keeper
    managed.lockAcquired = true
    instance.lockLost = undefined
    instance.skipUploadOnStop = managed.userSkipUpload || undefined
    this.notifyInstancesChanged()
    return true
  }

  /** 停止后上报一次 stopped 心跳（不续期锁）。 */
  private async reportStoppedHeartbeat(instance: RunningInstance): Promise<void> {
    try {
      await this.api.heartbeat({
        instanceId: instance.instanceId,
        browserId: instance.browserId,
        machineId: this.deps.getMachineId(),
        platform: this.deps.getPlatform(),
        status: 'stopped',
        pid: null,
      })
    }
    catch {
      // 尽力而为：服务端 stale 判定会兜底
    }
  }

  private abandonInstance(instanceId: string, options?: StopInstanceOptions): Promise<void> {
    const managed = this.instances.get(instanceId)
    if (!managed)
      return Promise.resolve()
    // 放弃流程只跑一次，并登记为进行中的 Promise
    managed.abandonPromise ??= this.abandonInstanceOnce(instanceId, managed, options)
    return managed.abandonPromise
  }

  private async abandonInstanceOnce(instanceId: string, managed: ManagedInstance, options?: StopInstanceOptions): Promise<void> {
    managed.abandonRequested = true
    const { instance, context } = managed
    // 进行中的上传立即作废——只释放锁不够，在途上传的下一次写入会被服务端隐式重新授锁
    managed.stopAbort?.abort(new StopAbandonedError(instance.browserId))

    managed.disposeLifecycleWatch?.()
    managed.disposeLifecycleWatch = undefined
    managed.syncAgent?.dispose()
    managed.syncAgent = null
    this.stopHeartbeat(instanceId)
    this.stopTakeoverWatcher(instanceId)

    instance.status = 'stopping'
    instance.syncPhase = undefined
    instance.error = undefined
    instance.failedSyncPhase = undefined
    this.notifyInstancesChanged()

    const reportProgress = (phase: SyncPhase) => {
      instance.syncPhase = phase
      if (phase !== 'done')
        instance.status = 'syncing'
      this.notifyInstancesChanged()
    }

    try {
      await abandonBrowserSyncShutdown({
        api: this.api,
        browserId: instance.browserId,
        instanceId,
        browserDir: managed.browserDir,
        browserPid: instance.pid,
        context,
        fromBrowserClose: options?.fromBrowserClose,
        onProgress: reportProgress,
        timings: this.timings,
        lock: managed.lockKeeper,
      })
    }
    catch (err) {
      coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).warn(LOG_EVENTS.browserAbandonFail, 'abandon sync failed', { err })
    }
    finally {
      managed.lockKeeper?.dispose()
      managed.lockAcquired = false
      instance.status = 'stopped'
      await this.reportStoppedHeartbeat(instance)
      await managed.proxyCore?.stop().catch(() => {})
      managed.proxyCore = undefined
      if (this.instances.has(instanceId)) {
        this.instances.delete(instanceId)
        this.notifyInstancesChanged()
      }
      coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).info(LOG_EVENTS.browserAbandoned, 'abandoned sync instance')
    }
  }

  async restart(browserId: string, config?: BrowserLaunchConfig): Promise<RunningInstance> {
    const running = [...this.instances.values()].filter(
      m => m.instance.browserId === browserId && m.instance.status === 'running',
    )
    for (const m of running)
      await this.stopInstance(m.instance.instanceId, { source: 'restart' })

    if (config)
      return this.start(browserId, config)

    return this.launchBrowser(browserId)
  }

  getRunningInstances(): RunningInstance[] {
    return [...this.instances.values()]
      .map(m => ({ ...m.instance }))
      .filter(i => i.status !== 'stopped')
  }

  /**
   * 进行期间拒绝新的排队操作，已排队的在出队时被拒；
   * 停完实例后等队列排空再返回——返回之后不会再有本次调用之前排队的操作拉起浏览器。
   * 应用退出之后的新请求由 deps.isShuttingDown 拦截；登出场景返回后恢复正常。
   */
  async stopAllInstances(options?: StopAllInstancesOptions): Promise<void> {
    this.shutdownDepth++
    try {
      // 等待超时的实例不再被删除，跳过它继续处理其他实例，由调用方决定后续
      const timedOut = new Set<string>()
      while (true) {
        await this.stopActiveInstances(options, timedOut)
        // 正在执行的那个操作可能刚越过检查点并登记了实例：等它结束后再扫一遍
        const pending = [...this.browserQueues.values()]
        if (pending.length === 0)
          break
        await Promise.all(pending)
      }
    }
    finally {
      this.shutdownDepth--
    }
    coreChild({ phase: 'BrowserController' }).info(LOG_EVENTS.browserShutdownAllStopped, 'all instances stopped and synced')
  }

  private async stopActiveInstances(options: StopAllInstancesOptions | undefined, timedOut: Set<string>): Promise<void> {
    let step = 0
    while (true) {
      const active = this.getRunningInstances().filter(i => !timedOut.has(i.instanceId))
      if (active.length === 0)
        break

      step++
      const next = active[0]!
      coreChild({ phase: 'BrowserController', browserId: next.browserId, instanceId: next.instanceId }).info(
        LOG_EVENTS.browserShutdownStep,
        'shutdown step',
        { step, remaining: active.length },
      )
      try {
        await this.stopInstance(next.instanceId, { skipSync: options?.skipSync, source: 'shutdown' })
      }
      catch (err) {
        if (options?.skipSync)
          throw err
        coreChild({ phase: 'BrowserController', browserId: next.browserId, instanceId: next.instanceId }).warn(
          'browser.shutdown.stop_fail',
          'stop failed; retrying without sync',
          { err },
        )
        await this.stopInstance(next.instanceId, { skipSync: true, source: 'shutdown-retry' })
      }
      try {
        await this.waitUntilInstanceRemoved(next.instanceId)
      }
      catch (err) {
        timedOut.add(next.instanceId)
        coreChild({ phase: 'BrowserController', browserId: next.browserId, instanceId: next.instanceId }).error(
          LOG_EVENTS.browserShutdownTimeout,
          'instance did not stop in time; leaving it to the caller',
          { err },
        )
      }
    }
  }

  /** 超时只报错，不再删实例（删了会让仍在进行的上传 / 进程脱离管理）。 */
  private async waitUntilInstanceRemoved(instanceId: string, timeoutMs = 180_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.instances.has(instanceId)) {
      const status = this.instances.get(instanceId)?.instance.status
      // 停止失败后实例停在 error，等它被移除没有意义
      if (status === 'error')
        throw new Error(`Instance ${instanceId} stopped with an error`)
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for instance ${instanceId} to stop`)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  private startHeartbeat(instanceId: string): void {
    this.stopHeartbeat(instanceId)
    const timer = setInterval(() => {
      void this.sendHeartbeat(instanceId)
    }, this.timings.heartbeatIntervalMs)
    this.heartbeatTimers.set(instanceId, timer)
  }

  private stopHeartbeat(instanceId: string): void {
    const timer = this.heartbeatTimers.get(instanceId)
    if (timer) {
      clearInterval(timer)
      this.heartbeatTimers.delete(instanceId)
    }
  }

  private async sendHeartbeat(instanceId: string): Promise<void> {
    const managed = this.instances.get(instanceId)
    if (!managed)
      return

    const { instance } = managed
    try {
      await this.api.heartbeat({
        instanceId,
        browserId: instance.browserId,
        machineId: this.deps.getMachineId(),
        platform: this.deps.getPlatform(),
        status: instance.status,
        pid: instance.pid,
      })
    }
    catch (err) {
      coreChild({ phase: 'BrowserController', browserId: instance.browserId, instanceId }).error(LOG_EVENTS.browserHeartbeatFail, 'heartbeat failed', { err })
    }

    // 锁续期由 SyncLockKeeper 负责（生命周期独立于心跳，Stop 上传期间也续期）；
    // 心跳只上报实例状态。
  }

  // ===== 接管握手=====

  private stopTakeoverWatcher(instanceId: string): void {
    const timer = this.takeoverTimers.get(instanceId)
    if (timer) {
      clearInterval(timer)
      this.takeoverTimers.delete(instanceId)
    }
  }

  /** 锁持有者周期轮询发给自己的接管请求；发现即回调 onTakeoverIncoming */
  private startTakeoverWatcher(instanceId: string): void {
    this.stopTakeoverWatcher(instanceId)
    const timer = setInterval(() => {
      void this.pollTakeoverIncoming(instanceId)
    }, this.timings.takeoverPollIntervalMs)
    this.takeoverTimers.set(instanceId, timer)
  }

  private async pollTakeoverIncoming(instanceId: string): Promise<void> {
    const managed = this.instances.get(instanceId)
    if (!managed || managed.instance.status !== 'running')
      return
    try {
      const { request } = await this.api.getPendingTakeoverForHolder(
        managed.instance.browserId,
        instanceId,
      )
      // 同一请求只回调一次：10s 轮询不应重复弹窗/系统通知
      if (request && !managed.seenTakeoverIds.has(request.id)) {
        managed.seenTakeoverIds.add(request.id)
        this.deps.onTakeoverIncoming?.({ instanceId, request })
      }
    }
    catch {
      // 轮询失败静默（下个周期重试）
    }
  }

  /** B 端：强制接管（A 端 stale 或 Admin）；成功后锁由服务端释放 */
  async forceTakeover(browserId: string, requestId: string): Promise<import('@mb-browser/shared').TakeoverRequest> {
    const { request } = await this.api.forceTakeover(browserId, requestId, {
      byInstanceId: this.deps.getMachineId(),
    })
    return request
  }

  /** B 端：请求另一端让出 Browser（fromInstance 用 machineId 标识请求方设备） */
  async requestTakeover(browserId: string): Promise<import('@mb-browser/shared').TakeoverRequest> {
    const { request } = await this.api.createTakeover({
      browserId,
      fromInstanceId: this.deps.getMachineId(),
    })
    return request
  }

  /** B 端：轮询自己发起的接管请求的最新状态（含 holderStale，决定能否强制接管） */
  async getLatestTakeover(browserId: string): Promise<import('@mb-browser/shared').TakeoverLatestResult> {
    return this.api.getLatestTakeoverForRequester(
      browserId,
      this.deps.getMachineId(),
    )
  }

  /** A 端：决定接管请求；approve 时本端优雅关闭并上传（语义与手关一致），锁随之释放 */
  async decideTakeover(
    instanceId: string,
    requestId: string,
    decision: 'approved' | 'declined',
  ): Promise<void> {
    const managed = this.instances.get(instanceId)
    if (!managed)
      throw new Error('Instance is not running')
    await this.api.decideTakeover(managed.instance.browserId, requestId, {
      decision,
      byInstanceId: instanceId,
    })
    managed.seenTakeoverIds.delete(requestId)
    if (decision === 'approved') {
      // decision 已生效；stop 失败时实例保留 error 态，B 端会继续重试到超时。
      // 上抛让 A 端 UI 明确提示「已同意但关闭失败」，而不是静默。
      await this.stopInstance(instanceId, { source: 'takeover' })
    }
  }

  /**
   * 冲突三选：
   * - cloud：丢弃本地增量并拉取云端（pull 内会 prune 多余文件）
   * - local：force full 覆盖云端
   * - fork：克隆为新 Browser 并保留本地数据
   */
  async resolveSyncConflict(
    browserId: string,
    choice: 'cloud' | 'local' | 'fork',
    options?: { forkName?: string },
  ): Promise<Browser | null> {
    // 与同一 Browser 的 start / forceUpload 串行
    return this.exclusive(browserId, () => this.resolveSyncConflictUnlocked(browserId, choice, options))
  }

  private async resolveSyncConflictUnlocked(
    browserId: string,
    choice: 'cloud' | 'local' | 'fork',
    options?: { forkName?: string },
  ): Promise<Browser | null> {
    // 先清掉该 Browser 的失败/残留实例（不上传、释放锁）
    for (const [id, managed] of [...this.instances.entries()]) {
      if (managed.instance.browserId !== browserId)
        continue
      if (managed.instance.status === 'error' || managed.instance.status === 'stopped')
        await this.abandonInstance(id).catch(() => {})
    }

    if (choice === 'local') {
      await this.forceUploadUnlocked(browserId)
      return null
    }

    if (choice === 'fork')
      return this.forkLocalUnlocked(browserId, { name: options?.forkName })

    // 保留云端：忽略本地 baseline 强制 full，并清掉本地增量。
    // 拉取成功后才替换影子；失败时原影子与目录不动（不再先删影子）
    await this.pullWithTempLock(browserId)
    return null
  }

  /** 以副本启动的底座：clone → 复制本地数据 → force full 到新 Browser。 */
  async forkLocalBrowser(sourceBrowserId: string, input?: { name?: string }): Promise<Browser> {
    return this.exclusive(sourceBrowserId, () => this.forkLocalUnlocked(sourceBrowserId, input))
  }

  private async forkLocalUnlocked(sourceBrowserId: string, input?: { name?: string }): Promise<Browser> {
    const busy = [...this.instances.values()].find((m) => {
      if (m.instance.browserId !== sourceBrowserId)
        return false
      const s = m.instance.status
      return s === 'starting' || s === 'running' || s === 'stopping' || s === 'syncing'
    })
    if (busy)
      throw new Error('Browser is running. Stop it before fork.')

    const browser = await this.api.cloneUserBrowser(sourceBrowserId, {
      name: input?.name,
      // 分叉默认轮换指纹，避免同 seed 双活
      rotateFingerprintSeed: true,
    })

    const sourceDir = this.browserDir(sourceBrowserId)
    const targetDir = this.browserDir(browser.id)
    // 本机没有可用的源数据（从未打开过，或上次拉取中断留下半应用目录）→ 纯云端克隆：
    // 保留服务端克隆出来的 head，之后正常 start 会拉取它。绝不把空目录强制推成新 Browser 的 head
    if (!(await this.hasUploadableLocalData(sourceDir)) || await readPullPending(sourceDir))
      return browser

    await cp(sourceDir, targetDir, { recursive: true, force: true })
    await rm(join(targetDir, LOCAL_SYNC_STATE_FILENAME), { force: true })
    // 把本地当前状态推成新 Browser 的 head（新 Browser 的 bundle 来自 clone，需覆盖）
    await this.forceUploadBrowser(browser.id)
    return browser
  }

  /** 用临时实例锁执行一次 pull（冲突处置「保留云端」）。 */
  private async pullWithTempLock(browserId: string): Promise<void> {
    const instanceId = randomUUID()
    // 「保留云端」拉取全程续期
    const keeper = this.createLockKeeper(browserId, instanceId)
    await keeper.acquire()
    try {
      await pullBrowserSync({
        api: this.api,
        browserId,
        browserDir: this.browserDir(browserId),
        instanceId,
        discardLocalBaseline: true,
      })
      keeper.throwIfLost()
    }
    finally {
      await keeper.release()
    }
  }
}
