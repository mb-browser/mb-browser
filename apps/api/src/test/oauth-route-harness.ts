import { Hono } from 'hono'
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { computePkceChallenge, generateOAuthRandom, type OAuthClient } from '@mb-browser/shared'
import { authMiddleware } from '../middleware/auth.js'
import { apiErrorHandler } from '../middleware/error-handler.js'
import { hashPassword } from '../lib/password.js'
import { authRouter } from '../routes/auth.js'
import { createOAuthRouter } from '../routes/auth-oauth.js'
import { settingsRouter } from '../routes/settings.js'
import { usersRouter } from '../routes/users.js'
import { createTestD1, type TestD1 } from './sqlite-d1.js'
import { TEST_JWT_SECRET } from './auth-route-harness.js'

/**
 * ADR-023 OAuth 路由级夹具：真实 authMiddleware / JWT / 全部迁移的内存 SQLite，
 * GitHub 由注入的 fetch 模拟（token 端点 + /user）。
 */

export const ADMIN_ORIGIN = 'https://admin.example.com'
export const DESKTOP_REDIRECT = 'http://127.0.0.1:53682/oauth/callback'
export const ADMIN_REDIRECT = `${ADMIN_ORIGIN}/oauth-callback`
export const GITHUB_TOKEN = 'gho_test_access_token_never_persisted'

export interface FakeGitHubUser {
  id: number
  login: string
  avatar_url?: string
  created_at?: string
}

export interface FakeGitHub {
  /** callback 时 GitHub 返回的用户 */
  user: FakeGitHubUser
  /** 非空时 token 端点返回 `{ error }` */
  tokenError: string | null
  calls: Array<{ url: string, body?: string, authorization?: string | null }>
}

export interface OAuthFlowStart {
  res: Response
  serverState: string
  clientState: string
  verifier: string
  authorizeUrl: URL
}

export interface OAuthRouteHarness {
  d1: TestD1
  env: Env
  github: FakeGitHub
  request: (path: string, init?: RequestInit & { ip?: string, token?: string }) => Promise<Response>
  addUser: (username: string, password: string, role?: 'admin' | 'user') => Promise<string>
  passwordLogin: (username: string, password: string, audience?: 'admin' | 'client') => Promise<Response>
  start: (opts?: { client?: OAuthClient, redirectUri?: string, verifier?: string, ip?: string }) => Promise<OAuthFlowStart>
  callback: (serverState: string, query?: Record<string, string>) => Promise<Response>
  exchange: (code: string, verifier: string, machineId?: string) => Promise<Response>
  /** start → callback，返回回跳地址里的 code / error / state */
  authorize: (opts?: { client?: OAuthClient, redirectUri?: string }) => Promise<{ redirect: URL, verifier: string, clientState: string }>
  /** 完整登录：start → callback → exchange */
  oauthLogin: (opts?: { client?: OAuthClient, redirectUri?: string, machineId?: string }) => Promise<Response>
}

