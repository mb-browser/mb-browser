import { Hono, type Context } from 'hono'
import {
  isOAuthProvider,
  LOG_EVENTS,
  OAUTH_CLIENTS,
  PKCE_CHALLENGE_RE,
  PKCE_VERIFIER_RE,
  type ApiErrorCode,
  type OAuthClient,
  type OAuthExchangeInput,
  type OAuthLinkCompleteInput,
  type OAuthLinkCompleteResponse,
  type OAuthLinkStartInput,
  type OAuthLinkStartResponse,
  type OAuthProvidersResponse,
} from '@mb-browser/shared'
import { getTokenTtlSeconds } from '../lib/app-settings.js'
import { getJwtSecret } from '../lib/env.js'
import { apiError, parseJsonObject } from '../lib/http.js'
import { apiLogger } from '../lib/logger.js'
import {
  buildClientRedirect,
  consumeStateRecord,
  createLoginCode,
  createStateRecord,
  findOrProvisionUser,
  identityLinkConflict,
  isValidClientState,
  linkIdentity,
  listUserIdentities,
  peekLoginCode,
  redeemLoginCode,
  unlinkIdentity,
  validateRedirectUri,
  type OAuthFlowRow,
} from '../lib/oauth-flow.js'
import {
  getOAuthProvider,
  listEnabledOAuthProviders,
  OAuthProviderError,
  type OAuthProviderAdapter,
  type OAuthProviderUser,
} from '../lib/oauth-providers.js'
import { isUsablePasswordHash } from '../lib/password.js'
import {
  requestClientIp,
  consumeD1Bucket,
  OAUTH_MAX_ATTEMPTS,
  OAUTH_WINDOW_MS,
  rateLimitIpKey,
} from '../lib/rate-limit.js'
import { createSession } from '../lib/session.js'
import { accountStateError, authFail, authOk, issueSessionTokens } from '../lib/session-tokens.js'
import { getTrialSettings } from '../lib/trial.js'
import { getUserById, isUserActive } from '../lib/users.js'
import { CLIENT_UPGRADE_MESSAGE, clientUpgradeRequired } from '../lib/client-protocol.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string, sid?: string }
  }
}

type Ctx = Context<AppEnv>

const MACHINE_ID_MAX_LENGTH = 256

export interface OAuthRouterDeps {
  /** 测试注入：替换与提供方通信用的 fetch。 */
  fetch?: typeof fetch
}

function noStore(c: Ctx): void {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
}

/** 按 IP 的令牌桶；返回 429 响应或 null。 */
async function rateLimit(c: Ctx, bucket: string): Promise<Response | null> {
  const ip = rateLimitIpKey(requestClientIp(c))
  const decision = await consumeD1Bucket(c.env.DB, `oauth:${bucket}:ip:${ip}`, Date.now(), OAUTH_WINDOW_MS, OAUTH_MAX_ATTEMPTS)
  if (decision.allowed)
    return null
  c.header('Retry-After', String(decision.retryAfterSeconds))
  return apiError(c, 429, 'rate_limited', 'Too many attempts')
}

/** 回调地址固定为 API 自己的 `/api/auth/oauth/<provider>/callback`（与 OAuth App 里登记的一致）。 */
function callbackUriFor(c: Ctx, provider: string): string {
  return `${new URL(c.req.url).origin}/api/auth/oauth/${provider}/callback`
}

function isOAuthClient(value: unknown): value is OAuthClient {
  return typeof value === 'string' && (OAUTH_CLIENTS as readonly string[]).includes(value)
}

interface StartParams {
  client: OAuthClient
  redirectUri: string
  state: string
  codeChallenge: string
}

function parseStartParams(
  c: Ctx,
  raw: { client: unknown, redirectUri: unknown, state: unknown, codeChallenge: unknown, method?: unknown },
): StartParams | Response {
  if (!isOAuthClient(raw.client))
    return apiError(c, 400, 'invalid_body', 'client must be desktop or admin')
  if (!isValidClientState(raw.state))
    return apiError(c, 400, 'invalid_body', 'state must be 8–512 visible ASCII characters')
  if (raw.method !== undefined && raw.method !== 'S256')
    return apiError(c, 400, 'invalid_body', 'Only the S256 code_challenge_method is supported')
  if (typeof raw.codeChallenge !== 'string' || !PKCE_CHALLENGE_RE.test(raw.codeChallenge))
    return apiError(c, 400, 'invalid_body', 'code_challenge must be a base64url S256 challenge')
  const redirectUri = validateRedirectUri(raw.client, raw.redirectUri, c.env)
  if (!redirectUri)
    return apiError(c, 400, 'oauth_invalid_redirect', 'redirect_uri is not allowed for this client')
  return { client: raw.client, redirectUri, state: raw.state, codeChallenge: raw.codeChallenge }
}

