/**
 * 客户端协议版本：Desktop / CLI（core 的 API 客户端）每个请求都带 `X-MB-Protocol`。
 * 服务端对 `client` audience 的登录、刷新与已登录请求要求不低于 MIN_CLIENT_PROTOCOL_VERSION，
 * 否则返回 426 `client_upgrade_required`。不兼容的接口变化时把两者一起加 1。
 * 0.2.x 不发送该头，视为版本 1。
 */
export const API_PROTOCOL_HEADER = 'X-MB-Protocol'
export const API_PROTOCOL_VERSION = 2
export const MIN_CLIENT_PROTOCOL_VERSION = 2

/** API 路由路径常量 */
export const API_ROUTES = {
  browsers: {
    list: '/api/browsers',
    create: '/api/browsers',
    get: (id: string) => `/api/browsers/${encodeURIComponent(id)}` as const,
    update: (id: string) => `/api/browsers/${encodeURIComponent(id)}` as const,
    delete: (id: string) => `/api/browsers/${encodeURIComponent(id)}` as const,
    clone: (id: string) => `/api/browsers/${encodeURIComponent(id)}/clone` as const,
    transfer: (id: string) => `/api/browsers/${encodeURIComponent(id)}/transfer` as const,
    shares: (id: string) => `/api/browsers/${encodeURIComponent(id)}/shares` as const,
    share: (id: string, userId: string) => `/api/browsers/${encodeURIComponent(id)}/shares/${encodeURIComponent(userId)}` as const,
    messages: (id: string) => `/api/browsers/${encodeURIComponent(id)}/messages` as const,
    accessAudit: (id: string) => `/api/browsers/${encodeURIComponent(id)}/access-audit` as const,
    // ADR-020：扩展登记。extensions 兼 GET 列表与 POST 提交（staging PUT 之后）。
    extensions: (id: string) => `/api/browsers/${encodeURIComponent(id)}/extensions` as const,
    extensionItem: (id: string, extensionId: string) => `/api/browsers/${encodeURIComponent(id)}/extensions/${encodeURIComponent(extensionId)}` as const,
    extensionUploadCredentials: (id: string) => `/api/browsers/${encodeURIComponent(id)}/extensions/upload-credentials` as const,
    extensionStaging: (id: string, originalSha256: string) =>
      `/api/browsers/${encodeURIComponent(id)}/extensions/staging/${encodeURIComponent(originalSha256)}` as const,
    extensionCommit: (id: string) => `/api/browsers/${encodeURIComponent(id)}/extensions/commit` as const,
    extensionDownloadCredentials: (id: string) => `/api/browsers/${encodeURIComponent(id)}/extensions/download-credentials` as const,
    extensionContent: (id: string, sha256: string) => `/api/browsers/${encodeURIComponent(id)}/extensions/content/${encodeURIComponent(sha256)}` as const,
    // ADR-021：启动链读取绑定的代理档案（use 权限，含密钥，勿记录）
    proxyProfile: (id: string) => `/api/browsers/${encodeURIComponent(id)}/proxy-profile` as const,
    batch: '/api/browsers/batch' as const,
    // ADR-022：owner/admin 为自己可管理的 Browser 签发导出许可。
    packageLicenseCreate: (id: string) => `/api/browsers/${encodeURIComponent(id)}/package-licenses` as const,
    /** 导出失败时撤销刚签发、从未激活的许可（签发者或 admin）。 */
    packageLicenseAbandon: (id: string, licenseId: string) =>
      `/api/browsers/${encodeURIComponent(id)}/package-licenses/${encodeURIComponent(licenseId)}/abandon` as const,
    takeoverCreate: (id: string) => `/api/browsers/${encodeURIComponent(id)}/takeover` as const,
    takeoverPending: (id: string) => `/api/browsers/${encodeURIComponent(id)}/takeover/pending` as const,
    takeoverLatest: (id: string) => `/api/browsers/${encodeURIComponent(id)}/takeover/latest` as const,
    takeoverDecision: (id: string, requestId: string) =>
      `/api/browsers/${encodeURIComponent(id)}/takeover/${encodeURIComponent(requestId)}/decision` as const,
    takeoverForce: (id: string, requestId: string) =>
      `/api/browsers/${encodeURIComponent(id)}/takeover/${encodeURIComponent(requestId)}/force` as const,
  },
  // ADR-021 / 代理档案。列表对非 admin 只返回分配给自己的；增删改与分配仅 Admin
  proxyProfiles: {
    list: '/api/proxy-profiles' as const,
    create: '/api/proxy-profiles' as const,
    item: (id: string) => `/api/proxy-profiles/${encodeURIComponent(id)}` as const,
    /** 某档案的分配名单（GET，仅 Admin）。 */
    grants: (id: string) => `/api/proxy-profiles/${encodeURIComponent(id)}/grants` as const,
    /** 把档案分配给用户（PUT，幂等）或撤销（DELETE），仅 Admin。 */
    grant: (id: string, userId: string) => `/api/proxy-profiles/${encodeURIComponent(id)}/grants/${encodeURIComponent(userId)}` as const,
  },
  instances: {
    heartbeat: '/api/instances/heartbeat',
    list: '/api/instances',
    get: (id: string) => `/api/instances/${encodeURIComponent(id)}` as const,
  },
  sync: {
    lockAcquire: '/api/sync/lock/acquire',
    lockRelease: '/api/sync/lock/release',
    lockForceRelease: '/api/sync/lock/force-release' as const,
    lockStatus: (browserId: string) => `/api/sync/lock/${encodeURIComponent(browserId)}` as const,
  },
  browserData: {
    storageState: (id: string) => `/api/browsers/${encodeURIComponent(id)}/storage-state` as const,
    manifest: (id: string) => `/api/browsers/${encodeURIComponent(id)}/manifest` as const,
    bundle: (id: string) => `/api/browsers/${encodeURIComponent(id)}/bundle` as const,
    uploadCredentials: (id: string) => `/api/browsers/${encodeURIComponent(id)}/upload-credentials` as const,
    downloadCredentials: (id: string) => `/api/browsers/${encodeURIComponent(id)}/download-credentials` as const,
    syncComplete: (id: string) => `/api/browsers/${encodeURIComponent(id)}/sync-complete` as const,
    syncHead: (id: string) => `/api/browsers/${encodeURIComponent(id)}/sync/head` as const,
    syncVersion: (id: string, versionId: string) =>
      `/api/browsers/${encodeURIComponent(id)}/sync/versions/${encodeURIComponent(versionId)}` as const,
    syncObject: (id: string, hash: string) =>
      `/api/browsers/${encodeURIComponent(id)}/sync/objects/${encodeURIComponent(hash)}` as const,
    syncPush: (id: string) => `/api/browsers/${encodeURIComponent(id)}/sync/push` as const,
    /** 全量上传的暂存 bundle（push 成功后由服务端提升为正式 bundle）。 */
    syncBundleStaging: (id: string, versionId: string) =>
      `/api/browsers/${encodeURIComponent(id)}/sync/bundle-staging/${encodeURIComponent(versionId)}` as const,
    /** 随版本暂存的 storage-state（push 成功后由服务端提升为正式 storage-state.json）。 */
    syncStorageStateStaging: (id: string, versionId: string) =>
      `/api/browsers/${encodeURIComponent(id)}/sync/storage-state-staging/${encodeURIComponent(versionId)}` as const,
    syncFail: (id: string) => `/api/browsers/${encodeURIComponent(id)}/sync/fail` as const,
    syncStatus: (id: string) => `/api/browsers/${encodeURIComponent(id)}/sync/status` as const,
    browserConfig: (id: string) => `/api/browsers/${encodeURIComponent(id)}/browser-config` as const,
    configAudit: (id: string) => `/api/browsers/${encodeURIComponent(id)}/config-audit` as const,
    launchSecrets: (id: string) => `/api/browsers/${encodeURIComponent(id)}/launch-secrets` as const,
    metadata: (id: string) => `/api/browsers/${encodeURIComponent(id)}/metadata` as const,
    metadataAudit: (id: string) => `/api/browsers/${encodeURIComponent(id)}/metadata-audit` as const,
  },
  browserTags: {
    list: '/api/browser-tags' as const,
  },
  browserGroups: {
    list: '/api/browser-groups' as const,
  },
  geoLookupTemplates: {
    default: '/api/geo-lookup-templates/default' as const,
    get: (id: string) => `/api/geo-lookup-templates/${encodeURIComponent(id)}` as const,
  },
  client: {
    config: '/api/client/config',
    crash: '/api/client/crash' as const,
    logs: '/api/client/logs' as const,
  },
  me: {
    preferences: '/api/me/preferences',
    inbox: '/api/me/inbox',
    inboxUnreadCount: '/api/me/inbox/unread-count',
    inboxReadAll: '/api/me/inbox/read-all',
  },
  setup: {
    status: '/api/setup/status',
  },
  health: '/health',
  auth: {
    changePassword: '/api/auth/change-password',
    /** 当前用户资料（含试用到期 `trialExpiresAt`）。 */
    me: '/api/auth/me' as const,
    /** 凭 access token 撤销当前会话。 */
    logout: '/api/auth/logout' as const,
    // ADR-023：第三方登录。providers / start / callback / exchange 无需 JWT；link / identities 需要。
    oauth: {
      providers: '/api/auth/oauth/providers' as const,
      start: (provider: string) => `/api/auth/oauth/${encodeURIComponent(provider)}/start` as const,
      callback: (provider: string) => `/api/auth/oauth/${encodeURIComponent(provider)}/callback` as const,
      exchange: '/api/auth/oauth/exchange' as const,
      linkStart: (provider: string) => `/api/auth/oauth/${encodeURIComponent(provider)}/link` as const,
      linkComplete: '/api/auth/oauth/link/complete' as const,
      identities: '/api/auth/oauth/identities' as const,
      identity: (provider: string) => `/api/auth/oauth/identities/${encodeURIComponent(provider)}` as const,
    },
  },
  // ADR-022：导出包的公开许可接口（无 JWT，license key 自证）
  packageLicenses: {
    activate: '/api/package-licenses/activate' as const,
  },
  admin: {
    browsersBatch: '/api/admin/browsers/batch' as const,
    users: {
      list: '/api/admin/users',
      create: '/api/admin/users',
      get: (id: string) => `/api/admin/users/${encodeURIComponent(id)}` as const,
      update: (id: string) => `/api/admin/users/${encodeURIComponent(id)}` as const,
      delete: (id: string) => `/api/admin/users/${encodeURIComponent(id)}` as const,
      // ADR-023：待审批账号放行 / 拒绝；试用到期时间设置 / 延长 / 清空
      approve: (id: string) => `/api/admin/users/${encodeURIComponent(id)}/approve` as const,
      reject: (id: string) => `/api/admin/users/${encodeURIComponent(id)}/reject` as const,
      trial: (id: string) => `/api/admin/users/${encodeURIComponent(id)}/trial` as const,
    },
    storageTargets: {
      list: '/api/admin/storage-targets',
      create: '/api/admin/storage-targets',
      get: (id: string) => `/api/admin/storage-targets/${encodeURIComponent(id)}` as const,
      update: (id: string) => `/api/admin/storage-targets/${encodeURIComponent(id)}` as const,
      delete: (id: string) => `/api/admin/storage-targets/${encodeURIComponent(id)}` as const,
    },
    settings: {
      auth: '/api/admin/settings/auth',
      snapshot: '/api/admin/settings/snapshot',
      trial: '/api/admin/settings/trial' as const,
    },
    ops: {
      d1Backup: '/api/admin/ops/d1-backup' as const,
      d1BackupStatus: '/api/admin/ops/d1-backup/status' as const,
    },
    metrics: '/api/admin/metrics' as const,
    logs: {
      list: '/api/admin/logs' as const,
      archives: '/api/admin/logs/archives' as const,
      archive: (yyyyMm: string) => `/api/admin/logs/archives/${encodeURIComponent(yyyyMm)}` as const,
      archivesRun: '/api/admin/logs/archives/run' as const,
    },
    clientLogs: {
      list: '/api/admin/client-logs' as const,
      download: (key: string) => `/api/admin/client-logs/download?key=${encodeURIComponent(key)}` as const,
    },

    geoLookupTemplates: {
      list: '/api/admin/geo-lookup-templates',
      create: '/api/admin/geo-lookup-templates',
      get: (id: string) => `/api/admin/geo-lookup-templates/${encodeURIComponent(id)}` as const,
      update: (id: string) => `/api/admin/geo-lookup-templates/${encodeURIComponent(id)}` as const,
      delete: (id: string) => `/api/admin/geo-lookup-templates/${encodeURIComponent(id)}` as const,
    },
    browserTags: {
      list: '/api/admin/browser-tags',
      create: '/api/admin/browser-tags',
      get: (id: string) => `/api/admin/browser-tags/${encodeURIComponent(id)}` as const,
      update: (id: string) => `/api/admin/browser-tags/${encodeURIComponent(id)}` as const,
      delete: (id: string) => `/api/admin/browser-tags/${encodeURIComponent(id)}` as const,
    },
    browserGroups: {
      list: '/api/admin/browser-groups',
      create: '/api/admin/browser-groups',
      get: (id: string) => `/api/admin/browser-groups/${encodeURIComponent(id)}` as const,
      update: (id: string) => `/api/admin/browser-groups/${encodeURIComponent(id)}` as const,
      delete: (id: string) => `/api/admin/browser-groups/${encodeURIComponent(id)}` as const,
    },
    browserSnapshots: {
      list: (browserId: string) => `/api/admin/browsers/${encodeURIComponent(browserId)}/snapshots` as const,
      create: (browserId: string) => `/api/admin/browsers/${encodeURIComponent(browserId)}/snapshots` as const,
      restore: (browserId: string, snapshotId: string) =>
        `/api/admin/browsers/${encodeURIComponent(browserId)}/snapshots/${encodeURIComponent(snapshotId)}/restore` as const,
      delete: (browserId: string, snapshotId: string) =>
        `/api/admin/browsers/${encodeURIComponent(browserId)}/snapshots/${encodeURIComponent(snapshotId)}` as const,
      bundle: (browserId: string, snapshotId: string) =>
        `/api/admin/browsers/${encodeURIComponent(browserId)}/snapshots/${encodeURIComponent(snapshotId)}/bundle` as const,
    },
    browserClone: (browserId: string) =>
      `/api/admin/browsers/${encodeURIComponent(browserId)}/clone` as const,
    browserOwner: (browserId: string) =>
      `/api/admin/browsers/${encodeURIComponent(browserId)}/owner` as const,
    messages: {
      list: '/api/admin/messages' as const,
      update: (id: string) => `/api/admin/messages/${encodeURIComponent(id)}` as const,
      reply: (id: string) => `/api/admin/messages/${encodeURIComponent(id)}/reply` as const,
    },
    audit: '/api/admin/audit' as const,
    locks: '/api/admin/locks' as const,
    // ADR-022：导出包许可管理（仅 Admin）
    packageLicenses: {
      list: '/api/admin/package-licenses' as const,
      create: '/api/admin/package-licenses' as const,
      get: (id: string) => `/api/admin/package-licenses/${encodeURIComponent(id)}` as const,
      revoke: (id: string) => `/api/admin/package-licenses/${encodeURIComponent(id)}/revoke` as const,
      resetMachine: (id: string) => `/api/admin/package-licenses/${encodeURIComponent(id)}/reset-machine` as const,
      activations: (id: string) => `/api/admin/package-licenses/${encodeURIComponent(id)}/activations` as const,
      launches: (id: string) => `/api/admin/package-licenses/${encodeURIComponent(id)}/launches` as const,
    },
  },
} as const

