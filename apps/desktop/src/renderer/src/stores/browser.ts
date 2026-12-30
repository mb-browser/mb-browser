import { computed, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import type {
  AdminMessage,
  AdminMessageInput,
  Browser,
  BrowserExtensionSummary,
  BrowserShareResult,
  BrowserShareSummary,
  BrowserSyncStatus,
  BrowserTransferResult,
  ProxyProfileDetail,
  ProxyProfileInput,
  ProxyProfileSummary,
  ProxyProfileTestResult,
  ProxyProfileUpdateInput,
  StartPhase,
  SyncConflictInfo,
  SyncPhase,
  TakeoverLatestResult,
  TakeoverRequest,
} from '@mb-browser/shared'
import { createSessionScopedRefresh, isLaunchErrorCode, isLaunchSettled, shouldSendStopRequest, summarizeErrorDetail, type LaunchErrorCode, type LaunchOutcome } from '@mb-browser/shared'
import type { IpcErrorInfo, IpcResult } from '../../../preload/index'
import { getDesktopI18n } from '../plugins/i18n'
import { useAuthStore } from './auth'

function translate(key: string, params?: Record<string, unknown>): string {
  const i18n = getDesktopI18n()
  if (!i18n)
    return key
  const t = i18n.global.t as (message: string, args?: Record<string, unknown>, plural?: number) => string
  const count = typeof params?.count === 'number' ? params.count : undefined
  // 带 count 时启用 vue-i18n 复数形式；无 count 的普通文案不受影响。
  return count == null ? t(key, params ?? {}) : t(key, params ?? {}, count)
}

interface RunningInstance {
  instanceId: string
  browserId: string
  pid: number | null
  status: string
  syncPhase?: SyncPhase
  failedSyncPhase?: SyncPhase
  startPhase?: StartPhase
  error?: string
  skipUploadOnStop?: boolean
  lockLost?: boolean
  portableAuthRestored?: boolean
}

interface ForceUploadHintView {
  recommended: boolean
  reason: string
  changedFiles: number
  uploadBytes: number
}

interface SyncConflictState extends SyncConflictInfo {
  browserId: string
  browserName: string
  phase: 'launch' | 'stop'
}

interface ActiveTakeover {
  browserId: string
  request: TakeoverRequest
}

/** main 的 envelope 失败结果 → 可被既有 try/catch 消费的错误。 */
class IpcCallError extends Error {
  constructor(readonly info: IpcErrorInfo) {
    // message 直接给 UI 展示，因此用本地化文案；原始信息保留在 info.message。
    super(formatIpcErrorWithTrace(info))
    this.name = 'IpcCallError'
  }
}

function unwrap<T>(result: IpcResult<T>): T {
  if (result.ok)
    return result.data
  throw new IpcCallError(result.error)
}

/** 启动链错误码 → 文案键。用 Record 约束：shared 新增 code 而这里没有文案时 typecheck 失败。 */
const LAUNCH_ERROR_MESSAGE_KEYS: Record<LaunchErrorCode, string> = {
  proxy_core_spawn_failed: 'error.code.proxyCoreSpawnFailed',
  proxy_core_start_failed: 'error.code.proxyCoreStartFailed',
  proxy_core_dns_failed: 'error.code.proxyCoreDnsFailed',
  proxy_core_config_invalid: 'error.code.proxyCoreConfigInvalid',
  proxy_core_binary_invalid: 'error.code.proxyCoreBinaryInvalid',
  browser_binary_invalid: 'error.code.browserBinaryInvalid',
  geo_lookup_failed: 'error.code.geoLookupFailed',
  geo_timezone_unavailable: 'error.code.geoTimezoneUnavailable',
  session_precheck_failed: 'error.code.sessionPrecheckFailed',
  launch_config_failed: 'sync.launchConfigFailed',
}

/** 这几类失败只有一句笼统提示时定位不了原因（节点握手超时、内核配置报错），附上技术详情。 */
const LAUNCH_ERRORS_WITH_DETAIL = new Set<LaunchErrorCode>([
  'proxy_core_spawn_failed',
  'proxy_core_start_failed',
  'geo_lookup_failed',
])

/** 未知错误：通用提示后附截断并去掉凭据的原始信息，用户至少能把它报给支持人员。 */
function formatUnknownError(rawMessage: unknown): string {
  const detail = summarizeErrorDetail(rawMessage)
  return detail ? translate('error.failedWithDetail', { detail }) : translate('error.failed')
}

function formatIpcError(info: IpcErrorInfo): string {
  if (isLaunchErrorCode(info.code)) {
    const message = translate(LAUNCH_ERROR_MESSAGE_KEYS[info.code])
    const detail = LAUNCH_ERRORS_WITH_DETAIL.has(info.code) ? summarizeErrorDetail(info.message, 400) : ''
    return detail ? translate('error.withReason', { message, detail }) : message
  }
  switch (info.code) {
    case 'lock_held':
      return translate('sync.lockHeld')
    case 'lock_lost':
      return translate('sync.lockLost')
    case 'lock_not_held':
      return translate('sync.lockNotHeld')
    case 'lock_revoked':
      return translate('sync.lockRevoked')
    case 'api_unavailable':
      return translate('sync.apiUnavailable')
    case 'browser_running':
    case 'browser_in_use':
      return translate('sync.browserRunning')
    case 'session_expired':
    case 'unauthorized':
      return translate('sync.sessionExpired')
    case 'sync_conflict':
      return translate('sync.conflictDetected')
    case 'sync_object_missing':
      return translate('sync.objectMissing')
    case 'sync_pull_failed':
      return translate('sync.pullFailed')
    case 'sync_pull_incomplete':
      return translate('sync.pullIncomplete')
    case 'local_profile_empty':
      return translate('sync.localProfileEmpty')
    case 'instances_running':
      return translate('auth.logoutRunningBody')
    case 'start_cancelled':
      return translate('sync.startCancelled')
    case 'server_misconfigured':
      return translate('error.serverMisconfigured')
    case 'no_lock':
      return translate('sync.takeoverNoLock')
    case 'forbidden':
    case 'admin_only':
    case 'action_not_allowed':
    case 'cannot_disable_self':
    case 'cannot_demote_self':
    case 'cannot_delete_self':
      return translate('error.forbidden')
    case 'browser_not_found':
    case 'instance_not_found':
    case 'message_not_found':
    case 'user_not_found':
    case 'proxy_profile_not_found':
    case 'storage_target_not_found':
    case 'tag_not_found':
    case 'group_not_found':
      return translate('error.notFound')
    case 'bad_request':
    case 'invalid_body':
    case 'invalid_status':
    case 'invalid_target':
    case 'invalid_source':
    case 'proxy_profile_invalid':
    case 'storage_target_required':
    case 'token_ttl_required':
    case 'snapshot_max_required':
    case 'ids_required':
    case 'batch_too_large':
    case 'tag_ids_required':
    case 'group_id_required':
    case 'tag_invalid':
    case 'group_invalid':
    case 'username_required':
    case 'password_required':
    case 'current_password_required':
    case 'password_incorrect':
    case 'password_too_short':
      return translate('error.badRequest')
    case 'rate_limited':
      return translate('error.rateLimited')
    case 'invalid_response':
      return translate('error.internal')
    case 'username_exists':
      return translate('error.alreadyExists')
    case 'pool_managed_by_admin':
      return translate('error.poolManaged')
    case 'extension_invalid':
    case 'extension_not_allowlisted':
    case 'extension_policy_invalid':
      return translate('error.extensionInvalid')
    case 'staging_missing':
      return translate('error.stagingMissing')
    case 'internal_error':
      return translate('error.internal')
    case 'session_restore_failed':
      return translate('error.code.sessionRestoreFailed')
    case 'proxy_profile_not_granted':
      return translate('error.code.proxyProfileNotGranted')
    case 'proxy_profile_limit':
      return translate('error.code.proxyProfileLimit')
    case 'chromium_version_mismatch':
      return translate('error.code.chromiumVersionMismatch')
    case 'credentials_required':
      return translate('error.code.credentialsRequired')
    case 'api_unhealthy':
      return translate('error.code.apiUnhealthy')
    case 'client_upgrade_required':
      return translate('error.code.clientUpgradeRequired')
    // ADR-023 试用账号
    case 'trial_expired':
      return translate('error.code.trialExpired')
    case 'quota_exceeded':
      if (info.quota === 'browsers')
        return translate('error.code.quotaExceededBrowsers')
      if (info.quota === 'storage')
        return translate('error.code.quotaExceededStorage')
      return translate('error.code.quotaExceeded')
    case 'trial_feature_disabled':
      return translate('error.code.trialFeatureDisabled')
    default:
      break
  }

  // 旧 envelope 可能只有 HTTP 状态。
  const status = info.status
  if (status === 401)
    return translate('sync.sessionExpired')
  if (status === 403)
    return translate('error.forbidden')
  if (status === 404)
    return translate('error.notFound')
  if (status === 429)
    return translate('error.rateLimited')
  if (status != null && status >= 500)
    return translate('error.serverUnavailable')
  // 未知码：本地化通用提示 + 原始技术详情。
  return formatUnknownError(info.message)
}

/** 错误提示带短 traceId，方便用户复制后与日志（Admin / support pack）对账。 */
function formatIpcErrorWithTrace(info: IpcErrorInfo): string {
  const message = formatIpcError(info)
  const trace = info.traceId?.slice(0, 8)
  if (!trace)
    return message
  return translate('sync.traceHint', { message, trace })
}

function formatActionError(err: unknown): string {
  if (err instanceof IpcCallError)
    return formatIpcErrorWithTrace(err.info)
  const message = err instanceof Error ? err.message : String(err)
  if (message.includes('fetch failed') || message.includes('ECONNREFUSED'))
    return translate('sync.apiUnavailable')
  // 兼容旧路径（core 直接 throw 的 409）
  if (message.includes('Lock held by another instance'))
    return translate('sync.lockHeld')
  // 部分 channel 仍以 reject 透传 ApiHttpError（消息前缀 "API <status>:"）。
  const statusMatch = /\bAPI (\d{3}):/.exec(message)
  if (statusMatch) {
    const status = Number(statusMatch[1])
    if (status === 401)
      return translate('sync.sessionExpired')
    if (status === 403)
      return translate('error.forbidden')
    if (status === 404)
      return translate('error.notFound')
    if (status === 429)
      return translate('error.rateLimited')
    if (status >= 500)
      return translate('error.serverUnavailable')
  }
  // 未知错误：本地化通用提示 + 原始技术详情。
  return formatUnknownError(message)
}

function formatForkStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const useBrowserStore = defineStore('browser', () => {
  const browsers = ref<Browser[]>([])
  const runningInstances = ref<RunningInstance[]>([])
  const syncStatusByBrowser = ref<Record<string, BrowserSyncStatus>>({})
  const syncStatusLoading = ref<Record<string, boolean>>({})
  const forceUploadHintByBrowser = ref<Record<string, ForceUploadHintView>>({})
  const refreshing = ref(false)
  const creating = ref(false)
  // 按 id 记录进行中的请求（多个 Browser 可同时启停，单值 ref 会被后完成的请求清掉）
  const launchingBrowserIds = ref<Set<string>>(new Set())
  const stoppingInstanceIds = ref<Set<string>>(new Set())
  const forceUploadingBrowserIds = ref<Set<string>>(new Set())
  const launchingBrowserId = computed(() => [...launchingBrowserIds.value][0] ?? null)
  const stoppingInstanceId = computed(() => [...stoppingInstanceIds.value][0] ?? null)
  function isLaunching(browserId: string): boolean {
    return launchingBrowserIds.value.has(browserId)
  }
  function isStopping(instanceId: string): boolean {
    return stoppingInstanceIds.value.has(instanceId)
  }
  // 「跳过同步」请求单独记账，停止进行中时它仍可发出
  const skippingInstanceIds = ref<Set<string>>(new Set())
  function isSkippingSync(instanceId: string): boolean {
    return skippingInstanceIds.value.has(instanceId)
  }
  /** 带上传的停止尚未返回时用户改选了跳过同步：原请求的失败不再单独报错。 */
  const abandonedByUser = new Set<string>()
  function isForceUploading(browserId: string): boolean {
    return forceUploadingBrowserIds.value.has(browserId)
  }
  function setFlag(target: { value: Set<string> }, id: string, on: boolean): void {
    const next = new Set(target.value)
    if (on)
      next.add(id)
    else
      next.delete(id)
    target.value = next
  }
  const batchRunning = ref(false)
  const batchProgress = ref<{ done: number, total: number } | null>(null)
  const batchFailures = ref<Array<{ browserId: string, message: string }>>([])
  const batchFailureKind = ref<'start' | 'stop' | null>(null)
  const precheckingBrowserId = ref<string | null>(null)
  const forceUploadingBrowserId = computed(() => [...forceUploadingBrowserIds.value][0] ?? null)
  const error = ref<string | null>(null)
  const errorTraceId = ref<string | null>(null)
  const errorCode = ref<string | null>(null)
  // 重试函数不参与深响应，避免把闭包变成响应式代理。
  const errorRetry = shallowRef<(() => void) | null>(null)

  function clearActionError(): void {
    error.value = null
    errorTraceId.value = null
    errorCode.value = null
    errorRetry.value = null
  }

  function setActionErrorInfo(info: IpcErrorInfo, retry?: () => void): void {
    error.value = formatIpcErrorWithTrace(info)
    errorTraceId.value = info.traceId ?? null
    errorCode.value = info.code
    errorRetry.value = retry ?? null
  }

  function setActionError(err: unknown, retry?: () => void): void {
    if (err instanceof IpcCallError) {
      setActionErrorInfo(err.info, retry)
      return
    }
    error.value = formatActionError(err)
    errorTraceId.value = null
    errorCode.value = null
    errorRetry.value = retry ?? null
  }

  function retryLastError(): void {
    const retry = errorRetry.value
    if (!retry)
      return
    clearActionError()
    retry()
  }

  // ===== 冲突三选 =====
  const syncConflict = ref<SyncConflictState | null>(null)
  const resolvingConflict = ref(false)

  async function refreshInstances(): Promise<void> {
    if (!window.mbBrowser)
      return
    runningInstances.value = await window.mbBrowser.getRunningInstances()
  }

  // 并发 refresh 只采纳最新一次的响应，避免慢的旧响应覆盖新列表
  // 并按登录会话划界——登出后在途响应作废、不再发新的刷新
  const refreshScope = createSessionScopedRefresh()

  async function refresh(options?: { clearError?: boolean, silent?: boolean }) {
    const ticket = refreshScope.begin()
    if (ticket === null)
      return
    if (!options?.silent)
      refreshing.value = true
    if (options?.clearError !== false)
      clearActionError()
    try {
      if (window.mbBrowser) {
        const [browserList, instances] = await Promise.all([
          window.mbBrowser.listBrowsers(),
          window.mbBrowser.getRunningInstances(),
        ])
        if (!refreshScope.shouldApply(ticket))
          return
        browsers.value = browserList
        runningInstances.value = instances
      }
    }
    catch (e) {
      if (!refreshScope.shouldApply(ticket))
        return
      const auth = useAuthStore()
      // 用户正在主动登出时的 401 不是「会话已过期」
      if (refreshScope.suppressSessionExpiry() && auth.isSessionExpiredError(e))
        return
      if (await auth.handleSessionExpired(e)) {
        browsers.value = []
        const { router } = await import('../router')
        if (router.currentRoute.value.name !== 'login')
          await router.replace({ name: 'login' })
        return
      }
      setActionError(e, () => { void refresh().catch(() => {}) })
    }
    finally {
      if (!options?.silent)
        refreshing.value = false
    }
  }

  async function createBrowser(name: string) {
    if (!window.mbBrowser)
      return
    creating.value = true
    clearActionError()
    try {
      await window.mbBrowser.createBrowser(name)
      await refresh({ clearError: false, silent: true })
    }
    catch (e) {
      setActionError(e)
      throw e
    }
    finally {
      creating.value = false
    }
  }

  const cloning = ref(false)

  async function cloneBrowser(
    sourceId: string,
    name?: string,
    targetPlatform?: 'darwin' | 'win32' | 'linux',
  ) {
    if (!window.mbBrowser?.cloneBrowser)
      throw new Error(translate('error.unavailable.clone'))
    cloning.value = true
    clearActionError()
    try {
      const browser = unwrap(await window.mbBrowser.cloneBrowser(sourceId, name, targetPlatform))
      await refresh({ clearError: false, silent: true })
      return browser
    }
    catch (e) {
      setActionError(e, () => { void cloneBrowser(sourceId, name, targetPlatform).catch(() => {}) })
      throw e
    }
    finally {
      cloning.value = false
    }
  }

  function browserNameOf(browserId: string): string {
    return browsers.value.find(b => b.id === browserId)?.name ?? browserId
  }

  function notifyTakeoverOutcome(
    outcome: 'approved' | 'declined' | 'expired',
    browserId: string,
  ): void {
    void window.mbBrowser?.notifyTakeoverResult?.({
      outcome,
      browserName: browserNameOf(browserId),
    })
  }

  // ===== ADR-018：归属 / 分享 / 留言 =====
  async function transferBrowser(browserId: string, username: string): Promise<BrowserTransferResult> {
    if (!window.mbBrowser?.transferBrowser)
      throw new Error(translate('error.unavailable.transfer'))
    const result = unwrap(await window.mbBrowser.transferBrowser(browserId, username))
    await refresh({ clearError: false, silent: true })
    return result
  }

  async function listBrowserShares(browserId: string): Promise<BrowserShareSummary[]> {
    if (!window.mbBrowser?.listBrowserShares)
      throw new Error(translate('error.unavailable.sharing'))
    return unwrap(await window.mbBrowser.listBrowserShares(browserId))
  }

  async function shareBrowser(browserId: string, username: string): Promise<BrowserShareResult> {
    if (!window.mbBrowser?.shareBrowser)
      throw new Error(translate('error.unavailable.sharing'))
    const result = unwrap(await window.mbBrowser.shareBrowser(browserId, username))
    await refresh({ clearError: false, silent: true })
    return result
  }

  async function unshareBrowser(browserId: string, userId: string): Promise<boolean> {
    if (!window.mbBrowser?.unshareBrowser)
      throw new Error(translate('error.unavailable.sharing'))
    const result = unwrap(await window.mbBrowser.unshareBrowser(browserId, userId))
    await refresh({ clearError: false, silent: true })
    return result.removed
  }

  async function messageAdmin(browserId: string, input: AdminMessageInput): Promise<AdminMessage> {
    if (!window.mbBrowser?.messageAdmin)
      throw new Error(translate('error.unavailable.messaging'))
    return unwrap(await window.mbBrowser.messageAdmin(browserId, input))
  }

  // ===== ADR-020：Browser 扩展 =====
  async function listBrowserExtensions(browserId: string): Promise<BrowserExtensionSummary[]> {
    if (!window.mbBrowser?.listBrowserExtensions)
      throw new Error(translate('error.unavailable.extensions'))
    return unwrap(await window.mbBrowser.listBrowserExtensions(browserId))
  }

  async function uploadBrowserExtension(browserId: string, bytes: Uint8Array): Promise<BrowserExtensionSummary> {
    if (!window.mbBrowser?.uploadBrowserExtension)
      throw new Error(translate('error.unavailable.extensions'))
    // 复制独立 ArrayBuffer，避免跨 IPC 复用底层 buffer 视图
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return unwrap(await window.mbBrowser.uploadBrowserExtension(browserId, copy.buffer))
  }

  async function deleteBrowserExtension(browserId: string, extensionId: string): Promise<boolean> {
    if (!window.mbBrowser?.deleteBrowserExtension)
      throw new Error(translate('error.unavailable.extensions'))
    const result = unwrap(await window.mbBrowser.deleteBrowserExtension(browserId, extensionId))
    return result.ok
  }

  // ===== ADR-021：代理档案（团队档案在 Admin 维护；用户可增删改自己的私有档案） =====
  async function listProxyProfiles(): Promise<ProxyProfileSummary[]> {
    if (!window.mbBrowser?.listProxyProfiles)
      throw new Error(translate('error.unavailable.proxyProfiles'))
    return unwrap(await window.mbBrowser.listProxyProfiles())
  }

  function proxyProfileBridge(): NonNullable<typeof window.mbBrowser> {
    if (!window.mbBrowser?.createProxyProfile)
      throw new Error(translate('error.unavailable.proxyProfiles'))
    return window.mbBrowser
  }

  async function getProxyProfile(id: string): Promise<ProxyProfileDetail> {
    return unwrap(await proxyProfileBridge().getProxyProfile(id))
  }

  async function createProxyProfile(input: ProxyProfileInput): Promise<ProxyProfileSummary> {
    return unwrap(await proxyProfileBridge().createProxyProfile(input))
  }

  async function updateProxyProfile(id: string, input: ProxyProfileUpdateInput): Promise<ProxyProfileSummary> {
    return unwrap(await proxyProfileBridge().updateProxyProfile(id, input))
  }

  async function deleteProxyProfile(id: string): Promise<void> {
    unwrap(await proxyProfileBridge().deleteProxyProfile(id))
  }

  async function testProxyProfile(browserId: string): Promise<ProxyProfileTestResult> {
    if (!window.mbBrowser?.testProxyProfile)
      throw new Error(translate('error.unavailable.proxyProfiles'))
    return unwrap(await window.mbBrowser.testProxyProfile(browserId))
  }

  function openConflictDialog(info: SyncConflictInfo, browserId: string, phase: 'launch' | 'stop'): void {
    syncConflict.value = {
      ...info,
      browserId,
      browserName: browserNameOf(browserId),
      phase,
    }
  }

  async function launchBrowser(
    browserId: string,
    options?: { skipUploadOnStop?: boolean, conflictPolicy?: 'abort' | 'use_cloud' | 'use_local' },
  ): Promise<LaunchOutcome<RunningInstance>> {
    if (!window.mbBrowser)
      return { status: 'unavailable' }
    // 同一 Browser 的启动请求进行中，不再发第二次（core 也会串行，这里避免按钮连点）
    // 明确告诉调用方「没有发请求」，接管重试循环不能把它当成启动成功
    if (isLaunching(browserId))
      return { status: 'in_progress' }
    clearActionError()
    setFlag(launchingBrowserIds, browserId, true)
    lockHeldBrowserId.value = null
    try {
      const result = await window.mbBrowser.launchBrowser(browserId, options)
      if (!result.ok) {
        if (result.error.code === 'sync_conflict' && result.error.conflict) {
          openConflictDialog(result.error.conflict, browserId, 'launch')
          // 冲突不是普通错误：交给对话框，不写 error 条
          clearActionError()
        }
        else if (result.error.code === 'lock_held') {
          lockHeldBrowserId.value = browserId
          setActionErrorInfo(result.error, () => { void launchBrowser(browserId, options).catch(() => {}) })
        }
        else {
          setActionErrorInfo(result.error, () => { void launchBrowser(browserId, options).catch(() => {}) })
        }
        throw new IpcCallError(result.error)
      }
      lockHeldBrowserId.value = null
      return { status: 'launched', instance: result.data }
    }
    finally {
      setFlag(launchingBrowserIds, browserId, false)
      // 保留 catch 设置的错误（refresh 默认会清 error——那会让启动失败永远无提示）
      await refresh({ silent: true, clearError: false })
    }
  }

  // ===== 接管握手=====

  const lockHeldBrowserId = ref<string | null>(null)
  const takeoverStatus = ref<'idle' | 'waiting' | 'declined' | 'expired' | 'no-lock'>('idle')
  const activeTakeover = ref<ActiveTakeover | null>(null)
  const takeoverHolderStale = ref(false)
  /** 强制接管时锁已换人，已自动向新持有者重新发起申请 */
  const takeoverHolderChanged = ref(false)
  const takeoverError = ref<string | null>(null)
  let takeoverPollTimer: ReturnType<typeof setInterval> | null = null
  /** approved 自动启动单飞：重试 tick 与状态轮询都不能并发 launchBrowser */
  let relaunchInFlight = false
  let relaunchHandledRequestId: string | null = null

  function stopTakeoverPolling(): void {
    if (takeoverPollTimer) {
      clearInterval(takeoverPollTimer)
      takeoverPollTimer = null
    }
  }

  /** approved 后锁可能尚未释放：2s 重试正常启动，直到成功或超时 */
  function startRelaunchRetry(browserId: string): void {
    // 状态轮询每 2s 可能重复看到 approved；单飞避免多个 launchBrowser 互相 stop/release。
    if (relaunchInFlight)
      return
    stopTakeoverPolling()
    const startedAt = Date.now()
    const markRelaunched = (): void => {
      takeoverStatus.value = 'idle'
      activeTakeover.value = null
      lockHeldBrowserId.value = null
      takeoverError.value = null
      stopTakeoverPolling()
    }
    const isRunningLocally = (): boolean =>
      runningInstances.value.some(i => i.browserId === browserId && i.status === 'running')
    takeoverPollTimer = setInterval(() => {
      void (async () => {
        if (!window.mbBrowser || relaunchInFlight)
          return
        // 每个 tick 先看是否已在运行（用户手动点了启动 / 上一次 launch 已成功）
        await refreshInstances().catch(() => {})
        if (isRunningLocally()) {
          markRelaunched()
          return
        }
        // 冲突对话框打开期间不重试、不超时：控制权在冲突流程
        if (syncConflict.value?.browserId === browserId) {
          markRelaunched()
          return
        }
        if (Date.now() - startedAt > 70_000) {
          takeoverStatus.value = 'expired'
          takeoverError.value = translate('sync.takeoverApprovedTimeout')
          stopTakeoverPolling()
          return
        }
        relaunchInFlight = true
        try {
          // core 对已在运行的 Browser 返回同一实例，同样视为成功
          // 另一个启动请求还在进行（用户手动点了启动等）——不算成功，下个 tick 再看是否已在运行
          if (isLaunchSettled(await launchBrowser(browserId)))
            markRelaunched()
        }
        catch (e) {
          if (e instanceof IpcCallError) {
            // 锁仍被持有 → 继续等对方关闭上传
            if (e.info.code === 'lock_held')
              return
            // 冲突交给三选对话框后立即停止重试，避免反复弹出对话框
            if (e.info.code === 'sync_conflict') {
              markRelaunched()
              return
            }
          }
          takeoverStatus.value = 'expired'
          takeoverError.value = formatActionError(e)
          stopTakeoverPolling()
        }
        finally {
          relaunchInFlight = false
        }
      })()
    }, 2000)
  }

  /** 轮询自己请求的最新状态：declined/expired 必须能反馈到 UI */
  function startTakeoverStatusPolling(browserId: string): void {
    stopTakeoverPolling()
    takeoverPollTimer = setInterval(() => {
      void (async () => {
        const result = await window.mbBrowser?.getLatestTakeover(browserId)
        if (!result?.ok)
          return
        const latest: TakeoverLatestResult = result.data
        takeoverHolderStale.value = latest.holderStale
        if (!latest.request)
          return
        activeTakeover.value = { browserId, request: latest.request }
        if (latest.request.status === 'approved') {
          // 同一个 request 只触发一次重试；轮询再次看到 approved 时不重启计时器。
          if (relaunchHandledRequestId !== latest.request.id) {
            relaunchHandledRequestId = latest.request.id
            notifyTakeoverOutcome('approved', browserId)
            startRelaunchRetry(browserId)
          }
        }
        else if (latest.request.status === 'declined') {
          notifyTakeoverOutcome('declined', browserId)
          takeoverStatus.value = 'declined'
          stopTakeoverPolling()
        }
        else if (latest.request.status === 'expired') {
          notifyTakeoverOutcome('expired', browserId)
          takeoverStatus.value = 'expired'
          stopTakeoverPolling()
        }
      })()
    }, 3000)
  }

  /** 请求接管指定 Browser（预检面板可显式传 id）；approved 时自动正常启动 */
  async function requestTakeover(browserId?: string): Promise<void> {
    const targetId = browserId ?? lockHeldBrowserId.value
    if (!targetId || !window.mbBrowser?.requestTakeover)
      return
    takeoverError.value = null
    takeoverHolderChanged.value = false
    takeoverStatus.value = 'waiting'
    relaunchHandledRequestId = null
    const result = await window.mbBrowser.requestTakeover(targetId)
    if (!result.ok) {
      if (result.error.code === 'no_lock') {
        // 对方已关闭 → 直接正常启动
        takeoverStatus.value = 'no-lock'
        await launchBrowser(targetId).catch(() => {})
        return
      }
      takeoverStatus.value = 'idle'
      takeoverError.value = formatIpcErrorWithTrace(result.error)
      return
    }
    activeTakeover.value = { browserId: targetId, request: result.data }
    startTakeoverStatusPolling(targetId)
  }

  /** 强制接管（A 端离线 / Admin）：服务端校验 stale，失败会带原因 */
  async function forceTakeover(): Promise<void> {
    const active = activeTakeover.value
    if (!active || !window.mbBrowser?.forceTakeover)
      return
    takeoverError.value = null
    const result = await window.mbBrowser.forceTakeover({
      browserId: active.browserId,
      requestId: active.request.id,
    })
    if (!result.ok) {
      if (result.error.code === 'no_lock') {
        // 对方已在此期间释放 → 直接正常启动，与 requestTakeover 一致
        stopTakeoverPolling()
        activeTakeover.value = null
        takeoverStatus.value = 'no-lock'
        await launchBrowser(active.browserId).catch(() => {})
        return
      }
      if (result.error.code === 'lock_held') {
        // 锁已换了持有者，旧申请针对的是原持有者 → 自动向新持有者重新发起申请
        stopTakeoverPolling()
        activeTakeover.value = null
        await requestTakeover(active.browserId)
        if (!takeoverError.value)
          takeoverHolderChanged.value = true
        return
      }
      takeoverError.value = formatIpcErrorWithTrace(result.error)
      return
    }
    activeTakeover.value = { browserId: active.browserId, request: result.data }
    takeoverStatus.value = 'waiting'
    relaunchHandledRequestId = null
    startTakeoverStatusPolling(active.browserId)
  }

  function resetTakeover(): void {
    stopTakeoverPolling()
    activeTakeover.value = null
    takeoverStatus.value = 'idle'
    takeoverError.value = null
    takeoverHolderStale.value = false
    takeoverHolderChanged.value = false
    lockHeldBrowserId.value = null
    relaunchHandledRequestId = null
  }

  /**
   * 登出 / 会话过期时复位，避免下一个登录者先看到上一用户的列表、
   * 接管轮询定时器继续用旧会话轮询。
   */
  function resetOnLogout(): void {
    refreshScope.endSession()
    resetTakeover()
    browsers.value = []
    runningInstances.value = []
    syncConflict.value = null
    syncStatusByBrowser.value = {}
    syncStatusLoading.value = {}
    forceUploadHintByBrowser.value = {}
    error.value = null
    errorTraceId.value = null
    clearActionError()
  }

  /** 登录成功 / 启动时已登录——恢复列表刷新。 */
  function beginSession(): void {
    refreshScope.beginSession()
  }

  /** 主动登出期间（含等待停止与同步）标记；登出未完成时必须 `cancelLogout`。 */
  function beginLogout(): void {
    refreshScope.beginLogout()
  }

  function cancelLogout(): void {
    refreshScope.cancelLogout()
  }

  async function decideTakeover(instanceId: string, requestId: string, decision: 'approved' | 'declined') {
    if (!window.mbBrowser?.decideTakeover)
      return
    unwrap(await window.mbBrowser.decideTakeover({ instanceId, requestId, decision }))
    await refresh({ silent: true })
  }

  // ===== 冲突处置 =====

  async function resolveSyncConflict(choice: 'cloud' | 'local' | 'fork'): Promise<void> {
    const conflict = syncConflict.value
    if (!conflict || resolvingConflict.value || !window.mbBrowser?.resolveSyncConflict)
      return
    resolvingConflict.value = true
    clearActionError()
    try {
      const forkName = choice === 'fork'
        ? translate('home.forkName', { name: conflict.browserName, time: formatForkStamp() })
        : undefined
      const result = await window.mbBrowser.resolveSyncConflict({
        browserId: conflict.browserId,
        choice,
        forkName,
      })
      if (!result.ok) {
        setActionErrorInfo(result.error, () => { void resolveSyncConflict(choice).catch(() => {}) })
        return
      }
      const wasLaunch = conflict.phase === 'launch'
      syncConflict.value = null
      await refresh({ silent: true })
      if (wasLaunch) {
        const targetId = choice === 'fork' && result.data ? result.data.id : conflict.browserId
        await launchBrowser(targetId).catch(() => {})
      }
    }
    catch (e) {
      setActionError(e, () => { void resolveSyncConflict(choice).catch(() => {}) })
      console.error('[browser] resolveSyncConflict failed', e)
    }
    finally {
      resolvingConflict.value = false
    }
  }

  function dismissSyncConflict(): void {
    if (!resolvingConflict.value)
      syncConflict.value = null
  }

  /** 列表行「以副本启动」：fork 本地状态为新 Browser 并启动 */
  async function forkLaunch(browserId: string) {
    if (!window.mbBrowser?.forkLaunchBrowser)
      throw new Error(translate('error.unavailable.fork'))
    clearActionError()
    try {
      const result = await window.mbBrowser.forkLaunchBrowser({
        browserId,
        name: translate('home.forkName', {
          name: browserNameOf(browserId),
          time: formatForkStamp(),
        }),
      })
      if (!result.ok) {
        setActionErrorInfo(result.error, () => { void forkLaunch(browserId).catch(() => {}) })
        throw new IpcCallError(result.error)
      }
      await refresh({ clearError: false, silent: true })
      return result.data
    }
    finally {
      await refresh({ silent: true, clearError: false })
    }
  }

  async function precheckBrowserSession(browserId: string) {
    if (!window.mbBrowser?.precheckBrowserSession)
      throw new Error(translate('error.unavailable.precheck'))
    precheckingBrowserId.value = browserId
    clearActionError()
    try {
      return await window.mbBrowser.precheckBrowserSession(browserId)
    }
    catch (e) {
      setActionError(e, () => { void precheckBrowserSession(browserId).catch(() => {}) })
      throw e
    }
    finally {
      precheckingBrowserId.value = null
    }
  }

  async function forceUploadBrowser(browserId: string) {
    if (!window.mbBrowser?.forceUploadBrowser)
      throw new Error(translate('error.unavailable.forceUpload'))
    setFlag(forceUploadingBrowserIds, browserId, true)
    clearActionError()
    try {
      const version = unwrap(await window.mbBrowser.forceUploadBrowser(browserId))
      await loadSyncStatus(browserId, true)
      await loadForceUploadHint(browserId, true)
      return version
    }
    catch (e) {
      setActionError(e, () => { void forceUploadBrowser(browserId).catch(() => {}) })
      throw e
    }
    finally {
      setFlag(forceUploadingBrowserIds, browserId, false)
    }
  }

  async function stopInstance(instanceId: string, options?: { skipSync?: boolean }) {
    if (!window.mbBrowser)
      return
    // 同一实例的停止请求进行中，不再重复发送（core 侧也会返回同一个 Promise）
    // 但「跳过同步」要能在带上传的停止卡住时发出去——core 据此放弃实例并中止上传
    const skipSync = options?.skipSync === true
    if (!shouldSendStopRequest({ skipSync, stopInFlight: isStopping(instanceId), skipInFlight: isSkippingSync(instanceId) }))
      return
    const browserId = runningInstances.value.find(i => i.instanceId === instanceId)?.browserId
    // 停止标记归最先发出的那个请求所有；后到的跳过请求只管自己的标记
    const ownsStoppingFlag = !isStopping(instanceId)
    if (ownsStoppingFlag)
      setFlag(stoppingInstanceIds, instanceId, true)
    if (skipSync) {
      setFlag(skippingInstanceIds, instanceId, true)
      if (!ownsStoppingFlag)
        abandonedByUser.add(instanceId)
    }
    else {
      clearActionError()
    }
    try {
      const result = await window.mbBrowser.stopInstance(instanceId, options)
      if (!result.ok) {
        // 这次带上传的停止被随后的「跳过同步」放弃：结果由跳过请求负责呈现，不再报一次错
        // （core 让被放弃的那次 Stop 以 stop_abandoned 结束；本地记号兜住错误码映射缺失的情况）
        if (!skipSync && (abandonedByUser.has(instanceId) || result.error.code === 'stop_abandoned'))
          return
        if (result.error.code === 'sync_conflict' && result.error.conflict && browserId) {
          openConflictDialog(result.error.conflict, browserId, 'stop')
          return
        }
        // 跳过同步也可能失败（进程未关、网络/锁问题）；不能静默吞掉。
        setActionErrorInfo(result.error, () => { void stopInstance(instanceId, options).catch(() => {}) })
        await refreshInstances()
        throw new IpcCallError(result.error)
      }
    }
    finally {
      if (ownsStoppingFlag)
        setFlag(stoppingInstanceIds, instanceId, false)
      if (skipSync)
        setFlag(skippingInstanceIds, instanceId, false)
      if (ownsStoppingFlag)
        abandonedByUser.delete(instanceId)
      await refresh({ silent: true, clearError: false })
      if (browserId && !skipSync)
        await loadSyncStatus(browserId, true)
    }
  }

  async function batchStart(browserIds: string[]): Promise<void> {
    if (batchRunning.value || browserIds.length === 0 || !window.mbBrowser)
      return
    batchRunning.value = true
    batchFailures.value = []
    batchFailureKind.value = 'start'
    batchProgress.value = { done: 0, total: browserIds.length }
    try {
      for (const [index, browserId] of browserIds.entries()) {
        try {
          await launchBrowser(browserId)
        }
        catch (e) {
          batchFailures.value.push({ browserId, message: formatActionError(e) })
        }
        batchProgress.value = { done: index + 1, total: browserIds.length }
      }
      await refresh({ silent: true, clearError: false })
    }
    finally {
      batchRunning.value = false
      batchProgress.value = null
    }
  }

  async function batchStop(browserIds: string[]): Promise<void> {
    if (batchRunning.value || browserIds.length === 0 || !window.mbBrowser)
      return
    batchRunning.value = true
    batchFailures.value = []
    batchFailureKind.value = 'stop'
    batchProgress.value = { done: 0, total: browserIds.length }
    try {
      for (const [index, browserId] of browserIds.entries()) {
        const instance = instanceForBrowser(browserId)
        if (instance) {
          try {
            await stopInstance(instance.instanceId)
          }
          catch (e) {
            batchFailures.value.push({ browserId, message: formatActionError(e) })
          }
        }
        batchProgress.value = { done: index + 1, total: browserIds.length }
      }
      await refresh({ silent: true, clearError: false })
    }
    finally {
      batchRunning.value = false
      batchProgress.value = null
    }
  }

  async function retryFailedBatch(): Promise<void> {
    const ids = batchFailures.value.map(item => item.browserId)
    const kind = batchFailureKind.value
    if (!ids.length || !kind || batchRunning.value)
      return
    if (kind === 'start')
      await batchStart(ids)
    else
      await batchStop(ids)
  }

  async function loadSyncStatus(browserId: string, force = false) {
    if (!window.mbBrowser?.getBrowserSyncStatus)
      return

    if (!force && syncStatusByBrowser.value[browserId]) {
      await loadForceUploadHint(browserId, force)
      return
    }

    syncStatusLoading.value[browserId] = true
    try {
      syncStatusByBrowser.value[browserId] = await window.mbBrowser.getBrowserSyncStatus(browserId)
    }
    catch {
      // 保留上一次状态
    }
    finally {
      syncStatusLoading.value[browserId] = false
    }

    await loadForceUploadHint(browserId, force)
  }

  async function loadForceUploadHint(browserId: string, force = false) {
    if (!window.mbBrowser?.getForceUploadHint)
      return
    if (!force && forceUploadHintByBrowser.value[browserId])
      return
    // 运行中不扫描磁盘（强制上传本就禁用）
    if (instanceForBrowser(browserId)) {
      forceUploadHintByBrowser.value[browserId] = {
        recommended: false,
        reason: 'clean',
        changedFiles: 0,
        uploadBytes: 0,
      }
      return
    }
    try {
      forceUploadHintByBrowser.value[browserId] = await window.mbBrowser.getForceUploadHint(browserId)
    }
    catch {
      // 保留上一次值
    }
  }

  function shouldShowForceUpload(browserId: string): boolean {
    return forceUploadHintByBrowser.value[browserId]?.recommended === true
  }

  function formatForceUploadTitle(browserId: string): string {
    const hint = forceUploadHintByBrowser.value[browserId]
    if (!hint?.recommended)
      return translate('home.forceUploadTitle')
    if (hint.reason === 'no_cloud_yet')
      return translate('home.forceUploadTitleNoCloud')
    return translate('home.forceUploadTitleDirty', {
      count: hint.changedFiles,
      size: formatBytes(hint.uploadBytes),
    })
  }

  function formatSyncStatusSummary(status: BrowserSyncStatus | undefined): string {
    if (!status?.head)
      return translate('sync.noCloudSync')

    const parts: string[] = []
    parts.push(status.head.type === 'full' ? translate('sync.lastFull') : translate('sync.lastIncremental'))
    if (status.head.lastFullAt)
      parts.push(translate('sync.fullAgo', { time: formatRelativeTime(status.head.lastFullAt) }))
    parts.push(translate('sync.deltaSummary', { bytes: formatBytes(status.head.deltaBytesSinceLastFull), count: status.head.deltaCountSinceLastFull }))
    if (status.bundleSize != null)
      parts.push(translate('sync.bundleSize', { size: formatBytes(status.bundleSize) }))
    parts.push(translate('sync.objects', { count: status.objectCount }))
    if (!status.materialized)
      parts.push(translate('sync.materializing'))
    else if (status.bundleStale)
      parts.push(translate('sync.bundleStale'))
    return parts.join(' · ')
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024)
      return `${bytes} B`
    if (bytes < 1024 * 1024)
      return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }

  function formatRelativeTime(iso: string): string {
    const diff = Date.now() - Date.parse(iso)
    const days = Math.floor(diff / (24 * 60 * 60 * 1000))
    if (days > 0)
      return translate('sync.time.daysAgo', { days })
    const hours = Math.floor(diff / (60 * 60 * 1000))
    if (hours > 0)
      return translate('sync.time.hoursAgo', { hours })
    return translate('sync.time.today')
  }

  function instanceForBrowser(browserId: string): RunningInstance | undefined {
    return runningInstances.value.find(
      i => i.browserId === browserId
        && (i.status === 'running'
          || i.status === 'starting'
          || i.status === 'stopping'
          || i.status === 'syncing'
          || i.status === 'error'),
    )
  }

  function instanceStatusLabel(instance: RunningInstance): string {
    if (instance.status === 'starting' && instance.startPhase)
      return translate(`sync.startPhase.${instance.startPhase}`)
    if ((instance.status === 'syncing' || instance.status === 'stopping') && instance.syncPhase)
      return translate(`sync.phase.${instance.syncPhase}`)
    switch (instance.status) {
      case 'starting': return translate('sync.instance.starting')
      case 'running': return translate('sync.instance.running')
      case 'stopping': return translate('sync.instance.stopping')
      case 'syncing': return translate('sync.instance.syncing')
      case 'error': return translate('sync.instance.error')
      default: return instance.status
    }
  }

  function formatSyncFailure(instance: RunningInstance): string {
    if (!instance.error)
      return ''
    if (!instance.failedSyncPhase)
      return instance.error
    return translate('sync.failedAt', {
      phase: translate(`sync.phase.${instance.failedSyncPhase}`),
      message: instance.error,
    })
  }

  function isSyncing(instance: RunningInstance): boolean {
    return instance.status === 'stopping'
      || instance.status === 'syncing'
      || isStopping(instance.instanceId)
  }

  return {
    browsers,
    runningInstances,
    syncStatusByBrowser,
    syncStatusLoading,
    forceUploadHintByBrowser,
    refreshing,
    creating,
    cloning,
    launchingBrowserId,
    isLaunching,
    isStopping,
    isForceUploading,
    stoppingInstanceId,
    batchRunning,
    batchProgress,
    batchFailures,
    batchFailureKind,
    precheckingBrowserId,
    forceUploadingBrowserId,
    error,
    errorTraceId,
    errorCode,
    errorRetry,
    retryLastError,
    clearActionError,
    lockHeldBrowserId,
    takeoverStatus,
    activeTakeover,
    takeoverHolderStale,
    takeoverHolderChanged,
    takeoverError,
    syncConflict,
    resolvingConflict,
    requestTakeover,
    forceTakeover,
    resetTakeover,
    resetOnLogout,
    beginSession,
    beginLogout,
    cancelLogout,
    isSkippingSync,
    decideTakeover,
    resolveSyncConflict,
    dismissSyncConflict,
    forkLaunch,
    refresh,
    refreshInstances,
    createBrowser,
    cloneBrowser,
    transferBrowser,
    listBrowserShares,
    shareBrowser,
    unshareBrowser,
    listBrowserExtensions,
    uploadBrowserExtension,
    deleteBrowserExtension,
    listProxyProfiles,
    getProxyProfile,
    createProxyProfile,
    updateProxyProfile,
    deleteProxyProfile,
    testProxyProfile,
    messageAdmin,
    launchBrowser,
    batchStart,
    batchStop,
    retryFailedBatch,
    precheckBrowserSession,
    forceUploadBrowser,
    stopInstance,
    loadSyncStatus,
    loadForceUploadHint,
    shouldShowForceUpload,
    formatForceUploadTitle,
    formatSyncStatusSummary,
    formatSyncFailure,
    instanceForBrowser,
    instanceStatusLabel,
    isSyncing,
  }
})
