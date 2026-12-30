/** ADR-018：Browser 访问角色（服务端计算，客户端只读）。 */
export type BrowserAccessRole = 'admin' | 'owner' | 'shared' | 'pool' | 'none'

/** ADR-018：当前用户对某个 Browser 的能力集合；UI 按此渲染，不自行推导。 */
export interface BrowserCapabilities {
  use: boolean
  manage: boolean
  share: boolean
  delete: boolean
  clone: boolean
}

export type BrowserCapabilityName = keyof BrowserCapabilities

/** GET /api/browsers 的可见范围。`all` 仅 Admin。 */
export type BrowserListScope = 'mine' | 'shared' | 'pool' | 'all'

/** Browser 归属与能力视图（ADR-018）。 */
export interface BrowserAccessView {
  ownerUserId: string | null
  ownerUsername: string | null
  /** owner_user_id IS NULL：共享池。 */
  isPool: boolean
  accessRole: BrowserAccessRole
  capabilities: BrowserCapabilities
}

/** D1 中的 Browser 元数据（启动配置走 /browser-config）。 */
export interface Browser extends BrowserAccessView {
  id: string
  name: string
  userAgent: string | null
  fingerprintSeed: string | null
  storagePrefix: string
  notes: string | null
  groupId: string | null
  groupName: string | null
  tags: BrowserTagSummary[]
  createdAt: string
  updatedAt: string
}

/** 分配给 Browser 的标签（定义的精简视图）。 */
export interface BrowserTagSummary {
  id: string
  slug: string
  label: string
  color: string | null
}

/** Admin 维护的标签词表（ADR-008）。 */
export interface BrowserTagDefinition {
  id: string
  slug: string
  label: string
  color: string | null
  sortOrder: number
  isActive: boolean
  createdAt: string
  updatedAt: string
  /** 已分配该标签的 Browser 数（Admin 列表）。 */
  browserCount?: number
}

export interface BrowserTagDefinitionInput {
  slug: string
  label: string
  color?: string | null
  sortOrder?: number
  isActive?: boolean
}

export interface BrowserTagDefinitionUpdateInput {
  label?: string
  color?: string | null
  sortOrder?: number
  isActive?: boolean
}

/** Browser 分组摘要（ADR-009）。 */
export interface BrowserGroupSummary {
  id: string
  name: string
}

/** Admin CRUD 使用的完整分组行。 */
export interface BrowserGroup extends BrowserGroupSummary {
  description: string | null
  sortOrder: number
  createdAt: string
  updatedAt: string
  /** 该分组下的 Browser 数（Admin 列表）。 */
  browserCount?: number
}

export interface BrowserGroupInput {
  name: string
  description?: string | null
  sortOrder?: number
}

export interface BrowserGroupUpdateInput {
  name?: string
  description?: string | null
  sortOrder?: number
}

/** GET /api/browsers 的可选筛选条件 */
export interface BrowserListFilters {
  groupId?: string
  tagId?: string
  /** 为 true 时只返回 group_id IS NULL 的 Browser */
  ungrouped?: boolean
  /** ADR-018：默认 mine + shared + pool；all 仅 Admin。 */
  scope?: BrowserListScope
}

/** ADR-018：Admin 分配 / 收回归属。 */
export interface BrowserOwnerUpdateInput {
  ownerUserId: string | null
}

/** ADR-018：owner 转交（按完整登录账号）。 */
export interface BrowserTransferInput {
  username: string
}

/** ADR-018：owner 分享（按完整登录账号）。 */
export interface BrowserShareInput {
  username: string
}

export interface BrowserShareSummary {
  userId: string
  username: string
  grantedByUserId: string | null
  createdAt: string
}

export interface BrowserTransferResult {
  ok: true
  ownerUserId: string
  ownerUsername: string
}

export interface BrowserShareResult {
  ok: true
  share: BrowserShareSummary
}

export type BrowserAccessAction =
  | 'create'
  | 'delete'
  | 'clone'
  | 'assign'
  | 'revoke'
  | 'transfer'
  | 'share'
  | 'unshare'
  | 'owner_user_deleted'
  /** 向调用方返回了明文代理凭据（绑定档案或 legacy 代理口令）。 */
  | 'proxy_credentials_read'