export interface CreateBrowserInput {
  name: string
  userAgent?: string
  fingerprintSeed?: string
  /** Admin 创建时可指定 owner；普通用户忽略，创建后归自己。null = 共享池。 */
  ownerUserId?: string | null
}

export interface UpdateBrowserInput {
  name?: string
  userAgent?: string | null
  fingerprintSeed?: string | null
}

/** `GET /api/instances` 分页（`?limit=&offset=`，按心跳倒序）；响应仍是数组。 */
export const INSTANCE_LIST_DEFAULT_LIMIT = 200
export const INSTANCE_LIST_MAX_LIMIT = 500

export interface HeartbeatInput {
  instanceId: string
  browserId: string
  machineId: string
  /** Desktop 操作系统遥测（仅 instances 表）。 */
  platform?: import('./platform.js').BrowserPlatform
  status: import('./types.js').InstanceStatus
  pid?: number | null
}

export interface SyncLockAcquireInput {
  browserId: string
  instanceId: string
  ttlSeconds?: number
  /** 仅续期：锁不存在或已不属本实例时返回 409 lock_lost，绝不抢占。 */
  renewOnly?: boolean
}

export interface SyncLockReleaseInput {
  browserId: string
  instanceId: string
}

export interface BrowserCloneInput {
  name?: string
  targetPlatform?: import('./platform.js').BrowserPlatform
  /** 是否从源 Browser 复制启动配置（默认 true）。 */
  copyConfig?: boolean
  /** 分叉默认轮换指纹；true 时生成新 seed，避免同指纹双会话。 */
  rotateFingerprintSeed?: boolean
  /** 显式指定新 seed；优先于 rotateFingerprintSeed。 */
  fingerprintSeed?: string | null
  /** Admin 克隆时可指定新 owner；普通用户忽略，克隆后归自己。null = 共享池。 */
  ownerUserId?: string | null
}

