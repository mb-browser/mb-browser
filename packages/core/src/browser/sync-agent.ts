import type { BrowserContext } from 'playwright-core'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { coreChild } from '../diagnostics/logger.js'
import { isContextOpen, waitForContextClosed } from './browser-context-utils.js'
import { executeUploadWithPolicy } from '../sync/version-sync.js'
import {
  isBrowserProcessRunning,
  terminateBrowserProcess,
  waitForProcessExit,
  waitForBrowserDirProcessExit,
} from './process-exit.js'
import {
  captureSessionDiskFingerprint,
  describeSessionDiskState,
  hasSavedSessionData,
  promoteLatestSessionFiles,
  waitForSessionFlushOrProcessExit,
} from './browser-restore.js'
import { markChromiumExitNormal } from './session-boot.js'
import type { SyncProgressCallback } from './sync-progress.js'

import { createSyncClient } from '../sync/client.js'
import { savePendingStorageState } from '../sync/pending-storage-state.js'
import {
  resolveBrowserTimings,
  type BrowserTimings,
} from './timings.js'

export interface SyncAgentStopOptions {
  /** 用户已关闭 CloakBrowser 窗口；context 正在关闭。 */
  fromBrowserClose?: boolean
  onProgress?: SyncProgressCallback
  onFullBackupPrompt?: (reason: string) => Promise<'full' | 'delta'>
  /** 持锁续期器；上传期间继续续期，结束后由它释放锁。 */
  lock?: HeldSyncLock
}

/** shutdown 期间使用的锁句柄（SyncLockKeeper 的最小接口）。 */
export interface HeldSyncLock {
  signal: AbortSignal
  release: () => Promise<void>
}

export interface SyncAgentHandle {
  stop: (options?: SyncAgentStopOptions) => Promise<void>
  /** 仅停止周期上传，不关浏览器、不上传。 */
  dispose: () => void
  /** 锁丢失时关闭周期上传，避免无锁状态下覆盖云端 storageState。 */
  setPeriodicUploadEnabled: (enabled: boolean) => void
}

export interface StartSyncAgentOptions {
  /** 默认 true；false 时不周期上传 storage state（本会话 skipUploadOnStop）。 */
  enablePeriodicUpload?: boolean
  /** 测试注入的短 timings；生产省略。 */
  timings?: Partial<BrowserTimings>
}

export interface BrowserSyncShutdownOptions {
  api: ApiClient
  browserId: string
  instanceId: string
  browserDir: string
  browserPid: number | null
  context?: BrowserContext | null
  fromBrowserClose?: boolean
  onProgress?: SyncProgressCallback
  onFullBackupPrompt?: (reason: string) => Promise<'full' | 'delta'>
  /** 关窗后 context 已关：用周期抓取的缓存补传 storageState。 */
  cachedStorageState?: unknown | null
  timings?: Partial<BrowserTimings>
  /** 有则上传期间由它续期、结束后由它释放；无则直接调 releaseLock（旧路径）。 */
  lock?: HeldSyncLock
}

async function releaseShutdownLock(options: Pick<BrowserSyncShutdownOptions, 'api' | 'browserId' | 'instanceId' | 'lock'>): Promise<void> {
  if (options.lock) {
    await options.lock.release()
    return
  }
  await options.api.releaseLock({ browserId: options.browserId, instanceId: options.instanceId })
}

async function exportAndUploadStorageState(
  sync: ReturnType<typeof createSyncClient>,
  browserId: string,
  context: BrowserContext,
  /** Stop 时只采集不上传，由随后的版本上传随版本暂存。 */
  deferUpload = false,
): Promise<unknown | null> {
  if (!isContextOpen(context))
    return null
  try {
    const state = await context.storageState()
    if (deferUpload)
      return state
    await sync.uploadStorageState(browserId, state)
    coreChild({ phase: 'SyncAgent', browserId }).info(LOG_EVENTS.syncStorageUploadSuccess, 'uploaded storage state')
    return state
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('has been closed') || message.includes('Target page'))
      return null
    coreChild({ phase: 'SyncAgent', browserId }).error(LOG_EVENTS.syncStorageUploadFail, 'storage state upload failed', { err })
    return null
  }
}