/** 归属 / 分享 / 生命周期操作日志（ADR-018）。 */
export interface BrowserAccessAuditEntry {
  id: string
  browserId: string | null
  browserName: string
  action: BrowserAccessAction
  actorUserId: string
  actorUsername: string
  fromUserId: string | null
  fromUsername: string | null
  toUserId: string | null
  toUsername: string | null
  details: Record<string, unknown> | null
  createdAt: string
}

export type AdminAuditSource = 'access' | 'metadata' | 'config' | 'sync'

/** Admin 全局操作日志：归属 + 元数据 + 配置的统一视图。 */
export interface AdminAuditEntry {
  id: string
  source: AdminAuditSource
  browserId: string | null
  browserName: string
  action: string
  actorUserId: string | null
  actorUsername: string
  fromUsername: string | null
  toUsername: string | null
  details: Record<string, unknown> | null
  createdAt: string
}

export type AdminMessageKind = 'delete' | 'edit' | 'assign' | 'other'
export type AdminMessageStatus = 'open' | 'read' | 'resolved'

export interface AdminMessage {
  id: string
  browserId: string | null
  browserName: string
  fromUserId: string | null
  fromUsername: string
  kind: AdminMessageKind
  body: string
  status: AdminMessageStatus
  createdAt: string
  readAt: string | null
  readByUserId: string | null
  resolvedAt: string | null
  resolvedByUserId: string | null
  replyBody: string | null
  repliedAt: string | null
  repliedByUserId: string | null
  userReadAt: string | null
}

/** 用户端收件箱条目：在原留言线程上附带「我是否已读回复」。 */
export interface UserInboxMessage extends AdminMessage {
  unread: boolean
}

export interface AdminMessageReplyInput {
  body: string
}

export interface AdminMessageInput {
  kind: AdminMessageKind
  body: string
}

export interface AdminMessageUpdateInput {
  status: 'read' | 'resolved'
}

export type BrowserBatchAction = 'tag_add' | 'tag_remove' | 'group_set' | 'delete' | 'clone'

export interface BrowserBatchPayload {
  tagIds?: string[]
  groupId?: string | null
  namePrefix?: string
}

export interface BrowserBatchRequest {
  ids: string[]
  action: BrowserBatchAction
  payload?: BrowserBatchPayload
}

export interface BrowserBatchItemResult {
  id: string
  ok: boolean
  error?: string
}

export interface BrowserBatchResponse {
  ok: boolean
  results: BrowserBatchItemResult[]
  succeeded: number
  failed: number
}

/** GET /api/browsers/:id/metadata 的响应 */
export interface BrowserMetadataPublic {
  browserId: string
  notes: string | null
  groupId: string | null
  groupName: string | null
  tags: BrowserTagSummary[]
  updatedAt: string
}

/** PUT /api/browsers/:id/metadata 的请求体 */
export interface UpdateBrowserMetadataInput {
  notes?: string | null
  /** 提供时整体替换标签分配 */
  tagIds?: string[]
  /** null 表示清除分组归属 */
  groupId?: string | null
  client?: 'desktop' | 'admin' | 'cli'
}

/** Browser 元数据变更审计记录。 */
export interface BrowserMetadataAuditEntry {
  id: string
  browserId: string
  userId: string
  username: string
  action: string
  changedFields: string[]
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  client: string | null
  instanceId: string | null
  createdAt: string
}

/**
 * 客户端访问对象存储的方式（ADR-025）：
 * - `direct`：服务端按本存储目标的 S3 兼容凭据签发预签名 URL，客户端直传，大文件不经服务器；
 * - `proxy`：客户端经服务端中转读写（服务端用入口注入的对象存储）。
 */
export type StorageUploadMode = 'direct' | 'proxy'

