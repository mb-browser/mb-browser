import { SessionExpiredError, type SessionRefreshController } from '../auth/session-refresh.js'
import { currentRetryDelays, fetchWithRetry, sleep } from '../net/retry.js'

// `@mb-browser/core/api` 子路径的使用方（Admin）也需要调整重试序列
export { configureNetworkRetry } from '../net/retry.js'
import { getTraceId } from '../diagnostics/trace-store.js'
import type {
  AdminLockView,
  BrowserExtensionSummary,
  BrowserProxyProfileResponse,
  ProxyCredentialsReadPurpose,
  ProxyProfileInput,
  ProxyProfileDetail,
  ProxyProfileGrant,
  ProxyProfileGrantResult,
  ProxyProfileSummary,
  ProxyProfileUpdateInput,
  ExtensionDownloadCredentialsResponse,
  ExtensionUploadCredentialsResponse,
  TakeoverForceInput,
  TakeoverLatestResult,
  AdminMessage,
  AdminMessageInput,
  AdminMessageReplyInput,
  AdminMessageStatus,
  AdminMessageUpdateInput,
  UserInboxMessage,
  AdminAuditEntry,
  AdminAuditSource,
  BrowserAccessAuditEntry,
  BrowserOwnerUpdateInput,
  BrowserShareInput,
  BrowserShareResult,
  BrowserShareSummary,
  PackageLicenseCreateInput,
  PackageLicenseCreateResponse,
  PackageLicenseAbandonResponse,
  PackageLicenseActivationSummary,
  PackageLicenseLaunchSummary,
  PackageLicenseResetMachineInput,
  PackageLicenseRevokeInput,
  PackageLicenseSummary,
  BrowserTransferInput,
  BrowserTransferResult,
} from '@mb-browser/shared'
import {
  API_ROUTES,
  type ApiError,
  type ClientConfig,
  type StorageTargetInput,
  type StorageTargetPublic,
  type AdminMetrics,
  type AppLogListQuery,
  type AppLogListResponse,
  type AppLogArchiveItem,
  type AppLogArchiveRunResult,
  type AuthSettings,
  type AuthSettingsInput,
  type SnapshotSettings,
  type SnapshotSettingsInput,
  type AdminUserInput,
  type AdminUserPublic,
  type AdminUserUpdateInput,
  type ChangePasswordInput,
  type CurrentUserResponse,
  type CreateBrowserInput,
  type DesktopCrashReport,
  type HeartbeatInput,
  type Instance,
  type Browser,
  type BrowserConfigPublic,
  type BrowserConfigAuditEntry,
  type GeoLookupTemplate,
  type GeoLookupTemplateInput,
  type GeoLookupTemplateUpdateInput,
  type BrowserLaunchSecrets,
  type BrowserMetadataAuditEntry,
  type BrowserMetadataPublic,
  type BrowserTagDefinition,
  type BrowserTagDefinitionInput,
  type BrowserTagDefinitionUpdateInput,
  type BrowserTagSummary,
  type BrowserGroup,
  type BrowserGroupInput,
  type BrowserGroupSummary,
  type BrowserListFilters,
  type BrowserBatchRequest,
  type BrowserBatchResponse,
  type BrowserGroupUpdateInput,
  type BrowserDataObjectName,
  type UploadableObjectName,
  type BrowserManifest,
  type BrowserSnapshot,
  type BrowserSyncHead,
  type BrowserSyncStatus,
  type BrowserSyncVersion,
  type StorageCredentialsResponse,
  type SyncCompleteInput,
  type SyncCompleteResult,
  type SyncFailureReport,
  type SyncFailureReportResult,
  type SyncLock,
  type SyncLockAcquireInput,
  type TakeoverCreateInput,
  type TakeoverDecisionInput,
  type TakeoverRequest,
  type PublicHealthResponse,
  type SetupStatusResponse,
  type SyncLockReleaseInput,
  type UpdateBrowserConfigInput,
  type UpdateBrowserMetadataInput,
  type UpdateBrowserInput,
  type BrowserCloneInput,
  type ClientLogUploadListResponse,
  type ClientLogUploadResponse,
  type UserPreferences,
} from '@mb-browser/shared'
import { normalizeClientConfig, normalizeUploadMode } from './legacy-compat.js'

/** 单次请求的重试声明；缺省时 GET/HEAD 重试、其余不重试。 */
interface RequestRetryOptions {
  retry?: boolean
  signal?: AbortSignal
  onRetry?: (attempt: number) => void
}

const IDEMPOTENT: RequestRetryOptions = { retry: true }

function isSafeMethod(method: string | undefined): boolean {
  const m = (method ?? 'GET').toUpperCase()
  return m === 'GET' || m === 'HEAD'
}

/** 日志用：只保留路径，去掉 host 与查询串。 */
function retryTarget(urlOrPath: string, baseUrl?: string): string {
  const path = baseUrl && urlOrPath.startsWith(baseUrl) ? urlOrPath.slice(baseUrl.length) : urlOrPath
  return path.split('?')[0]!
}

export interface ApiClientOptions {
  baseUrl: string
  token?: string
  sessionRefresh?: SessionRefreshController
}

/**
 * 带 HTTP 状态与错误码的 API 错误。
 * message 保持 `API <status>: <text>` 兼容既有 UI 与日志；code 用于结构化分支
 * （sync_conflict / lock_held / lock_lost 等）。
 */
export class ApiHttpError extends Error {
  readonly status: number
  readonly code?: string
  readonly rawMessage: string
  readonly body: unknown
  readonly traceId?: string

  constructor(status: number, message: string, code?: string, body?: unknown, traceId?: string) {
    super(`API ${status}: ${message}`)
    this.name = 'ApiHttpError'
    this.status = status
    this.rawMessage = message
    this.code = code
    this.body = body
    this.traceId = traceId
  }
}

