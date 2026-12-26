import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import {
  API_ROUTES,
  computePkceChallenge,
  generateOAuthRandom,
  isOAuthProvider,
  type OAuthExchangeInput,
  type OAuthProvider,
  type OAuthProvidersResponse,
} from '@mb-browser/shared'
import { postSessionRequest, SessionLoginError, type SessionLoginResult } from './session-login.js'

/**
 * ADR-023 Desktop 第三方登录（RFC 8252 回环重定向）：
 * 系统浏览器打开 start → 提供方授权 → API callback 302 回 `http://127.0.0.1:<port>/callback?code&state`
 * → 本地核对 state → `POST /api/auth/oauth/exchange`（code + PKCE verifier）换会话。
 */

export const OAUTH_LOGIN_TIMEOUT_MS = 5 * 60 * 1000
export const OAUTH_CALLBACK_PATH = '/callback'

/**
 * 本地产生的错误码；服务端错误码（account_pending / trial_closed / oauth_* …）原样透传。
 * 继承 SessionLoginError，shell 现有的登录错误映射可直接复用。
 */
export type OAuthLocalErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'oauth_state_mismatch'
  | 'oauth_callback_invalid'
  | 'oauth_listener_failed'
  | 'oauth_open_failed'

export class OAuthLoginError extends SessionLoginError {
  constructor(message: string, code: string, status = 0) {
    super(message, status, code)
    this.name = 'OAuthLoginError'
  }
}

export interface OAuthLoginResult extends SessionLoginResult {
  username: string
}

/** 回环监听器对单个请求的应答。 */
export interface OAuthLoopbackResponse {
  status: number
  html: string
}

export interface OAuthLoopbackListener {
  /** 实际监听的端口（以 0 启动时由系统分配）。 */
  port: number
  close: () => Promise<void>
}

/**
 * 可注入的回环监听器：只绑定 127.0.0.1，把每个请求的 method + 原始 URL 交给 handler，
 * 按返回值写 HTML 应答。生产用 node:http（createNodeLoopbackListener），测试用假实现。
 */
export type StartOAuthLoopbackListener = (
  handler: (request: { method: string, url: string }) => OAuthLoopbackResponse,
) => Promise<OAuthLoopbackListener>

export interface StartOAuthLoginOptions {
  apiBaseUrl: string
  provider?: OAuthProvider
  machineId?: string
  /** 在系统浏览器打开授权地址；由 shell 负责校验并打开（core 不依赖 Electron）。 */
  openExternal: (url: string) => Promise<void> | void
  startListener?: StartOAuthLoopbackListener
  fetch?: typeof fetch
  /** 用户取消。 */
  signal?: AbortSignal
  timeoutMs?: number
}

function trimBase(apiBaseUrl: string): string {
  return apiBaseUrl.replace(/\/$/, '')
}

/** 拉取本部署已启用的第三方登录提供方；未启用（404 oauth_disabled）视为空列表。 */
export async function fetchOAuthProviders(
  apiBaseUrl: string,
  options: { fetch?: typeof fetch, signal?: AbortSignal } = {},
): Promise<OAuthProvidersResponse> {
  const fetchImpl = options.fetch ?? fetch
  const endpoint = `${trimBase(apiBaseUrl)}${API_ROUTES.auth.oauth.providers}`
  let res: Response
  try {
    res = await fetchImpl(endpoint, { headers: { Accept: 'application/json' }, signal: options.signal })
  }
  catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new SessionLoginError(`Cannot reach API at ${endpoint}: ${detail}`, 0, 'api_unavailable')
  }
  if (res.status === 404)
    return { providers: [] }
  if (!res.ok)
    throw new SessionLoginError(`Failed to load sign-in providers (${res.status})`, res.status)
  const body = await res.json().catch(() => null) as Partial<OAuthProvidersResponse> | null
  const providers = Array.isArray(body?.providers)
    ? body.providers.filter(p => isOAuthProvider(p?.id) && typeof p.name === 'string')
    : []
  return { providers }
}