async function uploadCachedStorageState(
  sync: ReturnType<typeof createSyncClient>,
  browserId: string,
  cachedStorageState: unknown | null | undefined,
): Promise<void> {
  if (cachedStorageState == null)
    return
  try {
    await sync.uploadStorageState(browserId, cachedStorageState)
    coreChild({ phase: 'SyncAgent', browserId }).info(LOG_EVENTS.syncStorageUploadSuccess, 'uploaded cached storage state', { cached: true })
  }
  catch (err) {
    coreChild({ phase: 'SyncAgent', browserId }).error(LOG_EVENTS.syncStorageUploadFail, 'cached storage state upload failed', { err, cached: true })
  }
}

async function tearDownBrowserProcess(options: {
  api: ApiClient
  browserId: string
  instanceId: string
  browserDir: string
  browserPid: number | null
  context?: BrowserContext | null
  fromBrowserClose?: boolean
  onProgress?: SyncProgressCallback
  uploadStorageStateBeforeClose?: boolean
  /** 为 true 时不直接上传 storage-state，改为返回给调用方随版本暂存。 */
  deferStorageStateUpload?: boolean
  cachedStorageState?: unknown | null
  timings?: Partial<BrowserTimings>
}): Promise<unknown | null> {
  const {
    api,
    browserId,
    instanceId,
    browserDir,
    browserPid,
    context = null,
    fromBrowserClose = false,
    onProgress,
    uploadStorageStateBeforeClose = true,
    deferStorageStateUpload = false,
    cachedStorageState = null,
  } = options
  let capturedStorageState: unknown | null = null
  const timings = resolveBrowserTimings(options.timings)
  const log = coreChild({ phase: 'SessionFlush', browserId, instanceId })
  const browserAlreadyClosed = fromBrowserClose === true
  const sync = createSyncClient({ api, instanceId })

  if (!browserAlreadyClosed && context) {
    onProgress?.('closing_browser')
    if (isContextOpen(context)) {
      if (uploadStorageStateBeforeClose) {
        capturedStorageState = await exportAndUploadStorageState(sync, browserId, context, deferStorageStateUpload)
        // 采集失败（窗口正在关）时退回周期缓存
        if (deferStorageStateUpload && capturedStorageState == null)
          capturedStorageState = cachedStorageState
      }
    }
    const sessionBaseline = await captureSessionDiskFingerprint(browserDir)
    if (isContextOpen(context))
      await context.close().catch(() => {})
    await waitForContextClosed(context, timings.contextCloseWaitMs)
    if (await promoteLatestSessionFiles(browserDir))
      log.info(LOG_EVENTS.syncSessionSnapshot, 'snapshotted session after close', { path: 'stop' })

    onProgress?.('saving_session')
    const flushStartedAt = Date.now()
    let flush = await waitForSessionFlushOrProcessExit(browserDir, {
      baseline: sessionBaseline,
      maxWaitMs: timings.windowCloseFlushMaxMs,
      pollMs: timings.windowCloseFlushPollMs,
      requireTabsChange: true,
    })
    // 首次超时可能只是 Chromium 写得慢：再给一段宽限，避免过早 terminate 丢 Session。
    if (flush === 'timeout' && await isBrowserProcessRunning(browserDir)) {
      const state = await describeSessionDiskState(browserDir)
      log.warn(LOG_EVENTS.syncSessionFlushFail, 'session flush timeout; extended wait', {
        state,
      })
      flush = await waitForSessionFlushOrProcessExit(browserDir, {
        baseline: sessionBaseline,
        maxWaitMs: timings.windowCloseFlushExtendedMs,
        pollMs: timings.windowCloseFlushPollMs,
      requireTabsChange: true,
      })
    }
    log.info(LOG_EVENTS.syncSessionSnapshot, 'session flush finished', {
      flush,
      elapsedMs: Date.now() - flushStartedAt,
      path: 'stop',
    })
    if (flush === 'timeout') {
      const state = await describeSessionDiskState(browserDir)
      log.warn(LOG_EVENTS.syncSessionFlushFail, 'session flush final timeout', { state })
    }

    onProgress?.('waiting_process')
    if (flush === 'process-exited') {
      // 进程已不存在
    }
    else if (await isBrowserProcessRunning(browserDir)) {
      await waitForProcessExit(browserPid, timings.stopProcessWaitMs)
    }
  }
  else if (browserAlreadyClosed && context) {
    // 关窗后无法再 storageState()：尽量把周期缓存补传到 R2（跨 OS 登录依赖）
    if (uploadStorageStateBeforeClose) {
      if (deferStorageStateUpload)
        capturedStorageState = cachedStorageState
      else
        await uploadCachedStorageState(sync, browserId, cachedStorageState)
    }

    // macOS：关窗后进程常仍在 Dock；固定 sleep 不够稳。
    // 1B：进程已退出则不杀；1C：Session 指纹相对关窗前 baseline 有变化则尽快结束等待。
    // 超时仍 terminate，避免用户点 Dock reopen 空窗覆盖会话。
    onProgress?.('saving_session')
    if (await promoteLatestSessionFiles(browserDir))
      log.info(LOG_EVENTS.syncSessionSnapshot, 'snapshotted session on window close', { path: 'window-close' })
    const sessionBaseline = await captureSessionDiskFingerprint(browserDir)
    await waitForContextClosed(context, Math.min(2_000, timings.contextCloseWaitMs))
    const flushStartedAt = Date.now()
    let flush = await waitForSessionFlushOrProcessExit(browserDir, {
      baseline: sessionBaseline,
      maxWaitMs: timings.windowCloseFlushMaxMs,
      pollMs: timings.windowCloseFlushPollMs,
      requireTabsChange: true,
    })
    if (flush === 'timeout' && await isBrowserProcessRunning(browserDir)) {
      const state = await describeSessionDiskState(browserDir)
      log.warn(LOG_EVENTS.syncSessionFlushFail, 'session flush timeout; extended wait', {
        state,
      })
      flush = await waitForSessionFlushOrProcessExit(browserDir, {
        baseline: sessionBaseline,
        maxWaitMs: timings.windowCloseFlushExtendedMs,
        pollMs: timings.windowCloseFlushPollMs,
      requireTabsChange: true,
      })
    }
    const stillRunning = await isBrowserProcessRunning(browserDir)
    const willTerminate = flush !== 'process-exited' && stillRunning
    log.info(LOG_EVENTS.syncSessionSnapshot, 'session flush finished', {
      flush,
      elapsedMs: Date.now() - flushStartedAt,
      willTerminate,
      path: 'window-close',
    })
    if (flush === 'timeout') {
      const state = await describeSessionDiskState(browserDir)
      log.warn(LOG_EVENTS.syncSessionFlushFail, 'session flush final timeout', { state })
    }
    if (willTerminate) {
      onProgress?.('waiting_process')
      await terminateBrowserProcess(browserDir, browserPid, {
        gracefulMs: timings.windowCloseTerminateGracefulMs,
      })
      if (await promoteLatestSessionFiles(browserDir))
        log.info(LOG_EVENTS.syncSessionSnapshot, 'promoted latest session after terminate', { path: 'terminate' })
    }
  }
  else {
    onProgress?.('waiting_process')
    await waitForBrowserDirProcessExit(browserDir, timings.stopProcessWaitMs)
  }

  if (await isBrowserProcessRunning(browserDir)) {
    log.info(LOG_EVENTS.syncSessionSnapshot, 'chromium still running; terminating', { path: 'force-terminate' })
    onProgress?.('waiting_process')
    await terminateBrowserProcess(browserDir, browserPid, { gracefulMs: timings.terminateGracefulMs })
    if (await promoteLatestSessionFiles(browserDir))
      log.info(LOG_EVENTS.syncSessionSnapshot, 'promoted latest session after force terminate', { path: 'force-terminate' })
  }

  await markChromiumExitNormal(browserDir)
  await new Promise(resolve => setTimeout(resolve, timings.postExitDelayMs))
  return capturedStorageState
}