/** 存储目标的公开元数据（不含密钥）。 */
export interface StorageTargetPublic {
  id: string
  name: string
  /** S3 兼容 endpoint（direct 模式必填），如 `https://<account>.r2.cloudflarestorage.com`。 */
  endpoint: string | null
  /** S3 签名区域；R2 为 `auto`。 */
  region: string
  bucket: string
  prefix: string
  uploadMode: StorageUploadMode
  /** 是否已配置访问密钥（密钥本身不下发）。 */
  hasCredentials: boolean
  isDefault: boolean
  status: 'active' | 'disabled'
  createdAt: string
  updatedAt: string
}

/** Admin 创建/更新请求体。 */
export interface StorageTargetInput {
  name: string
  bucket: string
  endpoint?: string | null
  region?: string
  prefix?: string
  uploadMode?: StorageUploadMode
  accessKeyId?: string
  secretAccessKey?: string
  isDefault?: boolean
  status?: 'active' | 'disabled'
}

/** 客户端可见的默认存储目标摘要。 */
export interface ClientStorageInfo {
  name: string
  bucket: string
  prefix: string
  uploadMode: StorageUploadMode
}

/** 服务端下发的客户端运行时配置 */
export interface ClientConfig {
  version: number
  storage: ClientStorageInfo | null
}

/** Desktop 崩溃/未捕获异常上报。 */
export type DesktopCrashKind
  = | 'uncaught_exception'
    | 'unhandled_rejection'
    | 'render_process_gone'
    | 'child_process_gone'
    | 'previous_crash'

export interface DesktopCrashReport {
  kind: DesktopCrashKind
  /** 已脱敏的错误消息（服务端会再截断）。 */
  message: string
  /** 已脱敏的堆栈。 */
  stack?: string
  /** main / renderer / gpu / utility 等。 */
  processType?: string
  reason?: string
  exitCode?: number
  /** Electron crashReporter 的 lastCrashReport id；仅 previous_crash。 */
  crashId?: string
  appVersion: string
  electronVersion?: string
  platform: string
  arch: string
  machineId?: string
  occurredAt: string
}

export interface PresignedObject {
  key: string
  method: 'PUT' | 'GET'
  url: string
  expiresAt: string
  contentType?: string
}

/** 预签名可签出的对象名白名单：运行时校验与类型共用同一真源。 */
export const BROWSER_DATA_OBJECT_NAMES = ['storage-state.json', 'bundle.tar.gz', 'manifest.json'] as const

export type BrowserDataObjectName = typeof BROWSER_DATA_OBJECT_NAMES[number]

export function isBrowserDataObjectName(value: unknown): value is BrowserDataObjectName {
  return typeof value === 'string' && (BROWSER_DATA_OBJECT_NAMES as readonly string[]).includes(value)
}

/** 全量上传暂存对象名，versionId 必须是 UUID（与 push 的 version 一致）。 */
export type BundleStagingObjectName = `bundle-staging/${string}.tar.gz`

const BUNDLE_STAGING_RE = /^bundle-staging\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tar\.gz$/

export function bundleStagingObjectName(versionId: string): BundleStagingObjectName {
  return `bundle-staging/${versionId}.tar.gz`
}

export function isBundleStagingObjectName(value: unknown): value is BundleStagingObjectName {
  return typeof value === 'string' && BUNDLE_STAGING_RE.test(value)
}

/** 随版本暂存的 storage-state 对象名，versionId 与即将 push 的 version 一致。 */
export type StorageStateStagingObjectName = `storage-state-staging/${string}.json`

const STORAGE_STATE_STAGING_RE = /^storage-state-staging\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/

export function storageStateStagingObjectName(versionId: string): StorageStateStagingObjectName {
  return `storage-state-staging/${versionId}.json`
}

export function isStorageStateStagingObjectName(value: unknown): value is StorageStateStagingObjectName {
  return typeof value === 'string' && STORAGE_STATE_STAGING_RE.test(value)
}

/**
 * 可预签名上传的对象名：固定白名单 + 受控的 staging 名。
 * 服务端已不再签发正式 `bundle.tar.gz` 的上传 URL（只由服务端写入）；
 * 类型里暂时保留它，等 core 删除旧的直传回退后再收窄。
 */
export type UploadableObjectName = BrowserDataObjectName | BundleStagingObjectName | StorageStateStagingObjectName