export function createOAuthRouteHarness(opts: { githubEnabled?: boolean, adminOrigin?: string | null } = {}): OAuthRouteHarness {
  const d1 = createTestD1()
  const env = {
    DB: d1,
    JWT_SECRET: TEST_JWT_SECRET,
    ...(opts.githubEnabled === false ? {} : { GITHUB_CLIENT_ID: 'test-client-id', GITHUB_CLIENT_SECRET: 'test-client-secret' }),
    ...(opts.adminOrigin === null ? {} : { ADMIN_ORIGIN: opts.adminOrigin ?? ADMIN_ORIGIN }),
  } as unknown as Env

  const github: FakeGitHub = {
    user: { id: 1001, login: 'Octo', avatar_url: 'https://avatars.example/1001', created_at: '2015-01-01T00:00:00Z' },
    tokenError: null,
    calls: [],
  }
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    github.calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined, authorization: headers.get('Authorization') })
    if (url === 'https://github.com/login/oauth/access_token') {
      if (github.tokenError)
        return Response.json({ error: github.tokenError })
      return Response.json({ access_token: GITHUB_TOKEN, token_type: 'bearer', scope: '' })
    }
    if (url === 'https://api.github.com/user') {
      if (headers.get('Authorization') !== `Bearer ${GITHUB_TOKEN}`)
        return new Response('bad credentials', { status: 401 })
      return Response.json(github.user)
    }
    return new Response('not found', { status: 404 })
  }

  const app = new Hono<{ Bindings: Env }>()
  app.onError(apiErrorHandler as never)
  app.use('/api/*', authMiddleware)
  app.route('/api/auth/oauth', createOAuthRouter({ fetch: fakeFetch }))
  app.route('/api/auth', authRouter)
  app.route('/api/admin/users', usersRouter)
  app.route('/api/admin/settings', settingsRouter)

  const request: OAuthRouteHarness['request'] = (path, init = {}) => {
    const { ip, token, ...rest } = init
    const headers = new Headers(rest.headers)
    if (token)
      headers.set('Authorization', `Bearer ${token}`)
    if (rest.body && !headers.has('Content-Type'))
      headers.set('Content-Type', 'application/json')
    // 默认是当前客户端；测旧客户端时显式传旧版本号
    if (!headers.has(API_PROTOCOL_HEADER))
      headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION))
    return Promise.resolve(app.request(`http://api.test${path}`, { ...rest, headers }, { ...env, CLIENT_IP: ip ?? '203.0.113.7' }))
  }

  const start: OAuthRouteHarness['start'] = async (o = {}) => {
    const verifier = o.verifier ?? generateOAuthRandom()
    const clientState = generateOAuthRandom()
    const qs = new URLSearchParams({
      client: o.client ?? 'desktop',
      redirect_uri: o.redirectUri ?? DESKTOP_REDIRECT,
      state: clientState,
      code_challenge: await computePkceChallenge(verifier),
      code_challenge_method: 'S256',
    })
    const res = await request(`/api/auth/oauth/github/start?${qs}`, { ip: o.ip })
    const location = res.headers.get('Location')
    const authorizeUrl = new URL(location ?? 'http://invalid/')
    return { res, serverState: authorizeUrl.searchParams.get('state') ?? '', clientState, verifier, authorizeUrl }
  }

  const callback: OAuthRouteHarness['callback'] = (serverState, query = { code: 'gh-auth-code' }) =>
    request(`/api/auth/oauth/github/callback?${new URLSearchParams({ state: serverState, ...query })}`)

  const exchange: OAuthRouteHarness['exchange'] = (code, verifier, machineId = 'machine-1') =>
    request('/api/auth/oauth/exchange', { method: 'POST', body: JSON.stringify({ code, codeVerifier: verifier, machineId }) })

  const authorize: OAuthRouteHarness['authorize'] = async (o = {}) => {
    const s = await start(o)
    if (s.res.status !== 302)
      throw new Error(`start failed: ${s.res.status} ${await s.res.text()}`)
    const cb = await callback(s.serverState)
    if (cb.status !== 302)
      throw new Error(`callback failed: ${cb.status} ${await cb.text()}`)
    return { redirect: new URL(cb.headers.get('Location')!), verifier: s.verifier, clientState: s.clientState }
  }

  return {
    d1,
    env,
    github,
    request,
    async addUser(username, password, role = 'user') {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      d1.raw.prepare(
        `INSERT INTO users (id, username, password_hash, role, permissions, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 'active', ?, ?)`,
      ).run(id, username, await hashPassword(password), role, now, now)
      return id
    },
    passwordLogin: (username, password, audience = 'client') => request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password, audience, clientType: audience === 'admin' ? 'admin' : 'desktop', machineId: 'pw-machine' }),
    }),
    start,
    callback,
    exchange,
    authorize,
    async oauthLogin(o = {}) {
      const { redirect, verifier } = await authorize(o)
      const code = redirect.searchParams.get('code')
      if (!code)
        throw new Error(`no code in redirect: ${redirect}`)
      return exchange(code, verifier, o.machineId)
    },
  }
}