/** 供 SyncAgent 与错误重试共用的 Stop + 同步管道。 */
export async function runBrowserSyncShutdown(options: BrowserSyncShutdownOptions): Promise<void> {
  const {
    api,
    browserId,
    instanceId,
    browserDir,
    browserPid,
    context = null,
    fromBrowserClose = false,
    onProgress,
    onFullBackupPrompt,
    cachedStorageState = null,
    timings,
    lock,
  } = options

  const log = coreChild({ phase: 'SyncAgent', browserId, instanceId })
  // storage-state 只采集，随下面的版本上传暂存；push 成功后服务端才提升为正式对象
  const storageState = await tearDownBrowserProcess({
    api,
    browserId,
    instanceId,
    browserDir,
    browserPid,
    context,
    fromBrowserClose,
    onProgress,
    cachedStorageState,
    deferStorageStateUpload: true,
    timings,
  })

  // 先落盘再上传。push 失败后强制上传 / 「保留本机」/ 重试仍能带上这次会话的 storage-state
  if (storageState != null) {
    await savePendingStorageState(browserDir, storageState).catch((err) => {
      log.warn(LOG_EVENTS.syncStorageUploadFail, 'could not persist pending storage state', { err })
    })
  }

  if (!(await hasSavedSessionData(browserDir))) {
    log.warn('sync.session.missing', 'no session files; next Start may open a blank page')
  }

  // 上传失败也必须释放锁，否则后续接管/强制上传会持续撞 409。
  // 本地上传失败的数据仍留在磁盘，可由「强制上传」重试。
  try {
    await executeUploadWithPolicy({
      api,
      browserId,
      instanceId,
      browserDir,
      onProgress,
      onFullBackupPrompt,
      signal: lock?.signal,
      // 这次没采集到（窗口已关且无缓存）时不传，让上传读取上一次 Stop 留下的那份
      storageState: storageState ?? undefined,
    })
  }
  finally {
    onProgress?.('releasing_lock')
    try {
      await releaseShutdownLock(options)
    }
    catch (err) {
      log.warn(LOG_EVENTS.syncReleaseLockFail, 'release lock failed', { err })
    }
  }

  onProgress?.('done')
  log.info(LOG_EVENTS.syncBrowserClosedSynced, 'browser closed and synced')
}