export function isUploadableObjectName(value: unknown): value is UploadableObjectName {
  return isBrowserDataObjectName(value) || isBundleStagingObjectName(value) || isStorageStateStagingObjectName(value)
}

export interface UploadCredentialsRequest {
  objects: UploadableObjectName[]
}

export interface StorageCredentialsResponse {
  mode: StorageUploadMode
  bucket: string
  prefix: string
  /** direct 模式的预签名 URL；proxy 模式为空对象。 */
  objects: Record<string, PresignedObject>
}

export interface SyncCompleteInput {
  uploaded: BrowserDataObjectName[]
  sizes?: Partial<Record<BrowserDataObjectName, number>>
}

export interface SyncCompleteResult {
  ok: boolean
  manifest: BrowserManifest
}

export type InstanceStatus = 'starting' | 'running' | 'stopping' | 'syncing' | 'stopped' | 'error'

/** Desktop 停止 Browser 时展示的细粒度同步进度。 */
export type SyncPhase
  = | 'closing_browser'
    | 'saving_session'
    | 'waiting_process'
    | 'packing_bundle'
    | 'uploading_bundle'
    | 'releasing_lock'
    | 'done'

/** 客户端同步失败上报；instanceId 走 X-Instance-Id 头。 */
export interface SyncFailureReport {
  /** 失败所处阶段；无法判定时为 unknown。 */
  phase: SyncPhase | 'unknown'
  /** 失败原因（客户端错误消息，服务端会截断）。 */
  message: string
}

export interface SyncFailureReportResult {
  ok: boolean
  /** 同一 Browser 连续失败次数（含本次）。 */
  consecutiveFailures: number
  /** 本次是否触发 webhook 告警。 */
  alerted: boolean
}

/** Desktop 启动 Browser 时展示的细粒度启动进度。 */
export type StartPhase
  = | 'prechecking_session'
    | 'acquiring_lock'
    | 'pulling_sync'
    | 'materializing_extensions'
    | 'preparing_profile'
    | 'launching_browser'
    | 'restoring_session'

/** 每次成功同步后保存的 Browser bundle 时间点快照。 */
export interface BrowserSnapshot {
  id: string
  browserId: string
  sizeBytes: number | null
  createdAt: string
}

/** Desktop 客户端实例心跳记录 */
export interface Instance {
  id: string
  browserId: string
  machineId: string
  platform?: import('./platform.js').BrowserPlatform
  status: InstanceStatus
  pid: number | null
  lastHeartbeatAt: string
  createdAt: string
  updatedAt: string
}

/** Browser 数据的分布式同步锁 */
export interface SyncLock {
  browserId: string
  holderInstanceId: string
  acquiredAt: string
  expiresAt: string
}

/** 传给 CloakBrowser BrowserManager 的启动配置 */
export interface BrowserLaunchConfig {
  userAgent?: string | null
  proxyConfig?: string | null
  fingerprintSeed?: string | null
  proxy?: ResolvedLaunchProxy | null
  timezone?: string | null
  locale?: string | null
  /** geo 查询得到的 ISO 3166-1 alpha-2 国家码（如 CN）。 */
  countryCode?: string | null
  geoip?: boolean
  humanize?: boolean
  viewport?: { width: number, height: number } | null
  /** ADR-020：启动时物化完成的扩展目录（绝对路径），注入 --load-extension。 */
  extensionDirs?: string[]
  /**
   * ADR-021：绑定 core 代理档案时，geo 探测必须等本地内核端口就绪后再做。
   * 该标记只在本进程内传递，由 BrowserController 消费；不传给 CloakBrowser。
   */
  geoLookupPending?: boolean
}

/** ADR-020：扩展 staging 上传凭证（direct 预签名直传或 proxy 经服务端中转）。 */
export interface ExtensionUploadCredentialsResponse {
  mode: StorageUploadMode
  staging?: PresignedObject
  stagingKey?: string
}

/** ADR-020：扩展包下载凭证，objects 以规范化 sha256 为键。 */
export interface ExtensionDownloadCredentialsResponse {
  mode: StorageUploadMode
  objects: Record<string, PresignedObject>
}

