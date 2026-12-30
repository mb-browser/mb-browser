import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopServerInfo, ExportBrowserPackageLicenseInput, RendererSettings, RendererSettingsUpdate, RunningInstance, ServerProbeResult } from '@mb-browser/core'
import type {
  AdminMessage,
  AdminMessageInput,
  Browser,
  BrowserExtensionSummary,
  BrowserPackageManifestV1,
  PackageLicenseSummary,
  BrowserShareResult,
  BrowserShareSummary,
  BrowserSyncVersion,
  BrowserTransferResult,
  BrowserConfigAuditEntry,
  BrowserConfigPublic,
  BrowserMetadataAuditEntry,
  BrowserMetadataPublic,
  BrowserTagSummary,
  BrowserGroupSummary,
  OAuthProvider,
  OAuthProvidersResponse,
  ProxyProfileDetail,
  ProxyProfileInput,
  ProxyProfileSummary,
  ProxyProfileTestResult,
  ProxyProfileUpdateInput,
  RuntimeEnvironmentStatus,
  SyncConflictInfo,
  TakeoverLatestResult,
  TakeoverRequest,
  RendererLogPayload,
  UpdateBrowserConfigInput,
  UpdateBrowserMetadataInput,
  UserInboxMessage,
  CurrentUserResponse,
} from '@mb-browser/shared'

export interface AuthSession {
  loggedIn: boolean
  apiBaseUrl: string
  username?: string
  expiresAt?: number
}

export type { DesktopServerInfo, ServerProbeResult }

/** 切换服务器的结果：会话已清空，renderer 回到登录页。 */
export interface ServerSwitchResult {
  session: AuthSession
  server: DesktopServerInfo
}

/** 结构化的 IPC 错误（Electron 直接 throw 会丢失 status/code/conflict）。 */
export interface IpcErrorInfo {
  code: string
  message: string
  status?: number
  conflict?: SyncConflictInfo
  traceId?: string
  /** 导出失败且刚签发的许可未能撤销；需到 Admin 手动吊销。 */
  orphanedLicenseId?: string
  /** `quota_exceeded` 时超出的配额种类（ADR-023 试用账号）。 */
  quota?: 'browsers' | 'storage'
}

/** 有新版本可下载（主进程查 GitHub Releases）。 */
export interface UpdateNotice {
  currentVersion: string
  version: string
}

/** 服务端要求更高的客户端协议（426 client_upgrade_required）。 */
export interface UpgradeRequiredNotice {
  currentVersion: string
  canDownload: boolean
}

export interface NetworkRetryNotice {
  phase: 'retrying' | 'recovered' | 'gave_up'
  attempt: number
  maxAttempts: number
  delayMs?: number
}

export type IpcResult<T> =
  | { ok: true, data: T, traceId?: string }
  | { ok: false, error: IpcErrorInfo, traceId?: string }

export type ExportPackageResult =
  | { canceled: true }
  | {
    canceled: false
    packageRoot: string
    manifest: BrowserPackageManifestV1
    license: PackageLicenseSummary
    warnings: string[]
  }

