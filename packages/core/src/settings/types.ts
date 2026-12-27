import type { AppLocale } from '@mb-browser/shared'

/** locale 的来源：用户显式选择 / 跟随系统。缺省表示旧版本默认值或从未选择。 */
export type LocaleSource = 'user' | 'system'

export interface AppSettings {
  apiBaseUrl: string
  machineId: string
  /** Desktop shell 的 UI 语言（与 CLI 共用设置文件）。 */
  locale?: AppLocale
  /**
   * locale 的写入来源；缺省表示旧版本默认值或从未选择。
   * 用于识别「旧版本曾写死 zh」的一次性迁移提示。
   */
  localeSource?: LocaleSource
  /** POST /login 得到的 JWT —— 按用户会话（替代旧的全局 API_TOKEN）。 */
  accessToken?: string
  refreshToken?: string
  accessTokenExpiresAt?: number
  /** 最近一次成功登录的用户名（仅展示）。 */
  username?: string
  /** 登录系统时自动启动（后台接收消息通知）。 */
  launchAtLogin?: boolean
  /** 用户同意后，崩溃时自动上传最近日志诊断包（默认关闭）。 */
  diagnosticsUpload?: boolean
  /** 用户点了「忽略此版本」的客户端版本；不比它新的发布不再提示。 */
  dismissedUpdateVersion?: string
  /**
   * ADR-025：Desktop 用户选择的自建服务器（规范化后的地址）；缺省用构建期地址。
   * 只有 Desktop 读写，CLI 用自己的 apiBaseUrl。
   */
  serverUrl?: string
  /** 当前令牌签发方的地址；与 Desktop 当前服务器不一致时令牌视为不存在，不会被带去别的服务器。 */
  sessionApiBaseUrl?: string
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  apiBaseUrl: 'http://127.0.0.1:8787',
  machineId: '',
  launchAtLogin: false,
  diagnosticsUpload: false,
}

export interface SettingsStore {
  get(): AppSettings
  update(partial: Partial<AppSettings>): AppSettings
  /** 从持久化介质重新读取（另一个进程可能已写入新 token）；纯内存实现可不提供。 */
  reload?(): AppSettings
  /**
   * 会话失效时的清理。提供时由 store 自己决定清什么（CLI 只清自己的会话文件）；
   * 传入 `failedRefreshToken` 时为「比较后清除」——持久化的 refresh token 已不是它就不动（另一个进程刚轮换过）。
   */
  clearSession?(failedRefreshToken?: string): void
}