/** ADR-020 trust v1：manifest 中需要显式提示的能力。顺序即 UI 展示顺序。 */
export const EXTENSION_RISK_FLAGS = [
  'all_urls',
  'cookies',
  'web_request',
  'declarative_net_request',
  'debugger',
  'management',
  'proxy',
  'native_messaging',
  'scripting',
  'externally_connectable',
  'web_accessible_resources',
] as const

export type BrowserExtensionRiskFlag = (typeof EXTENSION_RISK_FLAGS)[number]

/**
 * ADR-020：Browser 扩展登记摘要。
 * sha256 为规范化后包哈希（= R2 对象键 extensions/<sha256>.zip）；
 * originalSha256 为用户原始包哈希（key 复用与查重依据）。
 */
export interface BrowserExtensionSummary {
  id: string
  browserId: string
  name: string
  version: string
  sha256: string
  originalSha256: string
  /** Chromium 扩展 ID（由公钥派生，跨机一致）。 */
  chromiumExtensionId: string
  sizeBytes: number
  createdAt: string
  createdByUserId: string | null
  /** manifest 声明的权限；上传时服务端白名单化。 */
  permissions: string[]
  optionalPermissions: string[]
  hostPermissions: string[]
  contentScriptMatches: string[]
  /** 高风险能力标记；不替代运行时隔离。 */
  riskFlags: BrowserExtensionRiskFlag[]
}

/** CloakBrowser 启动用的结构化代理（ADR-007）。 */
export interface ResolvedLaunchProxy {
  server: string
  username?: string
  password?: string
  bypass?: string
}

/** Geo 查询模板（启动时只读）。 */
export interface GeoLookupTemplate {
  id: string
  name: string
  isDefault: boolean
  url: string
  method: string
  headers: Record<string, string>
  fieldMap: import('./geo-lookup.js').GeoLookupFieldMap
  localeMap: Record<string, string>
  /** field_map 之前要解包的 dot path（如 `data`）。 */
  responseDataPath?: string | null
  /** API 成功码的 dot path（如 `code`）。 */
  successCodePath?: string | null
  /** 期望的成功码值（如 `200`）。 */
  successCodeValue?: string | null
}

/** Admin：创建 geo 查询模板。 */
export interface GeoLookupTemplateInput {
  id?: string
  name: string
  isDefault?: boolean
  url: string
  method?: string
  headers?: Record<string, string>
  fieldMap: import('./geo-lookup.js').GeoLookupFieldMap
  localeMap?: Record<string, string>
  responseDataPath?: string | null
  successCodePath?: string | null
  successCodeValue?: string | null
}

/** Admin：更新 geo 查询模板。 */
export interface GeoLookupTemplateUpdateInput {
  name?: string
  isDefault?: boolean
  url?: string
  method?: string
  headers?: Record<string, string> | null
  fieldMap?: import('./geo-lookup.js').GeoLookupFieldMap
  localeMap?: Record<string, string> | null
  responseDataPath?: string | null
  successCodePath?: string | null
  successCodeValue?: string | null
}

/** 解密后的启动密钥（永不写日志或审计）。 */
export interface BrowserLaunchSecrets {
  browserId: string
  proxyPassword: string | null
}

/** CloakBrowser 启动的 geo 解析模式（ADR-007）。 */
export type BrowserGeoMode = 'auto_lookup' | 'manual' | 'cloakbrowser_geoip'

/** ADR-021：代理档案类型。endpoint = 直连代理；core = 本地内核翻译（VLESS 等）。 */
export type ProxyProfileKind = 'endpoint' | 'core'

/** ADR-021：本地内核支持的协议。链接解析与节点白名单在 proxy-nodes.ts（API / Admin / core 共用）。 */
export type ProxyCoreProtocol = 'vless' | 'vmess' | 'trojan' | 'ss' | 'hysteria2'

export interface ProxyEndpointProfileConfig {
  server: string
  username?: string | null
  password?: string | null
  bypass?: string | null
}