const api = {
  listBrowsers: () => ipcRenderer.invoke('browsers:list'),
  createBrowser: (name: string) => ipcRenderer.invoke('browsers:create', name),
  deleteBrowser: (browserId: string): Promise<IpcResult<{ ok: boolean }>> =>
    ipcRenderer.invoke('browsers:delete', browserId),
  // ADR-022：导出单个 Browser 为加密包
  exportPackage: (
    browserId: string,
    license: ExportBrowserPackageLicenseInput,
  ): Promise<IpcResult<ExportPackageResult>> =>
    ipcRenderer.invoke('browsers:export-package', { browserId, license }),
  cloneBrowser: (
    sourceId: string,
    name?: string,
    targetPlatform?: 'darwin' | 'win32' | 'linux',
  ): Promise<IpcResult<Browser>> =>
    ipcRenderer.invoke('browsers:clone', { sourceId, name, targetPlatform }),
  transferBrowser: (
    browserId: string,
    username: string,
  ): Promise<IpcResult<BrowserTransferResult>> =>
    ipcRenderer.invoke('browsers:transfer', { browserId, username }),
  listBrowserShares: (browserId: string): Promise<IpcResult<BrowserShareSummary[]>> =>
    ipcRenderer.invoke('browsers:shares', browserId),
  shareBrowser: (
    browserId: string,
    username: string,
  ): Promise<IpcResult<BrowserShareResult>> =>
    ipcRenderer.invoke('browsers:share', { browserId, username }),
  unshareBrowser: (
    browserId: string,
    userId: string,
  ): Promise<IpcResult<{ ok: boolean, removed: boolean }>> =>
    ipcRenderer.invoke('browsers:unshare', { browserId, userId }),
  messageAdmin: (
    browserId: string,
    input: AdminMessageInput,
  ): Promise<IpcResult<AdminMessage>> =>
    ipcRenderer.invoke('browsers:message-admin', { browserId, input }),
  // ADR-020：Browser 扩展
  listBrowserExtensions: (browserId: string): Promise<IpcResult<BrowserExtensionSummary[]>> =>
    ipcRenderer.invoke('browsers:extensions-list', browserId),
  uploadBrowserExtension: (
    browserId: string,
    bytes: ArrayBuffer,
  ): Promise<IpcResult<BrowserExtensionSummary>> =>
    ipcRenderer.invoke('browsers:extensions-upload', { browserId, bytes }),
  deleteBrowserExtension: (
    browserId: string,
    extensionId: string,
  ): Promise<IpcResult<{ ok: boolean }>> =>
    ipcRenderer.invoke('browsers:extensions-delete', { browserId, extensionId }),
  // ADR-021：代理档案列表（团队档案按分配可见 + 自己的私有档案）
  listProxyProfiles: (): Promise<IpcResult<ProxyProfileSummary[]>> =>
    ipcRenderer.invoke('browsers:proxy-profiles-list'),
  // 私有档案增删改（团队档案仍在 Admin 维护；服务端判权限）
  getProxyProfile: (id: string): Promise<IpcResult<ProxyProfileDetail>> =>
    ipcRenderer.invoke('proxy-profiles:get', id),
  createProxyProfile: (input: ProxyProfileInput): Promise<IpcResult<ProxyProfileSummary>> =>
    ipcRenderer.invoke('proxy-profiles:create', input),
  updateProxyProfile: (id: string, input: ProxyProfileUpdateInput): Promise<IpcResult<ProxyProfileSummary>> =>
    ipcRenderer.invoke('proxy-profiles:update', { id, input }),
  deleteProxyProfile: (id: string): Promise<IpcResult<{ ok: boolean }>> =>
    ipcRenderer.invoke('proxy-profiles:delete', id),
  /** 临时起内核、经节点查一次出口；测的是该 Browser 已保存的绑定档案或自定义代理。 */
  testProxyProfile: (browserId: string): Promise<IpcResult<ProxyProfileTestResult>> =>
    ipcRenderer.invoke('browsers:proxy-test', browserId),
  getMyInbox: (limit?: number): Promise<UserInboxMessage[]> =>
    ipcRenderer.invoke('inbox:list', limit),
  getMyInboxUnreadCount: (): Promise<number> =>
    ipcRenderer.invoke('inbox:unread-count'),
  markMyInboxRead: (): Promise<{ ok: boolean, updated: number }> =>
    ipcRenderer.invoke('inbox:read-all'),
  launchBrowser: (browserId: string, options?: {
    skipUploadOnStop?: boolean
    conflictPolicy?: 'abort' | 'use_cloud' | 'use_local'
  }): Promise<IpcResult<RunningInstance>> =>
    ipcRenderer.invoke('browsers:launch', browserId, options),
  precheckBrowserSession: (browserId: string) => ipcRenderer.invoke('browsers:precheck', browserId),
  forceUploadBrowser: (browserId: string): Promise<IpcResult<BrowserSyncVersion>> =>
    ipcRenderer.invoke('browsers:force-upload', browserId),
  getForceUploadHint: (browserId: string) => ipcRenderer.invoke('browsers:force-upload-hint', browserId),
  stopInstance: (instanceId: string, options?: { skipSync?: boolean }): Promise<IpcResult<void>> =>
    ipcRenderer.invoke('browsers:stop', instanceId, options),
  resolveSyncConflict: (payload: {
    browserId: string
    choice: 'cloud' | 'local' | 'fork'
    forkName?: string
  }): Promise<IpcResult<Browser | null>> =>
    ipcRenderer.invoke('browsers:resolve-sync-conflict', payload),
  forkLaunchBrowser: (payload: { browserId: string, name?: string }): Promise<IpcResult<Browser>> =>
    ipcRenderer.invoke('browsers:fork-launch', payload),
  getRunningInstances: () => ipcRenderer.invoke('instances:running'),
  getBrowserSyncStatus: (browserId: string) =>
    ipcRenderer.invoke('browsers:sync-status', browserId),
  getLockStatus: (browserId: string): Promise<{ locked: boolean, lock?: { holderInstanceId: string, acquiredAt: string, expiresAt: string } }> =>
    ipcRenderer.invoke('browsers:lock-status', browserId),
  requestTakeover: (browserId: string): Promise<IpcResult<TakeoverRequest>> =>
    ipcRenderer.invoke('takeover:request', browserId),
  getLatestTakeover: (browserId: string): Promise<IpcResult<TakeoverLatestResult>> =>
    ipcRenderer.invoke('takeover:latest', browserId),
  decideTakeover: (payload: { instanceId: string, requestId: string, decision: 'approved' | 'declined' }): Promise<IpcResult<void>> =>
    ipcRenderer.invoke('takeover:decide', payload),
  forceTakeover: (payload: { browserId: string, requestId: string }): Promise<IpcResult<TakeoverRequest>> =>
    ipcRenderer.invoke('takeover:force', payload),
  notifyTakeoverResult: (payload: {
    outcome: 'approved' | 'declined' | 'expired'
    browserName?: string
  }): Promise<void> => ipcRenderer.invoke('takeover:notify-result', payload),
  onTakeoverIncoming: (
    callback: (payload: { instanceId: string, request: TakeoverRequest }) => void,
  ) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { instanceId: string, request: TakeoverRequest }) =>
      callback(payload)
    ipcRenderer.on('takeover:incoming', listener)
    return () => ipcRenderer.removeListener('takeover:incoming', listener)
  },
  onInboxOpen: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('inbox:open', listener)
    return () => ipcRenderer.removeListener('inbox:open', listener)
  },
  /** 网络临时故障的重试进度（phase: retrying / recovered / gave_up）。 */
  onNetworkRetry: (callback: (notice: NetworkRetryNotice) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, notice: NetworkRetryNotice) => callback(notice)
    ipcRenderer.on('network:retry', listener)
    return () => ipcRenderer.removeListener('network:retry', listener)
  },
  /** 新版本提示：启动后可能已经查到，先取一次，再订阅后续通知。 */
  getUpdateNotice: (): Promise<UpdateNotice | null> => ipcRenderer.invoke('update:get'),
  onUpdateAvailable: (callback: (notice: UpdateNotice) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, notice: UpdateNotice) => callback(notice)
    ipcRenderer.on('update:available', listener)
    return () => ipcRenderer.removeListener('update:available', listener)
  },
  /** 在系统浏览器打开新版本的 Release 页面（地址由主进程保存，renderer 不传 URL）。 */
  openUpdateDownload: (): Promise<void> => ipcRenderer.invoke('update:open'),
  /** 忽略此版本：不比它新的发布不再提示。 */
  dismissUpdate: (): Promise<void> => ipcRenderer.invoke('update:dismiss'),
  /** 服务端要求升级客户端：先取一次（可能已发生），再订阅。 */
  getUpgradeRequired: (): Promise<UpgradeRequiredNotice | null> => ipcRenderer.invoke('update:required-get'),
  /** notice 为 null：切换到了接受当前版本的服务器，撤掉提示。 */
  onUpgradeRequired: (callback: (notice: UpgradeRequiredNotice | null) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, notice: UpgradeRequiredNotice | null) => callback(notice)
    ipcRenderer.on('update:required', listener)
    return () => ipcRenderer.removeListener('update:required', listener)
  },
  /** 在系统浏览器打开最新 Release 页面（仓库由构建配置决定）。 */
  openLatestRelease: (): Promise<void> => ipcRenderer.invoke('update:open-latest'),
  /** 设置页「关于」：版本号。 */
  getAboutInfo: (): Promise<{ version: string }> => ipcRenderer.invoke('about:get'),
  /** 在系统浏览器打开源码仓库 / 版本发布页（只传种类，地址由主进程决定）。 */
  openAboutLink: (link: 'source' | 'releases'): Promise<void> => ipcRenderer.invoke('about:open', link),
  onInboxUnread: (callback: (count: number) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, count: number) => callback(count)
    ipcRenderer.on('inbox:unread', listener)
    return () => ipcRenderer.removeListener('inbox:unread', listener)
  },
  getBrowserConfig: (browserId: string): Promise<BrowserConfigPublic> =>
    ipcRenderer.invoke('browsers:browser-config-get', browserId),
  updateBrowserConfig: (
    browserId: string,
    input: UpdateBrowserConfigInput,
  ): Promise<BrowserConfigPublic> =>
    ipcRenderer.invoke('browsers:browser-config-update', { browserId, input }),
  listBrowserConfigAudit: (
    browserId: string,
    limit?: number,
  ): Promise<BrowserConfigAuditEntry[]> =>
    ipcRenderer.invoke('browsers:config-audit', { browserId, limit }),
  getBrowserMetadata: (browserId: string): Promise<BrowserMetadataPublic> =>
    ipcRenderer.invoke('browsers:metadata-get', browserId),
  updateBrowserMetadata: (
    browserId: string,
    input: UpdateBrowserMetadataInput,
  ): Promise<BrowserMetadataPublic> =>
    ipcRenderer.invoke('browsers:metadata-update', { browserId, input }),
  listBrowserMetadataAudit: (
    browserId: string,
    limit?: number,
  ): Promise<BrowserMetadataAuditEntry[]> =>
    ipcRenderer.invoke('browsers:metadata-audit', { browserId, limit }),
  listBrowserTags: (): Promise<BrowserTagSummary[]> =>
    ipcRenderer.invoke('browser-tags:list'),
  listBrowserGroups: (): Promise<BrowserGroupSummary[]> =>
    ipcRenderer.invoke('browser-groups:list'),
  /** 不含令牌；`loggedIn` 表示是否已登录。 */
  getSettings: () => ipcRenderer.invoke('settings:get') as Promise<RendererSettings>,
  /** 只接受白名单字段（主进程会再过滤一次）。 */
  updateSettings: (partial: RendererSettingsUpdate) =>
    ipcRenderer.invoke('settings:update', partial) as Promise<RendererSettings>,
  testApiConnection: () => ipcRenderer.invoke('settings:test'),
  /** 本机代理内核 / 浏览器内核的文件与校验状态（设置面板）。 */
  getRuntimeStatus: (): Promise<IpcResult<RuntimeEnvironmentStatus>> =>
    ipcRenderer.invoke('runtime:status'),
  getClientConfig: () => ipcRenderer.invoke('clientConfig:get'),
  refreshClientConfig: () => ipcRenderer.invoke('clientConfig:refresh'),
  openLogsFolder: () => ipcRenderer.invoke('logs:open-folder') as Promise<{ ok: true, path: string }>,
  showItemInFolder: (targetPath: string): Promise<void> =>
    ipcRenderer.invoke('shell:show-item-in-folder', targetPath),
  exportSupportPack: () => ipcRenderer.invoke('logs:export-support-pack') as Promise<
    { ok: true, path: string } | { ok: false, canceled: true }
  >,
  logRenderer: (payload: RendererLogPayload): Promise<void> =>
    ipcRenderer.invoke('logs:renderer', payload),
  onAppShuttingDown: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('app:shutting-down', listener)
    return () => ipcRenderer.removeListener('app:shutting-down', listener)
  },
  /** 退出被拒绝（仍有实例运行），恢复轮询。 */
  onAppShutdownCancelled: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('app:shutdown-cancelled', listener)
    return () => ipcRenderer.removeListener('app:shutdown-cancelled', listener)
  },
  onInstancesChanged: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('instances:changed', listener)
    return () => ipcRenderer.removeListener('instances:changed', listener)
  },
  getAuthSession: (): Promise<AuthSession> => ipcRenderer.invoke('auth:session'),
  /** 当前用户资料（含 `trialExpiresAt`）；仅登录后调用，失败按无资料处理。 */
  getCurrentUser: (): Promise<IpcResult<CurrentUserResponse>> => ipcRenderer.invoke('auth:me'),
  login: (payload: { username: string, password: string }): Promise<IpcResult<AuthSession>> =>
    ipcRenderer.invoke('auth:login', payload),
  /** ADR-023：本部署已启用的第三方登录提供方；空列表时隐藏按钮。 */
  getOAuthProviders: (): Promise<IpcResult<OAuthProvidersResponse>> =>
    ipcRenderer.invoke('auth:oauth-providers'),
  /**
   * 第三方登录：主进程在系统浏览器打开授权页并等待 127.0.0.1 回调，完成后与口令登录一样落盘会话。
   * 失败码：account_pending / account_disabled / trial_expired / trial_closed / oauth_* / cancelled / timeout。
   */
  loginWithOAuth: (payload: { provider: OAuthProvider }): Promise<IpcResult<AuthSession>> =>
    ipcRenderer.invoke('auth:oauth-login', payload),
  /** 取消进行中的第三方登录（进行中的 loginWithOAuth 以 cancelled 结束）。 */
  cancelOAuthLogin: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('auth:oauth-cancel'),
  /**
   * 登出：
   * - 默认：有运行中实例 → `{ ok: false, code: 'instances_running' }`；
   * - `stopInstances: true`：先停止并同步全部实例再登出；同步失败 → `{ ok: false, code: 'logout_sync_failed' }`，实例保留；
   * - `stopInstances: true, skipSync: true`：放弃未同步的改动，停止全部实例后登出（需用户确认）；
   * - `sessionExpired: true`：会话已失效，只清本地 token，不动运行中实例。
   */
  logout: (options?: { stopInstances?: boolean, skipSync?: boolean, sessionExpired?: boolean }): Promise<IpcResult<AuthSession>> =>
    ipcRenderer.invoke('auth:logout', options),
  /** ADR-025 §7：当前连接的服务器（构建期默认或用户自选）。 */
  getServerInfo: (): Promise<DesktopServerInfo> => ipcRenderer.invoke('server:info'),
  /** 校验地址可达且是本产品服务端；失败码 server_<原因>（invalid / insecure_public / unreachable / timeout / not_mb_browser …）。 */
  probeServer: (url: string): Promise<IpcResult<ServerProbeResult>> => ipcRenderer.invoke('server:probe', url),
  /**
   * 切换服务器（null = 恢复构建期默认）。主进程会再校验一次，并清空本机会话；
   * 有运行中实例 → `instances_running`。
   */
  switchServer: (url: string | null): Promise<IpcResult<ServerSwitchResult>> => ipcRenderer.invoke('server:switch', url),
  getUserPreferences: (): Promise<{ preferences: import('@mb-browser/shared').UserPreferences }> =>
    ipcRenderer.invoke('preferences:get'),
  patchUserPreferences: (
    patch: import('@mb-browser/shared').UserPreferences,
  ): Promise<{ preferences: import('@mb-browser/shared').UserPreferences }> =>
    ipcRenderer.invoke('preferences:patch', patch),
}

contextBridge.exposeInMainWorld('mbBrowser', api)

export type MbBrowserApi = typeof api
