import type { OAuthProvider } from '@mb-browser/shared'
import { githubOAuthCredentials } from './env.js'

/**
 * ADR-023 §1：第三方登录按 provider 分派。新增提供方只需新增一个适配器。
 * 适配器只负责与提供方通信；state / PKCE / 账号逻辑都在 routes/auth-oauth.ts。
 * 提供方返回的 access token 只在 exchangeCode → fetchUser 之间存在于内存，不落库。
 */

export interface OAuthProviderUser {
  /** 提供方不可变的用户 id（GitHub 数字 id，转成字符串）。 */
  id: string
  login: string
  avatarUrl: string | null
  /** 提供方账号注册时间（ISO）；用于 trial.min_github_account_age_days。 */
  createdAt: string | null
}

export interface OAuthProviderAdapter {
  id: OAuthProvider
  name: string
  authorizeUrl: (input: { state: string, redirectUri: string, codeChallenge: string }) => string
  exchangeCode: (input: { code: string, redirectUri: string, codeVerifier: string }) => Promise<string>
  fetchUser: (accessToken: string) => Promise<OAuthProviderUser>
}

/** 与提供方通信失败（网络、非 2xx、返回 error、字段缺失）。路由映射为 oauth_provider_error。 */
export class OAuthProviderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OAuthProviderError'
  }
}

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_USER_URL = 'https://api.github.com/user'
/** GitHub API 要求带 User-Agent；用通用名，不带部署信息。 */
const GITHUB_USER_AGENT = 'mb-browser-api'
const PROVIDER_TIMEOUT_MS = 10_000

/** Workers 里把 fetch 存成对象属性再调用会报 Illegal invocation，默认值包一层。 */
const defaultFetch: typeof fetch = (input, init) => fetch(input, init)

export function createGitHubProvider(
  credentials: { clientId: string, clientSecret: string },
  fetchImpl: typeof fetch = defaultFetch,
): OAuthProviderAdapter {
  return {
    id: 'github',
    name: 'GitHub',
    authorizeUrl({ state, redirectUri, codeChallenge }) {
      const url = new URL(GITHUB_AUTHORIZE_URL)
      url.searchParams.set('client_id', credentials.clientId)
      url.searchParams.set('redirect_uri', redirectUri)
      url.searchParams.set('state', state)
      // 空 scope：只读公开资料（id / login / avatar / created_at），不申请任何权限
      url.searchParams.set('scope', '')
      url.searchParams.set('allow_signup', 'false')
      // 服务端与 GitHub 之间再做一层 PKCE（与客户端 ↔ API 的 PKCE 相互独立）
      url.searchParams.set('code_challenge', codeChallenge)
      url.searchParams.set('code_challenge_method', 'S256')
      return url.toString()
    },
    async exchangeCode({ code, redirectUri, codeVerifier }) {
      let res: Response
      try {
        res = await fetchImpl(GITHUB_TOKEN_URL, {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': GITHUB_USER_AGENT,
          },
          body: new URLSearchParams({
            client_id: credentials.clientId,
            client_secret: credentials.clientSecret,
            code,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier,
          }).toString(),
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        })
      }
      catch (err) {
        throw new OAuthProviderError(`GitHub token request failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!res.ok)
        throw new OAuthProviderError(`GitHub token endpoint returned ${res.status}`)
      // GitHub 出错时也返回 200 + { error, error_description }
      const body = await res.json().catch(() => null) as { access_token?: unknown, error?: unknown } | null
      if (!body || typeof body.access_token !== 'string' || !body.access_token)
        throw new OAuthProviderError(`GitHub token exchange failed: ${typeof body?.error === 'string' ? body.error : 'no access_token'}`)
      return body.access_token
    },
    async fetchUser(accessToken) {
      let res: Response
      try {
        res = await fetchImpl(GITHUB_USER_URL, {
          headers: {
            'Accept': 'application/vnd.github+json',
            'Authorization': `Bearer ${accessToken}`,
            'User-Agent': GITHUB_USER_AGENT,
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        })
      }
      catch (err) {
        throw new OAuthProviderError(`GitHub user request failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!res.ok)
        throw new OAuthProviderError(`GitHub user endpoint returned ${res.status}`)
      const body = await res.json().catch(() => null) as Record<string, unknown> | null
      const id = body?.id
      const login = body?.login
      if ((typeof id !== 'number' && typeof id !== 'string') || typeof login !== 'string' || !login)
        throw new OAuthProviderError('GitHub user response is missing id or login')
      return {
        id: String(id),
        login,
        avatarUrl: typeof body?.avatar_url === 'string' ? body.avatar_url : null,
        createdAt: typeof body?.created_at === 'string' ? body.created_at : null,
      }
    },
  }
}

/** 本部署已启用的提供方适配器；未知或未配置返回 null（→ oauth_disabled）。 */
export function getOAuthProvider(
  provider: string,
  env: Env,
  fetchImpl: typeof fetch = defaultFetch,
): OAuthProviderAdapter | null {
  if (provider === 'github') {
    const credentials = githubOAuthCredentials(env)
    return credentials ? createGitHubProvider(credentials, fetchImpl) : null
  }
  return null
}

export function listEnabledOAuthProviders(env: Env): Array<{ id: OAuthProvider, name: string }> {
  return githubOAuthCredentials(env) ? [{ id: 'github', name: 'GitHub' }] : []
}