export interface ProxyCoreProfileConfig {
  protocol: ProxyCoreProtocol
  /** 分享链接（与 node 二选一） */
  link?: string
  /** 明文节点字段（与 link 二选一；形状由 protocol 决定，见 ProxyCoreNodeMap） */
  node?: ProxyCoreNode
}

/** 节点传输层（vless / vmess / trojan）。 */
export type ProxyTransport = 'tcp' | 'ws' | 'grpc'

/** ADR-021：mihomo/Clash 单个 VLESS 节点的白名单字段（不含任何配置注入面）。 */
export interface ProxyVlessNode {
  server: string
  port: number
  uuid: string
  name?: string | null
  tls?: boolean
  servername?: string | null
  network?: ProxyTransport
  flow?: string | null
  wsPath?: string | null
  wsHost?: string | null
  grpcServiceName?: string | null
  realityPublicKey?: string | null
  realityShortId?: string | null
  clientFingerprint?: string | null
  skipCertVerify?: boolean
}

export interface ProxyVmessNode {
  server: string
  port: number
  uuid: string
  alterId?: number
  /** auto / aes-128-gcm / chacha20-poly1305 / none / zero */
  cipher?: string | null
  name?: string | null
  tls?: boolean
  servername?: string | null
  network?: ProxyTransport
  wsPath?: string | null
  wsHost?: string | null
  grpcServiceName?: string | null
  clientFingerprint?: string | null
  skipCertVerify?: boolean
}

/** Trojan 总是 TLS；reality 可选。 */
export interface ProxyTrojanNode {
  server: string
  port: number
  password: string
  name?: string | null
  servername?: string | null
  network?: ProxyTransport
  wsPath?: string | null
  wsHost?: string | null
  grpcServiceName?: string | null
  realityPublicKey?: string | null
  realityShortId?: string | null
  clientFingerprint?: string | null
  skipCertVerify?: boolean
}

export type ProxyShadowsocksPlugin = 'obfs' | 'v2ray-plugin'

export interface ProxyShadowsocksNode {
  server: string
  port: number
  cipher: string
  password: string
  name?: string | null
  plugin?: ProxyShadowsocksPlugin | null
  /** obfs：http / tls；v2ray-plugin：websocket */
  pluginMode?: string | null
  pluginHost?: string | null
  /** 仅 v2ray-plugin */
  pluginPath?: string | null
  pluginTls?: boolean
  udpOverTcp?: boolean
}

export interface ProxyHysteria2Node {
  server: string
  port: number
  password: string
  name?: string | null
  /** 端口跳跃，例如 "20000-30000" 或 "443,8443"；为空只用 port */
  ports?: string | null
  sni?: string | null
  skipCertVerify?: boolean
  obfs?: 'salamander' | null
  obfsPassword?: string | null
  /** 带宽提示，例如 "50 Mbps" */
  up?: string | null
  down?: string | null
}

export interface ProxyCoreNodeMap {
  vless: ProxyVlessNode
  vmess: ProxyVmessNode
  trojan: ProxyTrojanNode
  ss: ProxyShadowsocksNode
  hysteria2: ProxyHysteria2Node
}

export type ProxyCoreNode = ProxyCoreNodeMap[ProxyCoreProtocol]

/** 协议与节点成对出现，按 protocol 收窄 node 的形状。 */
export type ProxyCoreParsedNode = {
  [P in ProxyCoreProtocol]: { protocol: P, node: ProxyCoreNodeMap[P] }
}[ProxyCoreProtocol]

export type ProxyProfileConfig = ProxyEndpointProfileConfig | ProxyCoreProfileConfig

/** 列表/详情用的脱敏视图（永不返回密钥）。 */
export interface ProxyProfileSummary {
  id: string
  name: string
  kind: ProxyProfileKind
  /** endpoint: host:port（内嵌 userinfo 已脱敏）；core: null */
  server: string | null
  protocol: ProxyCoreProtocol | null
  hasSecret: boolean
  createdByUserId: string | null
  /** 非空 = 该用户的私有档案（本人与 Admin 可见、可编辑、可绑定，不参与分配）；null = 团队档案。 */
  ownerUserId: string | null
  /** 私有档案的归属用户名（Admin 列表展示）；团队档案为 null。 */
  ownerUsername: string | null
  createdAt: string
  updatedAt: string
}