function requireProvider(c: Ctx, deps: OAuthRouterDeps): { id: 'github', adapter: OAuthProviderAdapter } | Response {
  const provider = c.req.param('provider') ?? ''
  const adapter = isOAuthProvider(provider) ? getOAuthProvider(provider, c.env, deps.fetch) : null
  if (!adapter)
    return apiError(c, 404, 'oauth_disabled', 'This sign-in provider is not enabled')
  return { id: adapter.id, adapter }
}

function redirectWithError(c: Ctx, flow: OAuthFlowRow, code: ApiErrorCode): Response {
  noStore(c)
  return c.redirect(buildClientRedirect(flow.redirect_uri, { error: code, state: flow.client_state }), 302)
}

export function createOAuthRouter(deps: OAuthRouterDeps = {}) {
  const router = new Hono<AppEnv>()

  router.get('/providers', (c) => {
    const body: OAuthProvidersResponse = { providers: listEnabledOAuthProviders(c.env) }
    return c.json(body)
  })

  /** 浏览器整页打开：校验参数后写 state 记录，302 到提供方授权页。 */
  router.get('/:provider/start', async (c) => {
    const limited = await rateLimit(c, 'start')
    if (limited)
      return limited
    const provider = requireProvider(c, deps)
    if (provider instanceof Response)
      return provider
    const params = parseStartParams(c, {
      client: c.req.query('client'),
      redirectUri: c.req.query('redirect_uri'),
      state: c.req.query('state'),
      codeChallenge: c.req.query('code_challenge'),
      method: c.req.query('code_challenge_method'),
    })
    if (params instanceof Response)
      return params
    const callbackUri = callbackUriFor(c, provider.id)
    const { state, providerChallenge } = await createStateRecord(c.env.DB, {
      provider: provider.id,
      client: params.client,
      intent: 'login',
      redirectUri: params.redirectUri,
      clientState: params.state,
      codeChallenge: params.codeChallenge,
      callbackUri,
    })
    noStore(c)
    return c.redirect(provider.adapter.authorizeUrl({ state, redirectUri: callbackUri, codeChallenge: providerChallenge }), 302)
  })

  /**
   * 已登录用户绑定第三方身份（ADR-023 §2）。浏览器跳转带不了 Bearer，
   * 所以这里用 JSON 返回授权地址，state 记录里记下发起绑定的用户。
   */
  router.post('/:provider/link', async (c) => {
    const actor = c.get('authUser')
    if (!actor)
      return apiError(c, 401, 'unauthorized', 'Unauthorized')
    const limited = await rateLimit(c, 'link')
    if (limited)
      return limited
    const provider = requireProvider(c, deps)
    if (provider instanceof Response)
      return provider
    const body = await parseJsonObject<Partial<Record<keyof OAuthLinkStartInput, unknown>>>(c)
    if (!body)
      return apiError(c, 400, 'invalid_body', 'Invalid JSON body')
    const params = parseStartParams(c, {
      client: body.client,
      redirectUri: body.redirectUri,
      state: body.state,
      codeChallenge: body.codeChallenge,
    })
    if (params instanceof Response)
      return params
    const callbackUri = callbackUriFor(c, provider.id)
    const { state, providerChallenge } = await createStateRecord(c.env.DB, {
      provider: provider.id,
      client: params.client,
      intent: 'link',
      redirectUri: params.redirectUri,
      clientState: params.state,
      codeChallenge: params.codeChallenge,
      callbackUri,
      userId: actor.sub,
    })
    const response: OAuthLinkStartResponse = {
      authorizeUrl: provider.adapter.authorizeUrl({ state, redirectUri: callbackUri, codeChallenge: providerChallenge }),
    }
    return c.json(response)
  })

  /** 提供方回调：消费 state，换取提供方身份，找到 / 新建账号，发一次性登录码并 302 回客户端。 */
  router.get('/:provider/callback', async (c) => {
    const limited = await rateLimit(c, 'callback')
    if (limited)
      return limited
    const provider = requireProvider(c, deps)
    if (provider instanceof Response)
      return provider
    noStore(c)

    const stateParam = c.req.query('state')
    const flow = stateParam ? await consumeStateRecord(c.env.DB, stateParam, provider.id) : null
    // 没有有效 state 就不知道该回跳到哪里，也不能信任任何参数：直接报错，不重定向
    if (!flow || !flow.provider_verifier || !flow.callback_uri) {
      apiLogger.warn(LOG_EVENTS.authOAuthFail, 'oauth callback with invalid state', { phase: 'auth', provider: provider.id, reason: 'state' })
      return apiError(c, 400, 'oauth_state_invalid', 'Sign-in request expired or invalid. Start again from the app.')
    }

    const providerError = c.req.query('error')
    const code = c.req.query('code')
    if (providerError || !code)
      return redirectWithError(c, flow, providerError === 'access_denied' ? 'oauth_access_denied' : 'oauth_provider_error')

    let identity: OAuthProviderUser
    try {
      const accessToken = await provider.adapter.exchangeCode({ code, redirectUri: flow.callback_uri, codeVerifier: flow.provider_verifier })
      identity = await provider.adapter.fetchUser(accessToken)
    }
    catch (err) {
      if (!(err instanceof OAuthProviderError))
        throw err
      apiLogger.warn(LOG_EVENTS.authOAuthFail, 'oauth provider exchange failed', { phase: 'auth', provider: provider.id, reason: 'provider', err })
      return redirectWithError(c, flow, 'oauth_provider_error')
    }

    let userId: string
    if (flow.intent === 'link') {
      const linkUser = flow.user_id ? await getUserById(c.env.DB, flow.user_id) : null
      if (!linkUser || !isUserActive(linkUser))
        return redirectWithError(c, flow, 'account_disabled')
      const conflict = await identityLinkConflict(c.env.DB, linkUser.id, provider.id, identity.id)
      if (conflict)
        return redirectWithError(c, flow, conflict)
      userId = linkUser.id
    }
    else {
      const settings = await getTrialSettings(c.env.DB)
      const provisioned = await findOrProvisionUser(c.env.DB, provider.id, identity, settings)
      if (!provisioned.ok) {
        apiLogger.warn(LOG_EVENTS.authOAuthFail, 'oauth sign-up refused', { phase: 'auth', provider: provider.id, reason: provisioned.code })
        return redirectWithError(c, flow, provisioned.code)
      }
      if (provisioned.created)
        apiLogger.info(LOG_EVENTS.authOAuthAccountCreated, 'pending account created from oauth', { phase: 'auth', provider: provider.id, userId: provisioned.userId })
      userId = provisioned.userId
    }

    const loginCode = await createLoginCode(c.env.DB, {
      provider: provider.id,
      client: flow.client,
      intent: flow.intent,
      redirectUri: flow.redirect_uri,
      clientState: flow.client_state,
      codeChallenge: flow.code_challenge,
      userId,
      identity: flow.intent === 'link' ? identity : undefined,
    })
    return c.redirect(buildClientRedirect(flow.redirect_uri, { code: loginCode, state: flow.client_state }), 302)
  })

  /** 一次性登录码 + PKCE verifier → 会话。响应结构与 POST /login 相同（{ success, data }）。 */
  router.post('/exchange', async (c) => {
    getJwtSecret(c.env)
    const ip = rateLimitIpKey(requestClientIp(c))
    const decision = await consumeD1Bucket(c.env.DB, `oauth:exchange:ip:${ip}`, Date.now(), OAUTH_WINDOW_MS, OAUTH_MAX_ATTEMPTS)
    if (!decision.allowed) {
      c.header('Retry-After', String(decision.retryAfterSeconds))
      return c.json(authFail('Too many attempts', 'rate_limited'), 429)
    }
    noStore(c)

    const body = await parseJsonObject<Partial<Record<keyof OAuthExchangeInput, unknown>>>(c)
    if (!body)
      return c.json(authFail('Invalid JSON body', 'invalid_body'), 400)
    if (typeof body.code !== 'string' || !body.code || body.code.length > 256
      || typeof body.codeVerifier !== 'string' || !PKCE_VERIFIER_RE.test(body.codeVerifier)
      || !(body.machineId === undefined || typeof body.machineId === 'string'))
      return c.json(authFail('Invalid request body', 'invalid_body'), 400)

    const nowMs = Date.now()
    // 过旧的客户端先拒绝、不消费登录码（与 /login 一致：版本检查先于任何有副作用的步骤）
    const pending = await peekLoginCode(c.env.DB, body.code, body.codeVerifier, 'login', nowMs)
    if (pending && clientUpgradeRequired(c, pending.client === 'admin' ? 'admin' : 'client'))
      return c.json(authFail(CLIENT_UPGRADE_MESSAGE, 'client_upgrade_required'), 426)
    const flow = await redeemLoginCode(c.env.DB, body.code, body.codeVerifier, 'login', nowMs)
    if (!flow?.user_id)
      return c.json(authFail('Sign-in code is invalid or expired', 'oauth_code_invalid'), 400)

    const user = await getUserById(c.env.DB, flow.user_id)
    if (!user)
      return c.json(authFail('Sign-in code is invalid or expired', 'oauth_code_invalid'), 400)
    const state = accountStateError(user, nowMs)
    if (state)
      return c.json(authFail(state.message, state.code), 403)

    const audience = flow.client === 'admin' ? 'admin' : 'client'
    if (audience === 'admin' && user.role !== 'admin')
      return c.json(authFail('Admin console is for administrators only. Use the desktop client to sign in.', 'admin_only'), 403)

    const ttlSeconds = await getTokenTtlSeconds(c.env.DB)
    const machineId = (body.machineId?.trim() || 'unknown').slice(0, MACHINE_ID_MAX_LENGTH)
    const session = await createSession(c.env.DB, {
      userId: user.id,
      clientType: flow.client,
      machineId,
      audience,
      ttlSeconds,
    })
    const data = await issueSessionTokens(user, c.env, session, ttlSeconds)
    apiLogger.info(LOG_EVENTS.authOAuthLoginSuccess, 'oauth login succeeded', {
      phase: 'auth',
      provider: flow.provider,
      userId: user.id,
      clientType: flow.client,
      audience,
    })
    return c.json(authOk(data))
  })

  /** 绑定的最后一步：登录码必须属于当前 Bearer 用户。 */
  router.post('/link/complete', async (c) => {
    const actor = c.get('authUser')
    if (!actor)
      return apiError(c, 401, 'unauthorized', 'Unauthorized')
    const limited = await rateLimit(c, 'exchange')
    if (limited)
      return limited
    const body = await parseJsonObject<Partial<Record<keyof OAuthLinkCompleteInput, unknown>>>(c)
    if (!body || typeof body.code !== 'string' || !body.code || body.code.length > 256
      || typeof body.codeVerifier !== 'string' || !PKCE_VERIFIER_RE.test(body.codeVerifier))
      return apiError(c, 400, 'invalid_body', 'code and codeVerifier are required')

    const flow = await redeemLoginCode(c.env.DB, body.code, body.codeVerifier, 'link')
    if (!flow || flow.user_id !== actor.sub || !flow.identity_json)
      return apiError(c, 400, 'oauth_code_invalid', 'Link code is invalid or expired')

    const identity = JSON.parse(flow.identity_json) as OAuthProviderUser
    // callback 之后到这里之间可能有人抢先绑定，写入前再查一次
    const conflict = await identityLinkConflict(c.env.DB, actor.sub, flow.provider, identity.id)
    if (conflict)
      return apiError(c, 409, conflict, conflict === 'oauth_identity_in_use' ? 'This account is already linked to another user' : 'A different account of this provider is already linked')
    try {
      const linked = await linkIdentity(c.env.DB, actor.sub, flow.provider, identity)
      apiLogger.info(LOG_EVENTS.authOAuthIdentityLinked, 'oauth identity linked', { phase: 'auth', provider: flow.provider, userId: actor.sub })
      const response: OAuthLinkCompleteResponse = { identity: linked }
      return c.json(response)
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes('UNIQUE'))
        return apiError(c, 409, 'oauth_identity_in_use', 'This account is already linked to another user')
      throw err
    }
  })

  router.get('/identities', async (c) => {
    const actor = c.get('authUser')
    if (!actor)
      return apiError(c, 401, 'unauthorized', 'Unauthorized')
    return c.json(await listUserIdentities(c.env.DB, actor.sub))
  })

  /** 解绑。账号没有可用口令时拒绝，否则解绑后就再也登录不了。 */
  router.delete('/identities/:provider', async (c) => {
    const actor = c.get('authUser')
    if (!actor)
      return apiError(c, 401, 'unauthorized', 'Unauthorized')
    const user = await getUserById(c.env.DB, actor.sub)
    if (!user)
      return apiError(c, 401, 'unauthorized', 'Unauthorized')
    if (!isUsablePasswordHash(user.password_hash))
      return apiError(c, 409, 'oauth_unlink_forbidden', 'Set a password before unlinking your only sign-in method')
    if (!(await unlinkIdentity(c.env.DB, actor.sub, c.req.param('provider'))))
      return apiError(c, 404, 'oauth_identity_not_found', 'No linked account for this provider')
    return c.json({ ok: true })
  })

  return router
}

export const oauthRouter = createOAuthRouter()