/**
 * API 稳定错误码：客户端按 code 分支，英文 error/message 仅作兜底。
 * 未列入的后续新增 code 仍可通过（见 ApiError.code 的 string 分支）。
 */
export type ApiErrorCode =
  // 通用
  | 'bad_request'
  | 'invalid_body'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'account_locked'
  | 'internal_error'
  | 'server_misconfigured'
  /** 客户端协议版本过低，需要升级 Desktop / CLI（426） */
  | 'client_upgrade_required'
  // 鉴权 / 会话
  | 'invalid_credentials'
  | 'account_disabled'
  | 'admin_only'
  | 'credentials_required'
  | 'refresh_token_required'
  | 'refresh_token_expired'
  | 'session_expired'
  | 'session_audience_mismatch'
  | 'password_required'
  | 'current_password_required'
  | 'password_incorrect'
  | 'password_too_short'
  | 'password_whitespace'
  | 'password_change_failed'
  // 第三方登录与试用（ADR-023）
  /** 本部署未配置该提供方（或提供方未知）。 */
  | 'oauth_disabled'
  | 'oauth_invalid_redirect'
  | 'oauth_state_invalid'
  | 'oauth_code_invalid'
  /** 用户在提供方授权页取消。 */
  | 'oauth_access_denied'
  /** 与提供方换 token / 读用户信息失败。 */
  | 'oauth_provider_error'
  /** GitHub 账号注册时间不足 trial.min_github_account_age_days。 */
  | 'oauth_account_too_new'
  /** 该第三方身份已绑定到另一个账号。 */
  | 'oauth_identity_in_use'
  /** 当前账号已绑定了该提供方的另一个身份。 */
  | 'oauth_identity_exists'
  | 'oauth_identity_not_found'
  /** 解绑后账号将没有任何登录方式（无可用口令）。 */
  | 'oauth_unlink_forbidden'
  | 'account_pending'
  | 'trial_expired'
  | 'trial_closed'
  | 'trial_feature_disabled'
  | 'quota_exceeded'
  // 用户管理
  | 'username_required'
  | 'username_exists'
  | 'user_not_found'
  | 'user_create_failed'
  | 'user_update_failed'
  | 'user_delete_failed'
  /** 放行 / 拒绝只适用于 pending 账号。 */
  | 'user_not_pending'
  | 'cannot_disable_self'
  | 'cannot_demote_self'
  | 'cannot_delete_self'
  // 代理档案（ADR-021）
  | 'proxy_profile_not_found'
  | 'proxy_profile_invalid'
  | 'proxy_profile_not_granted'
  | 'proxy_profile_private'
  | 'proxy_profile_limit'
  // 存储目标
  | 'storage_target_not_found'
  | 'storage_target_required'
  | 'storage_prefix_fixed'
  | 'storage_endpoint_invalid'
  | 'storage_direct_incomplete'
  | 'storage_direct_unsupported'
  // 系统设置
  | 'token_ttl_required'
  | 'snapshot_max_required'
  // Browser 批量操作
  | 'ids_required'
  | 'batch_too_large'
  | 'action_not_allowed'
  | 'tag_ids_required'
  | 'group_id_required'
  // 标签 / 分组定义
  | 'tag_not_found'
  | 'tag_invalid'
  | 'group_not_found'
  | 'group_invalid'
  // Browser / 同步 / 实例等既有领域码
  | 'browser_not_found'
  | 'browser_in_use'
  | 'browser_running'
  | 'sync_in_progress'
  | 'instance_not_found'
  | 'lock_held'
  | 'lock_lost'
  /** 管理员强制释放 / 强制接管后，原持有者续期得到的终态错误——不得再尝试抢锁。 */
  | 'lock_revoked'
  | 'lock_not_held'
  | 'no_lock'
  | 'sync_conflict'
  | 'sync_object_missing'
  /** bundle 落后于 head 且无法就地补齐，克隆 / 手动快照被拒。 */
  | 'bundle_stale'
  | 'pool_managed_by_admin'
  | 'invalid_target'
  | 'invalid_source'
  | 'invalid_status'
  | 'message_not_found'
  | 'extension_invalid'
  | 'extension_not_allowlisted'
  | 'extension_policy_invalid'
  | 'staging_missing'
  // 导出包许可（ADR-022）
  | 'package_license_not_found'
  | 'package_license_invalid'
  | 'package_license_revoked'
  | 'package_license_expired'
  | 'package_license_exhausted'
  | 'package_license_machine_mismatch'
  | 'package_license_package_mismatch'
  // 申请恢复专用授权被拒（许可仍可用 / 从未启动过 / 状态不允许）
  | 'package_license_recover_denied'
  // 该 nonce 的启动请求已无法重放（机器被重置 / 激活被吊销 / 租约已过 / 换了机器），客户端换新 nonce 重新申请
  | 'package_license_nonce_reused'
  // core 客户端本地错误（无 HTTP 响应 / 响应不可解析）
  | 'api_unavailable'
  | 'invalid_response'
  // core 在发请求前拒绝上传
  | 'sync_pull_incomplete'
  | 'local_profile_empty'
  // core 解析启动配置失败，启动中止（可重试）
  | 'launch_config_failed'

export interface ApiError {
  error: string
  /** 稳定错误码；保留 string 分支以兼容未来新增码，同时保留已知码的补全 */
  code?: ApiErrorCode | (string & {})
  traceId?: string
}