export interface ProxyProfileInput {
  name: string
  kind: ProxyProfileKind
  config: ProxyProfileConfig
  /**
   * `team`：团队档案（仅 admin；admin 不传时的默认值）；
   * `private`：调用者自己的私有档案（非 admin 只能建这种，不传也是它）。
   */
  scope?: 'team' | 'private'
}

export interface ProxyProfileUpdateInput {
  name?: string
  config?: ProxyProfileConfig
}

/**
 * 读取绑定档案凭据的用途，写进 `proxy_credentials_read` 审计的 `details.purpose`：
 * `launch` 启动浏览器（默认），`test` Desktop 配置面板的「测试代理档案」。
 */
export type ProxyCredentialsReadPurpose = 'launch' | 'test'

/**
 * ADR-021：启动链读取绑定档案的完整配置（含密钥）。
 * 仅通过 `GET /api/browsers/:id/proxy-profile`（use 权限）下发，永不进日志/审计。
 */
export interface BrowserProxyProfileResponse {
  id: string
  name: string
  kind: ProxyProfileKind
  config: ProxyProfileConfig
}

/** 代理档案对某个用户的分配记录。被分配的用户才能看到该档案并把它绑到自己可管理的 Browser。 */
export interface ProxyProfileGrant {
  profileId: string
  userId: string
  username: string
  nickname: string | null
  createdAt: string
  createdByUserId: string | null
  createdByUsername: string | null
}

export interface ProxyProfileGrantResult {
  ok: true
  grant: ProxyProfileGrant
}

/** ADR-021：Admin 编辑用完整档案（含密钥/链接）。仅 admin 详情接口返回，永不进日志。 */
export interface ProxyProfileDetail {
  id: string
  name: string
  kind: ProxyProfileKind
  config: ProxyProfileConfig
}

/** API 返回的公开 Browser 配置（不含密钥）。 */
export interface BrowserConfigPublic {
  browserId: string
  userAgent: string | null
  fingerprintSeed: string | null
  proxy: {
    server: string | null
    username: string | null
    bypass: string | null
    hasPassword: boolean
  }
  /** ADR-021：绑定的代理档案；启用时启动链优先使用它（legacy proxy 字段保留）。 */
  proxyProfile: { id: string, name: string, kind: ProxyProfileKind } | null
  geoMode: BrowserGeoMode
  timezone: string | null
  locale: string | null
  geoLookupTemplateId: string | null
  geoResolvedAt: string | null
  geoResolvedIp: string | null
  humanize: boolean
  viewport: { width: number, height: number } | null
  configVersion: number
  updatedAt: string
}

/** PUT /api/browsers/:id/browser-config 的请求体 */
export interface UpdateBrowserConfigInput {
  userAgent?: string | null
  fingerprintSeed?: string | null
  proxy?: {
    server?: string | null
    username?: string | null
    /** 省略 = 不变；空字符串 = 清除密码 */
    password?: string | null
    bypass?: string | null
  } | null
  /** ADR-021：绑定/解绑代理档案（null = 解绑并回退 legacy proxy 字段）。 */
  proxyProfileId?: string | null
  geoMode?: BrowserGeoMode
  timezone?: string | null
  locale?: string | null
  geoLookupTemplateId?: string | null
  humanize?: boolean
  viewport?: { width: number, height: number } | null
  client?: 'desktop' | 'admin' | 'cli'
}

/** Browser 配置变更审计记录（已脱敏）。 */
export interface BrowserConfigAuditEntry {
  id: string
  browserId: string
  userId: string
  username: string
  action: string
  changedFields: string[]
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  client: string | null
  instanceId: string | null
  createdAt: string
}

/** Browser bundle 的 R2 manifest 元数据 */
export interface BrowserManifest {
  browserId: string
  bundleKey: string
  storageStateKey: string
  bundleSize: number | null
  bundleUpdatedAt: string | null
  storageStateUpdatedAt: string | null
  updatedAt: string
}