export class ApiClient {
  private baseUrl: string
  private token?: string
  private sessionRefresh?: SessionRefreshController

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.token = options.token
    this.sessionRefresh = options.sessionRefresh
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl.replace(/\/$/, '')
  }

  getBaseUrl(): string {
    return this.baseUrl
  }

  setToken(token: string | undefined): void {
    this.token = token
  }

  private async ensureAccessToken(): Promise<void> {
    if (!this.sessionRefresh)
      return
    const token = await this.sessionRefresh.ensureAccessToken()
    if (token)
      this.token = token
  }

  private headers(contentType?: string, instanceId?: string): HeadersInit {
    const headers: Record<string, string> = {}
    if (contentType)
      headers['Content-Type'] = contentType
    if (this.token)
      headers.Authorization = `Bearer ${this.token}`
    if (instanceId)
      headers['X-Instance-Id'] = instanceId
    return headers
  }

  /** 所有 HTTP 出口统一带当前 traceId；无 trace 上下文时保持原样。 */
  private withTraceHeaders(init?: HeadersInit): Headers {
    const headers = new Headers(init)
    const traceId = getTraceId()
    if (traceId)
      headers.set('X-Request-Id', traceId)
    return headers
  }

  /** 统一把非 2xx 响应转成 ApiHttpError（保留服务端 error/code）。 */
  private async buildHttpError(res: Response, fallbackMessage?: string): Promise<ApiHttpError> {
    let message = fallbackMessage ?? res.statusText
    let code: string | undefined
    let body: unknown
    let bodyTraceId: string | undefined
    try {
      body = await res.json() as ApiError
      const parsed = body as ApiError
      message = parsed.error ?? message
      code = parsed.code
      bodyTraceId = parsed.traceId
    }
    catch {
      // 响应体不是 JSON 时保留 HTTP 文案
    }
    const traceId = res.headers?.get('X-Request-Id') ?? bodyTraceId
    return new ApiHttpError(res.status, message, code, body, traceId ?? undefined)
  }

  /**
   * 绕过 request() 直接 fetch 的调用（二进制上传下载、需要区分 404 的读取）也要按同一规则处理 401：
   * 只清这次请求实际用的 token 对应的会话，并抛 SessionExpiredError。否则被撤销的 token 会一直留在盘上，
   * 而 Desktop 的「会话过期登出」见盘上有 token 会以为它属于一次新的登录而保留。
   */
  private async authedFetch(url: string, init?: RequestInit, retry?: RequestRetryOptions): Promise<Response> {
    const usedToken = this.token
    const res = await fetchWithRetry(url, init, {
      retry: retry?.retry ?? isSafeMethod(init?.method),
      target: retryTarget(url, this.baseUrl),
      signal: retry?.signal,
      onRetry: retry?.onRetry,
    })
    if (res.status === 401) {
      const error = await this.buildHttpError(res)
      this.sessionRefresh?.clearLocalSession(usedToken)
      throw new SessionExpiredError(error.rawMessage || 'Session expired. Please sign in again.')
    }
    return res
  }

  private async request<T>(path: string, init?: RequestInit, retry?: RequestRetryOptions): Promise<T> {
    await this.ensureAccessToken()
    const headers = this.withTraceHeaders(this.headers())
    if (init?.headers) {
      const extra = new Headers(init.headers)
      extra.forEach((value, key) => headers.set(key, value))
    }

    // 记下这次请求实际带出去的 token，401 时只清它对应的会话
    const usedToken = this.token
    // GET 默认重试临时故障；写请求只有调用方声明幂等时才重试
    const res = await fetchWithRetry(`${this.baseUrl}${path}`, { ...init, headers }, {
      retry: retry?.retry ?? isSafeMethod(init?.method),
      target: retryTarget(path),
      signal: retry?.signal,
      onRetry: retry?.onRetry,
    })
    if (!res.ok) {
      const error = await this.buildHttpError(res)
      if (res.status === 401) {
        this.sessionRefresh?.clearLocalSession(usedToken)
        throw new SessionExpiredError(error.rawMessage || 'Session expired. Please sign in again.')
      }
      throw error
    }
    if (res.status === 204)
      return undefined as T
    return res.json() as Promise<T>
  }

  listBrowsers(filters?: BrowserListFilters): Promise<Browser[]> {
    const params = new URLSearchParams()
    if (filters?.groupId)
      params.set('groupId', filters.groupId)
    if (filters?.tagId)
      params.set('tagId', filters.tagId)
    if (filters?.ungrouped)
      params.set('ungrouped', '1')
    if (filters?.scope)
      params.set('scope', filters.scope)
    const query = params.toString()
    const path = query ? `${API_ROUTES.browsers.list}?${query}` : API_ROUTES.browsers.list
    return this.request(path)
  }

  createBrowser(input: CreateBrowserInput): Promise<Browser> {
    return this.request(API_ROUTES.browsers.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getBrowser(id: string): Promise<Browser> {
    return this.request(API_ROUTES.browsers.get(id))
  }

  updateBrowser(id: string, input: UpdateBrowserInput): Promise<Browser> {
    return this.request(API_ROUTES.browsers.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  deleteBrowser(id: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.browsers.delete(id), { method: 'DELETE' })
  }

  /** Admin：分配 / 收回归属（null = 共享池）。 */
  updateBrowserOwner(browserId: string, input: BrowserOwnerUpdateInput): Promise<{
    ok: true
    ownerUserId: string | null
    ownerUsername: string | null
  }> {
    return this.request(API_ROUTES.admin.browserOwner(browserId), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** Owner / Admin：按完整登录账号转交。 */
  transferBrowser(browserId: string, input: BrowserTransferInput): Promise<BrowserTransferResult> {
    return this.request(API_ROUTES.browsers.transfer(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** Owner / Admin：分享列表。 */
  listBrowserShares(browserId: string): Promise<BrowserShareSummary[]> {
    return this.request(API_ROUTES.browsers.shares(browserId))
  }

  /** Owner / Admin：按完整登录账号分享（使用级）。 */
  shareBrowser(browserId: string, input: BrowserShareInput): Promise<BrowserShareResult> {
    return this.request(API_ROUTES.browsers.shares(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** Owner / Admin：取消分享。 */
  unshareBrowser(browserId: string, userId: string): Promise<{ ok: boolean, removed: boolean }> {
    return this.request(API_ROUTES.browsers.share(browserId, userId), { method: 'DELETE' })
  }

  /** 给 Admin 留言（共享池/分享所得/自有 Browser 均可）。 */
  messageAdmin(browserId: string, input: AdminMessageInput): Promise<AdminMessage> {
    return this.request(API_ROUTES.browsers.messages(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** Admin：留言收件箱。 */
  listAdminMessages(status?: AdminMessageStatus, limit = 50): Promise<AdminMessage[]> {
    const params = new URLSearchParams()
    if (status)
      params.set('status', status)
    if (limit !== 50)
      params.set('limit', String(limit))
    const query = params.toString()
    return this.request(`${API_ROUTES.admin.messages.list}${query ? `?${query}` : ''}`)
  }

  /** Admin：标记留言已读 / 已解决。 */
  updateAdminMessage(id: string, input: AdminMessageUpdateInput): Promise<AdminMessage> {
    return this.request(API_ROUTES.admin.messages.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** Admin：回复用户留言。 */
  replyAdminMessage(id: string, input: AdminMessageReplyInput): Promise<AdminMessage> {
    return this.request(API_ROUTES.admin.messages.reply(id), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** 当前用户收件箱。 */
  getMyInbox(limit = 50): Promise<UserInboxMessage[]> {
    const query = limit === 50 ? '' : `?limit=${limit}`
    return this.request(`${API_ROUTES.me.inbox}${query}`)
  }

  async getMyInboxUnreadCount(): Promise<number> {
    const result = await this.request<{ count: number }>(API_ROUTES.me.inboxUnreadCount)
    return result.count
  }

  markMyInboxRead(): Promise<{ ok: boolean, updated: number }> {
    return this.request(API_ROUTES.me.inboxReadAll, { method: 'POST' })
  }

  /** Owner / Admin：某个 Browser 的归属操作日志。 */
  listBrowserAccessAudit(browserId: string, limit = 50): Promise<BrowserAccessAuditEntry[]> {
    const query = limit === 50 ? '' : `?limit=${limit}`
    return this.request(`${API_ROUTES.browsers.accessAudit(browserId)}${query}`)
  }

  /** Admin：全局归属 / 元数据 / 配置操作日志。 */
  listAdminAudit(
    options: { source?: AdminAuditSource | 'all', action?: string, browserId?: string, limit?: number } = {},
  ): Promise<AdminAuditEntry[]> {
    const params = new URLSearchParams()
    if (options.source && options.source !== 'all')
      params.set('source', options.source)
    if (options.action)
      params.set('action', options.action)
    if (options.browserId)
      params.set('browserId', options.browserId)
    if (options.limit && options.limit !== 100)
      params.set('limit', String(options.limit))
    const query = params.toString()
    return this.request(`${API_ROUTES.admin.audit}${query ? `?${query}` : ''}`)
  }

  batchBrowsers(input: BrowserBatchRequest): Promise<BrowserBatchResponse> {
    return this.request(API_ROUTES.browsers.batch, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  batchAdminBrowsers(input: BrowserBatchRequest): Promise<BrowserBatchResponse> {
    return this.request(API_ROUTES.admin.browsersBatch, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  listInstances(): Promise<Instance[]> {
    return this.request(API_ROUTES.instances.list)
  }

  heartbeat(input: HeartbeatInput): Promise<Instance> {
    // 周期性的 running 心跳不重试——下个周期自然再报；重试中的旧 running 还可能晚于 stopped 到达、把实例改回在线。
    // 最后一次 stopped 心跳之后不会再有心跳，值得重试。
    return this.request(API_ROUTES.instances.heartbeat, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    }, { retry: input.status === 'stopped' })
  }

  acquireLock(input: SyncLockAcquireInput): Promise<{ ok: boolean, lock: SyncLock }> {
    // 同一实例重复抢锁被服务端允许，可以重试；续期不在这里重试——SyncLockKeeper 会在下个周期再续
    return this.request(API_ROUTES.sync.lockAcquire, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    }, { retry: input.renewOnly !== true })
  }

  /** 仅续期：锁已不属本实例时抛 ApiHttpError(code='lock_lost')，不会抢占。 */
  renewLock(browserId: string, instanceId: string, ttlSeconds?: number): Promise<{ ok: boolean, lock: SyncLock }> {
    return this.acquireLock({ browserId, instanceId, ttlSeconds, renewOnly: true })
  }

  releaseLock(input: SyncLockReleaseInput): Promise<{ ok: boolean, released: boolean }> {
    return this.request(API_ROUTES.sync.lockRelease, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    }, IDEMPOTENT)
  }

  getLockStatus(browserId: string): Promise<{ locked: boolean, lock?: SyncLock }> {
    return this.request(API_ROUTES.sync.lockStatus(browserId))
  }

  // ===== 接管握手=====

  createTakeover(input: TakeoverCreateInput): Promise<{ ok: boolean, request: TakeoverRequest }> {
    return this.request(API_ROUTES.browsers.takeoverCreate(input.browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** A 端（锁持有者）轮询发给自己的未决请求 */
  getPendingTakeoverForHolder(browserId: string, instanceId: string): Promise<{ request: TakeoverRequest | null }> {
    return this.request(`${API_ROUTES.browsers.takeoverPending(browserId)}?instanceId=${encodeURIComponent(instanceId)}`)
  }

  /** B 端（发起方）轮询自己请求的结果；holderStale 决定是否展示「强制接管」 */
  getLatestTakeoverForRequester(browserId: string, fromInstanceId: string): Promise<TakeoverLatestResult> {
    return this.request(`${API_ROUTES.browsers.takeoverLatest(browserId)}?fromInstanceId=${encodeURIComponent(fromInstanceId)}`)
  }

  decideTakeover(browserId: string, requestId: string, input: TakeoverDecisionInput): Promise<{ ok: boolean, request: TakeoverRequest }> {
    return this.request(API_ROUTES.browsers.takeoverDecision(browserId, requestId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** 强制接管：仅锁持有者 stale 或 Admin 时服务端接受 */
  forceTakeover(browserId: string, requestId: string, input: TakeoverForceInput): Promise<{ ok: boolean, request: TakeoverRequest }> {
    return this.request(API_ROUTES.browsers.takeoverForce(browserId, requestId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getClientConfig(): Promise<ClientConfig> {
    return this.request<ClientConfig>(API_ROUTES.client.config).then(normalizeClientConfig)
  }

  reportCrash(report: DesktopCrashReport): Promise<{ ok: boolean, deduped?: boolean }> {
    return this.request(API_ROUTES.client.crash, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(report),
    })
  }

  /** 用户同意后上传诊断 zip；multipart 不能用 JSON request()。 */
  async uploadDiagnostics(
    file: Uint8Array,
    meta: Record<string, string>,
  ): Promise<ClientLogUploadResponse> {
    await this.ensureAccessToken()
    const form = new FormData()
    form.set('file', new Blob([new Uint8Array(file)], { type: 'application/zip' }), 'diagnostics.zip')
    for (const [key, value] of Object.entries(meta))
      form.set(key, value)

    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.client.logs}`, {
      method: 'POST',
      headers: this.withTraceHeaders(this.headers()),
      body: form,
    })
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to upload diagnostics')
    return res.json() as Promise<ClientLogUploadResponse>
  }

  getUserPreferences(): Promise<{ preferences: Required<UserPreferences> }> {
    return this.request(API_ROUTES.me.preferences)
  }

  patchUserPreferences(
    patch: UserPreferences,
  ): Promise<{ preferences: Required<UserPreferences> }> {
    return this.request(API_ROUTES.me.preferences, {
      method: 'PATCH',
      headers: this.headers('application/json'),
      body: JSON.stringify({ preferences: patch }),
    })
  }

  async getPublicHealth(): Promise<PublicHealthResponse> {
    const res = await fetch(`${this.baseUrl}${API_ROUTES.health}`, {
      headers: this.withTraceHeaders(),
    })
    if (!res.ok)
      throw new Error(`API ${res.status}: ${res.statusText}`)
    return res.json() as Promise<PublicHealthResponse>
  }

  getSetupStatus(): Promise<SetupStatusResponse> {
    return this.request(API_ROUTES.setup.status)
  }

  listUsers(): Promise<AdminUserPublic[]> {
    return this.request(API_ROUTES.admin.users.list)
  }

  createUser(input: AdminUserInput): Promise<AdminUserPublic> {
    return this.request(API_ROUTES.admin.users.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getUser(id: string): Promise<AdminUserPublic> {
    return this.request(API_ROUTES.admin.users.get(id))
  }

  updateUser(id: string, input: AdminUserUpdateInput): Promise<AdminUserPublic> {
    return this.request(API_ROUTES.admin.users.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  deleteUser(id: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.users.delete(id), { method: 'DELETE' })
  }

  /**
   * 撤销服务端当前会话（凭 access token）。不走 request()：
   * 401 说明会话本就失效，视为成功；不触发 refresh 失败后的本地清理链路。
   * 调用方（Desktop / Admin / CLI 登出）失败也要继续本地清理。
   */
  async logout(): Promise<void> {
    await this.ensureAccessToken().catch(() => {})
    if (!this.token)
      return
    const res = await fetch(`${this.baseUrl}${API_ROUTES.auth.logout}`, {
      method: 'POST',
      headers: this.withTraceHeaders(this.headers()),
    })
    if (!res.ok && res.status !== 401)
      throw await this.buildHttpError(res)
  }

  /** 当前登录用户资料；走 request()，与其他已登录请求一样先续期、401 清会话。 */
  getMe(): Promise<CurrentUserResponse> {
    return this.request(API_ROUTES.auth.me)
  }

  changePassword(input: ChangePasswordInput): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.auth.changePassword, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getAuthSettings(): Promise<AuthSettings> {
    return this.request(API_ROUTES.admin.settings.auth)
  }

  updateAuthSettings(input: AuthSettingsInput): Promise<AuthSettings> {
    return this.request(API_ROUTES.admin.settings.auth, {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getSnapshotSettings(): Promise<SnapshotSettings> {
    return this.request(API_ROUTES.admin.settings.snapshot)
  }

  updateSnapshotSettings(input: SnapshotSettingsInput): Promise<SnapshotSettings> {
    return this.request(API_ROUTES.admin.settings.snapshot, {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getD1BackupStatus(): Promise<{ lastAt: string | null, lastOk: boolean | null }> {
    return this.request(API_ROUTES.admin.ops.d1BackupStatus)
  }

  runD1Backup(): Promise<{ ok: boolean, prefix: string, tables: string[], rowCounts: Record<string, number>, error?: string }> {
    return this.request(API_ROUTES.admin.ops.d1Backup, { method: 'POST' })
  }

  getAdminMetrics(): Promise<AdminMetrics> {
    return this.request(API_ROUTES.admin.metrics)
  }

  listAdminLogs(query?: AppLogListQuery): Promise<AppLogListResponse> {
    const params = new URLSearchParams()
    if (query?.level)
      params.set('level', query.level)
    if (query?.event)
      params.set('event', query.event)
    if (query?.traceId)
      params.set('traceId', query.traceId)
    if (query?.userId)
      params.set('userId', query.userId)
    if (query?.browserId)
      params.set('browserId', query.browserId)
    if (query?.q)
      params.set('q', query.q)
    if (query?.from)
      params.set('from', query.from)
    if (query?.to)
      params.set('to', query.to)
    if (query?.limit != null)
      params.set('limit', String(query.limit))
    if (query?.beforeTs)
      params.set('beforeTs', query.beforeTs)
    if (query?.beforeId)
      params.set('beforeId', query.beforeId)
    const qs = params.toString()
    const path = qs ? `${API_ROUTES.admin.logs.list}?${qs}` : API_ROUTES.admin.logs.list
    return this.request(path)
  }

  listAdminClientLogs(): Promise<ClientLogUploadListResponse> {
    return this.request(API_ROUTES.admin.clientLogs.list)
  }

  async downloadAdminClientLog(key: string): Promise<ArrayBuffer> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.admin.clientLogs.download(key)}`, {
      headers: this.withTraceHeaders(this.headers()),
    })
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to download diagnostics bundle')
    return res.arrayBuffer()
  }

  listAdminLogArchives(): Promise<{ items: AppLogArchiveItem[] }> {
    return this.request(API_ROUTES.admin.logs.archives)
  }

  runAdminLogArchive(): Promise<AppLogArchiveRunResult> {
    return this.request(API_ROUTES.admin.logs.archivesRun, { method: 'POST' })
  }

  async downloadAdminLogArchive(yyyyMm: string): Promise<ArrayBuffer> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.admin.logs.archive(yyyyMm)}`, {
      headers: this.withTraceHeaders(this.headers()),
    })
    if (!res.ok)
      throw new Error(`API ${res.status}: failed to download log archive`)
    return res.arrayBuffer()
  }

  listStorageTargets(): Promise<StorageTargetPublic[]> {
    return this.request(API_ROUTES.admin.storageTargets.list)
  }

  createStorageTarget(input: StorageTargetInput): Promise<StorageTargetPublic> {
    return this.request(API_ROUTES.admin.storageTargets.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  getStorageTarget(id: string): Promise<StorageTargetPublic> {
    return this.request(API_ROUTES.admin.storageTargets.get(id))
  }

  updateStorageTarget(id: string, input: Partial<StorageTargetInput>): Promise<StorageTargetPublic> {
    return this.request(API_ROUTES.admin.storageTargets.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  deleteStorageTarget(id: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.storageTargets.delete(id), { method: 'DELETE' })
  }

  listAdminGeoLookupTemplates(): Promise<GeoLookupTemplate[]> {
    return this.request(API_ROUTES.admin.geoLookupTemplates.list)
  }

  createAdminGeoLookupTemplate(input: GeoLookupTemplateInput): Promise<GeoLookupTemplate> {
    return this.request(API_ROUTES.admin.geoLookupTemplates.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  updateAdminGeoLookupTemplate(
    id: string,
    input: GeoLookupTemplateUpdateInput,
  ): Promise<GeoLookupTemplate> {
    return this.request(API_ROUTES.admin.geoLookupTemplates.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  deleteAdminGeoLookupTemplate(id: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.geoLookupTemplates.delete(id), { method: 'DELETE' })
  }

  requestUploadCredentials(
    browserId: string,
    objects: UploadableObjectName[],
    instanceId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<StorageCredentialsResponse> {
    return this.request<StorageCredentialsResponse>(API_ROUTES.browserData.uploadCredentials(browserId), {
      method: 'POST',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify({ objects }),
    }, { retry: true, signal: options?.signal }).then(normalizeUploadMode)
  }

  requestDownloadCredentials(
    browserId: string,
    objects: BrowserDataObjectName[],
    instanceId?: string,
  ): Promise<StorageCredentialsResponse> {
    return this.request<StorageCredentialsResponse>(API_ROUTES.browserData.downloadCredentials(browserId), {
      method: 'POST',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify({ objects }),
    }, IDEMPOTENT).then(normalizeUploadMode)
  }

  syncComplete(
    browserId: string,
    input: SyncCompleteInput,
    instanceId?: string,
  ): Promise<SyncCompleteResult> {
    return this.request(API_ROUTES.browserData.syncComplete(browserId), {
      method: 'POST',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify(input),
    }, IDEMPOTENT)
  }

  // ===== ADR-020：Browser 扩展 =====

  /** ADR-021 / 代理档案列表（脱敏视图）。Admin 得到全部，其他用户只得到分配给自己的。 */
  listProxyProfiles(): Promise<ProxyProfileSummary[]> {
    return this.request<ProxyProfileSummary[]>(API_ROUTES.proxyProfiles.list)
  }

  /** ADR-021：Admin 读取完整档案配置（含密钥；仅 admin 接口）。 */
  getProxyProfile(id: string): Promise<ProxyProfileDetail> {
    return this.request<ProxyProfileDetail>(API_ROUTES.proxyProfiles.item(id))
  }

  /** ADR-021：新建代理档案（仅 Admin）。 */
  createProxyProfile(input: ProxyProfileInput): Promise<ProxyProfileSummary> {
    return this.request<ProxyProfileSummary>(API_ROUTES.proxyProfiles.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** ADR-021：更新代理档案（仅 Admin）。 */
  updateProxyProfile(id: string, input: ProxyProfileUpdateInput): Promise<ProxyProfileSummary> {
    return this.request<ProxyProfileSummary>(API_ROUTES.proxyProfiles.item(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** ADR-021：删除代理档案（仅 Admin；绑定的 Browser 自动解绑）。 */
  deleteProxyProfile(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(API_ROUTES.proxyProfiles.item(id), {
      method: 'DELETE',
      headers: this.headers('application/json'),
    })
  }

  /** 某代理档案的分配名单（仅 Admin）。 */
  listProxyProfileGrants(profileId: string): Promise<ProxyProfileGrant[]> {
    return this.request<ProxyProfileGrant[]>(API_ROUTES.proxyProfiles.grants(profileId))
  }

  /** 把代理档案分配给用户（仅 Admin；幂等）。 */
  grantProxyProfile(profileId: string, userId: string): Promise<ProxyProfileGrantResult> {
    return this.request<ProxyProfileGrantResult>(API_ROUTES.proxyProfiles.grant(profileId, userId), {
      method: 'PUT',
      headers: this.headers('application/json'),
    })
  }

  /** 撤销分配（仅 Admin）。已绑定该档案的 Browser 不受影响。 */
  revokeProxyProfileGrant(profileId: string, userId: string): Promise<{ ok: boolean, removed: boolean }> {
    return this.request<{ ok: boolean, removed: boolean }>(API_ROUTES.proxyProfiles.grant(profileId, userId), {
      method: 'DELETE',
      headers: this.headers('application/json'),
    })
  }

  /** ADR-021：读取 Browser 绑定的代理档案（含密钥）；404 → null。 */
  /** `purpose` 只进服务端审计（启动 / 测试），默认 launch。 */
  async getBrowserProxyProfile(
    browserId: string,
    options: { purpose?: ProxyCredentialsReadPurpose } = {},
  ): Promise<BrowserProxyProfileResponse | null> {
    const route = API_ROUTES.browsers.proxyProfile(browserId)
    const path = options.purpose && options.purpose !== 'launch' ? `${route}?purpose=${options.purpose}` : route
    try {
      return await this.request<BrowserProxyProfileResponse>(path)
    }
    catch (err) {
      if (err instanceof ApiHttpError && err.status === 404)
        return null
      throw err
    }
  }

  listBrowserExtensions(browserId: string): Promise<BrowserExtensionSummary[]> {
    return this.request<{ extensions: BrowserExtensionSummary[] }>(
      API_ROUTES.browsers.extensions(browserId),
    ).then(r => r.extensions)
  }

  requestExtensionUploadCredentials(
    browserId: string,
    originalSha256: string,
    sizeBytes: number,
  ): Promise<ExtensionUploadCredentialsResponse> {
    return this.request<ExtensionUploadCredentialsResponse>(API_ROUTES.browsers.extensionUploadCredentials(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify({ originalSha256, sizeBytes }),
    }).then(normalizeUploadMode)
  }

  /** proxy 模式的 staging 字节上传（direct 模式不走这里）。 */
  async uploadExtensionStaging(
    browserId: string,
    originalSha256: string,
    bytes: Uint8Array,
  ): Promise<{ ok: boolean }> {
    await this.ensureAccessToken()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browsers.extensionStaging(browserId, originalSha256)}`, {
      method: 'PUT',
      headers: this.withTraceHeaders(this.headers('application/zip')),
      body: new Blob([copy], { type: 'application/zip' }),
    }, IDEMPOTENT)
    if (!res.ok)
      throw await this.buildHttpError(res)
    return res.json()
  }

  commitBrowserExtension(
    browserId: string,
    originalSha256: string,
  ): Promise<{ extension: BrowserExtensionSummary, deduplicated?: boolean }> {
    return this.request(API_ROUTES.browsers.extensionCommit(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify({ originalSha256 }),
    })
  }

  requestExtensionDownloadCredentials(
    browserId: string,
    sha256s: string[],
  ): Promise<ExtensionDownloadCredentialsResponse> {
    return this.request<ExtensionDownloadCredentialsResponse>(API_ROUTES.browsers.extensionDownloadCredentials(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify({ sha256s }),
    }, IDEMPOTENT).then(normalizeUploadMode)
  }

  async downloadExtensionContent(browserId: string, sha256: string): Promise<ArrayBuffer | null> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browsers.extensionContent(browserId, sha256)}`, {
      headers: this.withTraceHeaders(this.headers()),
    })
    if (res.status === 404)
      return null
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to download extension package')
    return res.arrayBuffer()
  }

  deleteBrowserExtension(
    browserId: string,
    extensionId: string,
  ): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.browsers.extensionItem(browserId, extensionId), {
      method: 'DELETE',
    })
  }

  async downloadStorageState(browserId: string, instanceId?: string): Promise<unknown | null> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.storageState(browserId)}`, {
      headers: this.withTraceHeaders(this.headers(undefined, instanceId)),
    })
    if (res.status === 404)
      return null
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to download storage state')
    return res.json()
  }

  uploadStorageState(browserId: string, data: unknown, instanceId?: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.browserData.storageState(browserId), {
      method: 'PUT',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify(data),
    }, IDEMPOTENT)
  }

  /** storage-state 随版本暂存，push 成功后由服务端提升为正式对象。 */
  uploadStorageStateStaging(
    browserId: string,
    versionId: string,
    data: unknown,
    instanceId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.browserData.syncStorageStateStaging(browserId, versionId), {
      method: 'PUT',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify(data),
    }, { retry: true, signal: options?.signal })
  }

  async getManifest(browserId: string, instanceId?: string): Promise<BrowserManifest | null> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.manifest(browserId)}`, {
      headers: this.withTraceHeaders(this.headers(undefined, instanceId)),
    })
    if (res.status === 404)
      return null
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to get manifest')
    return res.json() as Promise<BrowserManifest>
  }

  putManifest(browserId: string, manifest: Partial<BrowserManifest>): Promise<BrowserManifest> {
    return this.request(API_ROUTES.browserData.manifest(browserId), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(manifest),
    })
  }

  async downloadBundle(browserId: string, instanceId?: string): Promise<ArrayBuffer | null> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.bundle(browserId)}`, {
      headers: this.withTraceHeaders(this.headers(undefined, instanceId)),
    })
    if (res.status === 404)
      return null
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to download bundle')
    return res.arrayBuffer()
  }

  async uploadBundle(
    browserId: string,
    data: ArrayBuffer | Uint8Array | Blob,
    instanceId?: string,
  ): Promise<{ ok: boolean, manifest: BrowserManifest }> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.bundle(browserId)}`, {
      method: 'PUT',
      headers: this.withTraceHeaders({
        ...this.headers('application/gzip', instanceId),
        'Content-Type': 'application/gzip',
      }),
      body: toGzipBlob(data),
    }, IDEMPOTENT)
    if (!res.ok)
      throw await this.buildHttpError(res)
    return res.json() as Promise<{ ok: boolean, manifest: BrowserManifest }>
  }

  /** 全量上传第一阶段，push 成功后服务端把暂存提升为正式 bundle。 */
  async uploadBundleStaging(
    browserId: string,
    versionId: string,
    data: ArrayBuffer | Uint8Array | Blob,
    instanceId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean, size: number }> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.syncBundleStaging(browserId, versionId)}`, {
      method: 'PUT',
      headers: this.withTraceHeaders({
        ...this.headers('application/gzip', instanceId),
        'Content-Type': 'application/gzip',
      }),
      body: toGzipBlob(data),
    }, { retry: true, signal: options?.signal })
    if (!res.ok)
      throw await this.buildHttpError(res)
    return res.json() as Promise<{ ok: boolean, size: number }>
  }

  registerBundle(browserId: string, size: number): Promise<{ ok: boolean, manifest: BrowserManifest }> {
    return this.request(API_ROUTES.browserData.bundle(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify({ size }),
    })
  }

  getSyncStatus(browserId: string): Promise<BrowserSyncStatus> {
    return this.request(API_ROUTES.browserData.syncStatus(browserId))
  }

  async getSyncHead(browserId: string, options?: { signal?: AbortSignal }): Promise<BrowserSyncHead | null> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.syncHead(browserId)}`, {
      headers: this.withTraceHeaders(this.headers()),
    }, { retry: true, signal: options?.signal })
    if (res.status === 404)
      return null
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to get sync head')
    return res.json() as Promise<BrowserSyncHead>
  }

  getSyncVersion(browserId: string, versionId: string): Promise<BrowserSyncVersion> {
    return this.request(API_ROUTES.browserData.syncVersion(browserId, versionId))
  }

  async pushSyncVersion(
    browserId: string,
    version: BrowserSyncVersion,
    instanceId?: string,
    options?: { force?: boolean, signal?: AbortSignal },
  ): Promise<{ ok: boolean, head: BrowserSyncHead }> {
    const path = options?.force
      ? `${API_ROUTES.browserData.syncPush(browserId)}?force=1`
      : API_ROUTES.browserData.syncPush(browserId)
    let retried = false
    try {
      // signal：Stop 改选「跳过同步」后，退避中的 push 不得再发出
      return await this.request(path, {
        method: 'POST',
        headers: this.headers('application/json', instanceId),
        body: JSON.stringify(version),
      }, { retry: true, signal: options?.signal, onRetry: () => { retried = true } })
    }
    catch (err) {
      // 重试过的 push 可能第一次就已生效（或仍在服务端执行）、只是响应丢了，重试得到 Version already exists 等。
      // head 变成本次版本 → 按成功处理；首个请求可能还没写完 head，所以按重试节奏多看几次
      if (!retried || err instanceof SessionExpiredError || options?.signal?.aborted)
        throw err
      const waits = [0, ...currentRetryDelays().slice(0, 2)]
      for (const ms of waits) {
        if (ms > 0)
          await sleep(ms, options?.signal).catch(() => {})
        if (options?.signal?.aborted)
          throw err
        const head = await this.getSyncHead(browserId, { signal: options?.signal }).catch(() => null)
        if (options?.signal?.aborted)
          throw err
        if (head?.version === version.version)
          return { ok: true, head }
      }
      throw err
    }
  }

  reportSyncFailure(
    browserId: string,
    report: SyncFailureReport,
    instanceId?: string,
  ): Promise<SyncFailureReportResult> {
    return this.request(API_ROUTES.browserData.syncFail(browserId), {
      method: 'POST',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify(report),
    }, IDEMPOTENT)
  }

  async uploadSyncObject(
    browserId: string,
    hash: string,
    data: Uint8Array | ArrayBuffer,
    instanceId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean, hash: string }> {
    await this.ensureAccessToken()
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.syncObject(browserId, hash)}`, {
      method: 'PUT',
      headers: this.withTraceHeaders({
        ...this.headers('application/octet-stream', instanceId),
        'Content-Type': 'application/octet-stream',
      }),
      body: new Blob([copy]),
    }, { retry: true, signal: options?.signal })
    if (!res.ok)
      throw await this.buildHttpError(res)
    return res.json() as Promise<{ ok: boolean, hash: string }>
  }

  async downloadSyncObject(browserId: string, hash: string): Promise<ArrayBuffer | null> {
    await this.ensureAccessToken()
    const res = await this.authedFetch(`${this.baseUrl}${API_ROUTES.browserData.syncObject(browserId, hash)}`, {
      headers: this.withTraceHeaders(this.headers()),
    })
    if (res.status === 404)
      return null
    if (!res.ok)
      throw await this.buildHttpError(res, 'failed to download sync object')
    return res.arrayBuffer()
  }

  getBrowserConfig(browserId: string): Promise<BrowserConfigPublic> {
    return this.request(API_ROUTES.browserData.browserConfig(browserId))
  }

  updateBrowserConfig(
    browserId: string,
    input: UpdateBrowserConfigInput,
    instanceId?: string,
  ): Promise<BrowserConfigPublic> {
    return this.request(API_ROUTES.browserData.browserConfig(browserId), {
      method: 'PUT',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify(input),
    })
  }

  listBrowserConfigAudit(browserId: string, limit = 50): Promise<BrowserConfigAuditEntry[]> {
    const query = limit === 50 ? '' : `?limit=${limit}`
    return this.request(`${API_ROUTES.browserData.configAudit(browserId)}${query}`)
  }

  getBrowserLaunchSecrets(browserId: string): Promise<BrowserLaunchSecrets> {
    return this.request(API_ROUTES.browserData.launchSecrets(browserId))
  }

  getDefaultGeoLookupTemplate(): Promise<GeoLookupTemplate> {
    return this.request(API_ROUTES.geoLookupTemplates.default)
  }

  getGeoLookupTemplate(id: string): Promise<GeoLookupTemplate> {
    return this.request(API_ROUTES.geoLookupTemplates.get(id))
  }

  async resolveGeoLookupTemplate(templateId: string | null): Promise<GeoLookupTemplate> {
    if (templateId)
      return this.getGeoLookupTemplate(templateId)
    return this.getDefaultGeoLookupTemplate()
  }

  listBrowserTags(): Promise<BrowserTagSummary[]> {
    return this.request(API_ROUTES.browserTags.list)
  }

  listBrowserGroups(): Promise<BrowserGroupSummary[]> {
    return this.request(API_ROUTES.browserGroups.list)
  }

  listAdminBrowserTags(): Promise<BrowserTagDefinition[]> {
    return this.request(API_ROUTES.admin.browserTags.list)
  }

  createAdminBrowserTag(input: BrowserTagDefinitionInput): Promise<BrowserTagDefinition> {
    return this.request(API_ROUTES.admin.browserTags.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  updateAdminBrowserTag(
    id: string,
    input: BrowserTagDefinitionUpdateInput,
  ): Promise<BrowserTagDefinition> {
    return this.request(API_ROUTES.admin.browserTags.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  deleteAdminBrowserTag(id: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.browserTags.delete(id), { method: 'DELETE' })
  }

  listAdminBrowserGroups(): Promise<BrowserGroup[]> {
    return this.request(API_ROUTES.admin.browserGroups.list)
  }

  createAdminBrowserGroup(input: BrowserGroupInput): Promise<BrowserGroup> {
    return this.request(API_ROUTES.admin.browserGroups.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  updateAdminBrowserGroup(
    id: string,
    input: BrowserGroupUpdateInput,
  ): Promise<BrowserGroup> {
    return this.request(API_ROUTES.admin.browserGroups.update(id), {
      method: 'PUT',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  deleteAdminBrowserGroup(id: string): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.browserGroups.delete(id), { method: 'DELETE' })
  }

  createBrowserPackageLicense(browserId: string, input: PackageLicenseCreateInput): Promise<PackageLicenseCreateResponse> {
    return this.request(API_ROUTES.browsers.packageLicenseCreate(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** 导出失败时撤销刚签发、从未激活的许可。 */
  abandonBrowserPackageLicense(browserId: string, licenseId: string): Promise<PackageLicenseAbandonResponse> {
    return this.request(API_ROUTES.browsers.packageLicenseAbandon(browserId, licenseId), { method: 'POST' })
  }

  async listAdminPackageLicenses(browserId?: string, limit = 100): Promise<PackageLicenseSummary[]> {
    const query = new URLSearchParams()
    if (browserId)
      query.set('browserId', browserId)
    query.set('limit', String(limit))
    const result = await this.request<{ licenses: PackageLicenseSummary[] }>(
      `${API_ROUTES.admin.packageLicenses.list}?${query.toString()}`,
    )
    return result.licenses
  }

  async getAdminPackageLicense(id: string): Promise<PackageLicenseSummary> {
    const result = await this.request<{ license: PackageLicenseSummary }>(
      API_ROUTES.admin.packageLicenses.get(id),
    )
    return result.license
  }

  revokeAdminPackageLicense(
    id: string,
    input: PackageLicenseRevokeInput = {},
  ): Promise<{ ok: boolean, changed: boolean }> {
    return this.request(API_ROUTES.admin.packageLicenses.revoke(id), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  resetAdminPackageLicenseMachine(
    id: string,
    input: PackageLicenseResetMachineInput = {},
  ): Promise<{ ok: boolean, revoked: number }> {
    return this.request(API_ROUTES.admin.packageLicenses.resetMachine(id), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  async listAdminPackageLicenseActivations(id: string): Promise<PackageLicenseActivationSummary[]> {
    const result = await this.request<{ activations: PackageLicenseActivationSummary[] }>(
      API_ROUTES.admin.packageLicenses.activations(id),
    )
    return result.activations
  }

  async listAdminPackageLicenseLaunches(id: string): Promise<PackageLicenseLaunchSummary[]> {
    const result = await this.request<{ launches: PackageLicenseLaunchSummary[] }>(
      API_ROUTES.admin.packageLicenses.launches(id),
    )
    return result.launches
  }

  createAdminPackageLicense(input: PackageLicenseCreateInput): Promise<PackageLicenseCreateResponse> {
    return this.request(API_ROUTES.admin.packageLicenses.create, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  listAdminBrowserSnapshots(browserId: string): Promise<BrowserSnapshot[]> {
    return this.request(API_ROUTES.admin.browserSnapshots.list(browserId))
  }

  createAdminBrowserSnapshot(browserId: string): Promise<BrowserSnapshot> {
    return this.request(API_ROUTES.admin.browserSnapshots.create(browserId), {
      method: 'POST',
      headers: this.headers('application/json'),
    })
  }

  restoreAdminBrowserSnapshot(
    browserId: string,
    snapshotId: string,
  ): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.browserSnapshots.restore(browserId, snapshotId), {
      method: 'POST',
      headers: this.headers('application/json'),
    })
  }

  deleteAdminBrowserSnapshot(
    browserId: string,
    snapshotId: string,
  ): Promise<{ ok: boolean }> {
    return this.request(API_ROUTES.admin.browserSnapshots.delete(browserId, snapshotId), {
      method: 'DELETE',
    })
  }

  cloneBrowser(sourceBrowserId: string, input: BrowserCloneInput = {}): Promise<Browser> {
    return this.request(API_ROUTES.admin.browserClone(sourceBrowserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** 用户 JWT 克隆 —— 共享 Browser 池（可见性与 GET /api/browsers 相同）。 */
  cloneUserBrowser(sourceBrowserId: string, input: BrowserCloneInput = {}): Promise<Browser> {
    return this.request(API_ROUTES.browsers.clone(sourceBrowserId), {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(input),
    })
  }

  /** Admin：当前所有云端锁 + 持有者状态 */
  listAdminLocks(): Promise<{ locks: AdminLockView[] }> {
    return this.request(API_ROUTES.admin.locks)
  }

  /** Admin：强制释放某 Browser 的云端锁（运维后门） */
  forceReleaseLock(browserId: string, reason?: string): Promise<{ ok: boolean, released: boolean, holderInstanceId?: string, holderChanged?: boolean }> {
    return this.request(API_ROUTES.sync.lockForceRelease, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify({ browserId, reason }),
    })
  }

  getBrowserMetadata(browserId: string): Promise<BrowserMetadataPublic> {
    return this.request(API_ROUTES.browserData.metadata(browserId))
  }

  updateBrowserMetadata(
    browserId: string,
    input: UpdateBrowserMetadataInput,
    instanceId?: string,
  ): Promise<BrowserMetadataPublic> {
    return this.request(API_ROUTES.browserData.metadata(browserId), {
      method: 'PUT',
      headers: this.headers('application/json', instanceId),
      body: JSON.stringify(input),
    })
  }

  listBrowserMetadataAudit(browserId: string, limit = 50): Promise<BrowserMetadataAuditEntry[]> {
    const query = limit === 50 ? '' : `?limit=${limit}`
    return this.request(`${API_ROUTES.browserData.metadataAudit(browserId)}${query}`)
  }
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  return new ApiClient(options)
}

/** Blob（含文件后端 Blob）原样交给 fetch 流式发送；字节数组才复制成 Blob。 */
function toGzipBlob(data: ArrayBuffer | Uint8Array | Blob): Blob {
  if (data instanceof Blob)
    return data
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Blob([copy], { type: 'application/gzip' })
}
