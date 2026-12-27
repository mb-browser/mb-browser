/**
 * Desktop「本机运行环境状态」：本地代理内核（mihomo）与浏览器内核（CloakBrowser）的检测结果。
 * 主进程复用启动链上的同一套 lock 校验得出结果，经 IPC 交给 renderer 展示。
 */

export type RuntimeComponentId = 'proxy_core' | 'browser_core'

/** 用户可见的四种状态：正常 / 文件缺失 / 校验不一致 / 当前平台不支持。 */
export type RuntimeComponentState = 'ok' | 'missing' | 'mismatch' | 'unsupported'

/**
 * 具体原因，决定 renderer 给出的说明与处理办法。
 * 每种原因只对应一种状态（见 RUNTIME_REASON_STATE）。
 */
export type RuntimeComponentReason =
  /** ok：开发覆盖环境变量指向自定义文件，未做 sha256 校验。 */
  | 'override_unverified'
  /** missing：CloakBrowser 尚未下载，首次启动浏览器时自动下载并校验签名。 */
  | 'not_downloaded'
  /** missing：可执行文件或其中某个关键文件不存在。 */
  | 'file_missing'
  /** mismatch：随包 lock 文件不存在。 */
  | 'lock_missing'
  /** mismatch：lock 文件无法解析。 */
  | 'lock_invalid'
  /** mismatch：文件大小与 lock 不符。 */
  | 'size_mismatch'
  /** mismatch：sha256 与 lock 不符。 */
  | 'sha256_mismatch'
  /** mismatch：已安装版本与 lock 固定的版本不同。 */
  | 'version_mismatch'
  /** mismatch：CloakBrowser 安装的不是 lock 覆盖的 free 构建。 */
  | 'tier_mismatch'
  /** mismatch：校验过程本身出错（读文件失败等），详见 detail。 */
  | 'check_failed'
  /** unsupported：lock 里没有当前平台的条目，或本机不在支持矩阵内。 */
  | 'platform_unsupported'

export const RUNTIME_REASON_STATE: Record<RuntimeComponentReason, RuntimeComponentState> = {
  override_unverified: 'ok',
  not_downloaded: 'missing',
  file_missing: 'missing',
  lock_missing: 'mismatch',
  lock_invalid: 'mismatch',
  size_mismatch: 'mismatch',
  sha256_mismatch: 'mismatch',
  version_mismatch: 'mismatch',
  tier_mismatch: 'mismatch',
  check_failed: 'mismatch',
  platform_unsupported: 'unsupported',
}

export interface RuntimeComponentStatus {
  id: RuntimeComponentId
  state: RuntimeComponentState
  /** 正常时为 lock 固定（或已安装）的版本；未知时为 null。 */
  version: string | null
  /** 正常且无附加说明时省略。 */
  reason?: RuntimeComponentReason
  /** 英文技术详情（已去凭据、截断），给用户复制给支持人员。 */
  detail?: string
  /** 检测到的文件路径（定位用）；没找到时为 null。 */
  path: string | null
}

export interface RuntimeEnvironmentStatus {
  /** `process.platform-process.arch`，例如 `darwin-arm64`。 */
  platform: string
  checkedAt: string
  components: RuntimeComponentStatus[]
}