/** 关闭 Browser 并释放锁，不上传会话数据到云端。 */
export async function abandonBrowserSyncShutdown(
  options: Omit<BrowserSyncShutdownOptions, 'onFullBackupPrompt'>,
): Promise<void> {
  const {
    api,
    browserId,
    instanceId,
    browserDir,
    browserPid,
    context = null,
    fromBrowserClose = false,
    onProgress,
    timings,
  } = options

  const log = coreChild({ phase: 'SyncAgent', browserId, instanceId })
  await tearDownBrowserProcess({
    api,
    browserId,
    instanceId,
    browserDir,
    browserPid,
    context,
    fromBrowserClose,
    onProgress,
    uploadStorageStateBeforeClose: false,
    timings,
  })

  onProgress?.('releasing_lock')
  await releaseShutdownLock(options).catch((err) => {
    log.warn(LOG_EVENTS.syncReleaseLockFail, 'release lock failed', { err })
  })

  onProgress?.('done')
  log.warn(LOG_EVENTS.syncBrowserClosedUnsynced, 'browser closed without cloud sync')
}

export async function startSyncAgent(
  api: ApiClient,
  browserId: string,
  instanceId: string,
  context: BrowserContext,
  browserDir: string,
  browserPid: number | null = null,
  options?: StartSyncAgentOptions,
): Promise<SyncAgentHandle> {
  const sync = createSyncClient({ api, instanceId })
  const timings = resolveBrowserTimings(options?.timings)
  let interval: ReturnType<typeof setInterval> | null = null
  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  /** 进行中的 stop；重复调用返回同一个 Promise，而不是立即 resolve。 */
  let stopping: Promise<void> | null = null
  let lastStorageState: unknown | null = null
  let periodicEnabled = options?.enablePeriodicUpload !== false

  const clearPeriodic = () => {
    if (interval) {
      clearInterval(interval)
      interval = null
    }
    if (initialTimer) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
  }

  const capture = async () => {
    if (stopped)
      return
    const state = await exportAndUploadStorageState(sync, browserId, context)
    if (state != null)
      lastStorageState = state
  }

  const startPeriodic = () => {
    if (!periodicEnabled || stopped)
      return
    clearPeriodic()
    initialTimer = setTimeout(() => {
      void capture()
    }, timings.storageSyncInitialDelayMs)
    interval = setInterval(() => {
      void capture()
    }, timings.storageSyncIntervalMs)
  }

  startPeriodic()

  return {
    dispose() {
      clearPeriodic()
    },
    setPeriodicUploadEnabled(enabled: boolean) {
      periodicEnabled = enabled
      if (enabled)
        startPeriodic()
      else
        clearPeriodic()
    },
    stop(options?: SyncAgentStopOptions) {
      if (stopping)
        return stopping
      stopped = true
      clearPeriodic()

      stopping = runBrowserSyncShutdown({
        api,
        browserId,
        instanceId,
        browserDir,
        browserPid,
        context,
        fromBrowserClose: options?.fromBrowserClose,
        onProgress: options?.onProgress,
        onFullBackupPrompt: options?.onFullBackupPrompt,
        cachedStorageState: lastStorageState,
        timings,
        lock: options?.lock,
      })
      return stopping
    },
  }
}
