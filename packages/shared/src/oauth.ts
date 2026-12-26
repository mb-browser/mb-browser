/**
 * ADR-023：第三方登录（OAuth）与试用账号的共享类型。
 * 流程：start（302 到提供方）→ callback（302 回客户端，带一次性登录码）→ exchange（换会话）。
 */

export const OAUTH_PROVIDERS = ['github'] as const
export type OAuthProvider = typeof OAUTH_PROVIDERS[number]

export function isOAuthProvider(value: unknown): value is OAuthProvider {
  return typeof value === 'string' && (OAUTH_PROVIDERS as readonly string[]).includes(value)
}

/** 发起登录的一端；决定 redirect_uri 的校验规则，以及换取会话时的 audience / clientType。 */
export type OAuthClient = 'desktop' | 'admin'
export const OAUTH_CLIENTS: readonly OAuthClient[] = ['desktop', 'admin']

/** 一次性登录码有效期（秒）。 */
export const OAUTH_LOGIN_CODE_TTL_SECONDS = 60
/** start 写入的 state 记录有效期（秒）。 */
export const OAUTH_STATE_TTL_SECONDS = 600

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes)
    binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** RFC 7636：43 字符的 base64url 随机串（32 字节熵），可作 code_verifier 或 state。 */
export function generateOAuthRandom(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)))
}

/** RFC 7636 S256：BASE64URL(SHA-256(ASCII(code_verifier)))。服务端与各客户端共用。 */
export async function computePkceChallenge(codeVerifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
  return base64Url(new Uint8Array(digest))
}

/** RFC 7636 §4.1：verifier 为 43–128 个 unreserved 字符。 */
export const PKCE_VERIFIER_RE = /^[\w.~-]{43,128}$/
/** S256 的 challenge 恒为 43 个 base64url 字符。 */
export const PKCE_CHALLENGE_RE = /^[\w-]{43}$/

/** `GET /api/auth/oauth/providers`：只列出本部署已启用的提供方；空数组时客户端隐藏第三方登录按钮。 */
export interface OAuthProvidersResponse {
  providers: Array<{ id: OAuthProvider, name: string }>
}

/**
 * `GET /api/auth/oauth/:provider/start` 的查询参数（OAuth 惯例用 snake_case）。
 * code_challenge = BASE64URL(SHA-256(code_verifier))，只支持 S256。
 */
export interface OAuthStartQuery {
  client: OAuthClient
  redirect_uri: string
  state: string
  code_challenge: string
  code_challenge_method?: 'S256'
}

/**
 * callback 302 回 redirect_uri 时附带的查询参数。
 * 成功：`code` + `state`；失败：`error`（ApiErrorCode）+ `state`。
 */
export interface OAuthCallbackRedirectParams {
  code?: string
  error?: string
  state: string
}

/** `POST /api/auth/oauth/exchange`：用一次性登录码 + PKCE verifier 换取会话。 */
export interface OAuthExchangeInput {
  code: string
  codeVerifier: string
  machineId?: string
}

/**
 * `POST /api/auth/oauth/:provider/link`（需要 Bearer）：已登录用户绑定第三方身份。
 * 返回提供方授权地址，客户端用浏览器打开；回调后拿到的登录码交给 link/complete。
 */
export interface OAuthLinkStartInput {
  client: OAuthClient
  redirectUri: string
  state: string
  codeChallenge: string
}

export interface OAuthLinkStartResponse {
  authorizeUrl: string
}

/** `POST /api/auth/oauth/link/complete`（需要 Bearer）。 */
export interface OAuthLinkCompleteInput {
  code: string
  codeVerifier: string
}

export interface UserIdentityPublic {
  provider: OAuthProvider
  providerUserId: string
  login: string | null
  avatarUrl: string | null
  createdAt: string
  lastLoginAt: string | null
}

export interface OAuthLinkCompleteResponse {
  identity: UserIdentityPublic
}

// ---------------------------------------------------------------------------
// 试用配额（ADR-023 §5 / §6）
// ---------------------------------------------------------------------------

export const DEFAULT_TRIAL_MAX_BROWSERS = 2
export const DEFAULT_TRIAL_MAX_STORAGE_BYTES = 200 * 1024 * 1024
export const DEFAULT_TRIAL_DURATION_DAYS = 7
export const DEFAULT_TRIAL_MAX_PENDING = 50
export const DEFAULT_TRIAL_MIN_GITHUB_ACCOUNT_AGE_DAYS = 0

export interface TrialSettings {
  maxBrowsers: number
  maxStorageBytes: number
  durationDays: number
  allowPackageExport: boolean
  allowProxyProfiles: boolean
  /** 待审批账号上限；达到后新的第三方首次登录返回 trial_closed。 */
  maxPending: number
  /** 要求 GitHub 账号注册满 N 天；0 = 不限制。 */
  minGithubAccountAgeDays: number
}

/** `PUT /api/admin/settings/trial`：省略的字段不修改。 */
export type TrialSettingsInput = Partial<TrialSettings>

/** `POST /api/admin/users/:id/approve`。 */
export interface AdminUserApproveInput {
  /** 默认 true：按 trial.duration_days 开始试用期；false 直接转为正式账号。 */
  trial?: boolean
}

/**
 * `PUT /api/admin/users/:id/trial`：二选一。
 * - trialExpiresAt：ISO 时间设置到期；null 清空（转为正式账号）；
 * - extendDays：在 max(当前到期, 现在) 基础上延长。
 */
export interface AdminUserTrialInput {
  trialExpiresAt?: string | null
  extendDays?: number
}

/**
 * 构建变量 `VITE_PASSWORD_LOGIN`：登录页是否显示账号密码表单。
 * 默认显示（自建部署可以只用密码登录，ADR-023）；只有明确写 false / 0 / off / no 才隐藏，
 * 用于只开放 GitHub 登录的托管试用环境。这只是界面开关，服务端的密码登录接口不受影响。
 */
export function isPasswordLoginEnabled(raw: string | boolean | undefined | null): boolean {
  if (typeof raw === 'boolean')
    return raw
  const value = (raw ?? '').trim().toLowerCase()
  return !['false', '0', 'off', 'no'].includes(value)
}