export type SyncAction =
  | 'lock_acquire'
  | 'lock_release'
  | 'lock_steal'
  | 'lock_force_release'
  | 'takeover_requested'
  | 'takeover_approved'
  | 'takeover_declined'
  | 'force_takeover'
  | 'conflict_overwrite'
  | 'upload'
  | 'download'
  | 'sync_fail'
  | 'materialize_fail'
  | 'browser_clone'

/** 指向最新同步版本的指针（ADR-006）。 */
export interface BrowserSyncHead {
  browserId: string
  version: string
  type: 'full' | 'delta'
  lastFullVersion: string
  lastFullAt: string | null
  deltaBytesSinceLastFull: number
  deltaCountSinceLastFull: number
  updatedAt: string
}

/** 存放在 versions/{version}.json 的单个同步版本 manifest */
export interface BrowserSyncVersion {
  version: string
  parentVersion: string | null
  type: 'full' | 'delta'
  browserId: string
  lastFullVersion: string
  lastFullAt: string | null
  deltaBytesSinceLastFull: number
  deltaCountSinceLastFull: number
  uploadedBytes: number
  createdAt: string
  files: Record<string, { hash: string, size: number }>
  deleted: string[]
  /**
   * `files` 是否为权威 manifest。缺省视为 `'client'`。
   * Admin 快照恢复 / 克隆写 `'bundle'`：内容以 bundle 为准，`files` 为空且不可用于清理本地。
   */
  manifestSource?: 'client' | 'bundle'
}

/** 增量同步的可观测性摘要（ADR-006）。 */
export interface BrowserSyncStatus {
  browserId: string
  head: BrowserSyncHead | null
  bundleSize: number | null
  bundleUpdatedAt: string | null
  objectCount: number
  versionCount: number
  materialized: boolean
  /** bundle 由哪个版本物化（R2 customMetadata.syncVersion）；客户端全量上传的 bundle 无此标记。 */
  bundleVersion: string | null
  /** bundle 落后于 head（物化失败或尚未完成）。 */
  bundleStale: boolean
}

/** 写在 Browser userDataDir 旁的本地影子 */
export interface LocalSyncState {
  version: string
  lastFullVersion: string
  lastFullAt: string | null
  deltaBytesSinceLastFull: number
  deltaCountSinceLastFull: number
  postponeFullDeltasRemaining: number
  files: Record<string, { hash: string, size: number }>
  updatedAt: string
}

/** 接管握手：B 端请求 A 端让出 Browser */
export type TakeoverRequestStatus = 'requested' | 'approved' | 'declined' | 'expired' | 'cancelled'

export interface TakeoverRequest {
  id: string
  browserId: string
  fromInstanceId: string
  toInstanceId: string
  status: TakeoverRequestStatus
  createdAt: string
  decidedAt: string | null
  /** 是否由 force 接管（A 端离线/Admin）完成。 */
  forced?: boolean
}

export interface TakeoverCreateInput {
  browserId: string
  fromInstanceId: string
}

export interface TakeoverDecisionInput {
  decision: 'approved' | 'declined'
  byInstanceId: string
}

export interface TakeoverForceInput {
  byInstanceId: string
  reason?: string
}

/** B 端轮询自己发起的请求时额外得到的锁持有者状态（决定是否展示「强制接管」）。 */
export interface TakeoverLatestResult {
  request: TakeoverRequest | null
  holderStale: boolean
}

/** 同步冲突：本地有未上传修改，且云端 head 已前进。 */
export interface SyncConflictInfo {
  browserId?: string
  localVersion: string | null
  headVersion: string
  changedFiles: number
  uploadBytes: number
}

/** Admin 实例页的云端锁视图（GET /api/admin/locks）。 */
export interface AdminLockView {
  browserId: string
  browserName: string
  holderInstanceId: string
  holderMachineId: string | null
  holderPlatform: string | null
  holderStatus: string | null
  holderLastHeartbeatAt: string | null
  acquiredAt: string
  expiresAt: string
  stale: boolean
}

/** 同步操作审计日志 */
export interface SyncLogEntry {
  id: string
  browserId: string
  instanceId: string
  action: SyncAction
  detail: string | null
  createdAt: string
}