/** 常量时间比较 state；长度不同直接判否（state 长度本身不是秘密）。 */
export function oauthStateMatches(expected: string, actual: string | null): boolean {
  if (actual == null)
    return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** callback 里 `error` 只接受形如错误码的值，避免把任意查询串当作 code 往上传。 */
const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/

const PAGE_DONE = {
  title: 'MB Browser',
  heading: 'You can return to MB Browser now.',
  headingZh: '可以返回 MB Browser 了。',
  body: 'This tab can be closed. / 此页面可以关闭。',
}

const PAGE_FAILED = {
  title: 'MB Browser',
  heading: 'Sign-in did not complete. Return to MB Browser for details.',
  headingZh: '登录未完成，请返回 MB Browser 查看原因。',
  body: 'This tab can be closed. / 此页面可以关闭。',
}

/** 自包含页面：无外部资源、无脚本（监听器同时发 CSP default-src 'none'）。 */
export function renderOAuthCallbackPage(ok: boolean): string {
  const page = ok ? PAGE_DONE : PAGE_FAILED
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${page.title}</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;min-height:100vh;margin:0;align-items:center;justify-content:center;background:#f5f6f8;color:#1f2328}main{text-align:center;padding:2rem}h1{font-size:1.25rem;margin:.25rem 0}p{color:#59636e}</style>
</head><body><main><h1>${page.heading}</h1><h1>${page.headingZh}</h1><p>${page.body}</p></main></body></html>`
}

const NOT_FOUND_HTML = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Not found</title></head><body>Not found</body></html>'

/** 生产用监听器：node:http 绑定 127.0.0.1，端口由系统分配。 */
export const createNodeLoopbackListener: StartOAuthLoopbackListener = handler =>
  new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const { status, html } = handler({ method: req.method ?? 'GET', url: req.url ?? '/' })
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Connection': 'close',
      })
      res.end(html)
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('loopback listener has no port'))
        return
      }
      let closing: Promise<void> | undefined
      resolve({
        port: address.port,
        close: () => {
          closing ??= new Promise<void>((done) => {
            server.close(() => done())
            // 浏览器可能保持 keep-alive；应答已写完，直接断开，避免 close 挂住
            server.closeAllConnections()
          })
          return closing
        },
      })
    })
  })

type CallbackOutcome =
  | { kind: 'code', code: string }
  | { kind: 'error', code: string }

/**
 * 跑一次完整的 Desktop 第三方登录，返回会话（与口令登录同结构，另带 username）。
 * 监听器在任何结局下都会关闭；取消 → `cancelled`，超时 → `timeout`。
 */
export async function startOAuthLogin(options: StartOAuthLoginOptions): Promise<OAuthLoginResult> {
  const provider = options.provider ?? 'github'
  const signal = options.signal
  const timeoutMs = options.timeoutMs ?? OAUTH_LOGIN_TIMEOUT_MS
  const startListener = options.startListener ?? createNodeLoopbackListener
  const base = trimBase(options.apiBaseUrl)

  const cancelledError = () => new OAuthLoginError('OAuth sign-in cancelled', 'cancelled')
  if (signal?.aborted)
    throw cancelledError()

  const state = generateOAuthRandom()
  const codeVerifier = generateOAuthRandom()
  const codeChallenge = await computePkceChallenge(codeVerifier)

  let settle: ((outcome: CallbackOutcome) => void) | undefined
  let fail: ((err: unknown) => void) | undefined
  const callback = new Promise<CallbackOutcome>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  // 提前失败（如打不开浏览器）时没有人再 await callback，避免之后的 abort / 超时变成未处理的 rejection
  callback.catch(() => {})
  let finished = false

  const handler = (request: { method: string, url: string }): OAuthLoopbackResponse => {
    let url: URL
    try {
      url = new URL(request.url, 'http://127.0.0.1')
    }
    catch {
      return { status: 404, html: NOT_FOUND_HTML }
    }
    // 只认 GET /callback；favicon 等其他请求不结束流程
    if (request.method !== 'GET' || url.pathname !== OAUTH_CALLBACK_PATH)
      return { status: 404, html: NOT_FOUND_HTML }
    if (finished)
      return { status: 410, html: renderOAuthCallbackPage(false) }
    finished = true

    const params = url.searchParams
    if (!oauthStateMatches(state, params.get('state'))) {
      fail?.(new OAuthLoginError('OAuth state mismatch', 'oauth_state_mismatch'))
      return { status: 400, html: renderOAuthCallbackPage(false) }
    }
    const error = params.get('error')
    if (error) {
      settle?.({ kind: 'error', code: ERROR_CODE_RE.test(error) ? error : 'oauth_provider_error' })
      return { status: 200, html: renderOAuthCallbackPage(false) }
    }
    const code = params.get('code')
    if (!code || code.length > 256) {
      fail?.(new OAuthLoginError('OAuth callback has no code', 'oauth_callback_invalid'))
      return { status: 400, html: renderOAuthCallbackPage(false) }
    }
    settle?.({ kind: 'code', code })
    return { status: 200, html: renderOAuthCallbackPage(true) }
  }

  let listener: OAuthLoopbackListener
  try {
    listener = await startListener(handler)
  }
  catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new OAuthLoginError(`Cannot start loopback listener: ${detail}`, 'oauth_listener_failed')
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => fail?.(cancelledError())
  try {
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted)
      throw cancelledError()
    timer = setTimeout(() => fail?.(new OAuthLoginError('OAuth sign-in timed out', 'timeout')), timeoutMs)

    const query = new URLSearchParams({
      client: 'desktop',
      redirect_uri: `http://127.0.0.1:${listener.port}${OAUTH_CALLBACK_PATH}`,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    })
    const authorizeUrl = `${base}${API_ROUTES.auth.oauth.start(provider)}?${query.toString()}`
    try {
      await options.openExternal(authorizeUrl)
    }
    catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new OAuthLoginError(`Cannot open system browser: ${detail}`, 'oauth_open_failed')
    }

    const outcome = await callback
    if (outcome.kind === 'error')
      throw new OAuthLoginError(`OAuth sign-in failed: ${outcome.code}`, outcome.code)
    clearTimeout(timer)
    timer = undefined
    // 回调已到，关掉监听器再换会话
    await listener.close().catch(() => {})

    const payload: OAuthExchangeInput = { code: outcome.code, codeVerifier, machineId: options.machineId }
    let session: SessionLoginResult
    try {
      session = await postSessionRequest(`${base}${API_ROUTES.auth.oauth.exchange}`, { ...payload }, {
        fetch: options.fetch,
        signal,
      })
    }
    catch (err) {
      if (signal?.aborted)
        throw cancelledError()
      throw err
    }
    if (!session.username)
      throw new OAuthLoginError('Exchange response has no username', 'invalid_response')
    return { ...session, username: session.username }
  }
  finally {
    if (timer)
      clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    finished = true
    await listener.close().catch(() => {})
  }
}
