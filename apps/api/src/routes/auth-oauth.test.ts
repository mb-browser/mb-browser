import { beforeEach, describe, expect, it, vi } from 'vitest'
import { API_PROTOCOL_HEADER, generateOAuthRandom } from '@mb-browser/shared'
import { UNUSABLE_PASSWORD_HASH, verifyPassword } from '../lib/password.js'
import {
  ADMIN_REDIRECT,
  createOAuthRouteHarness,
  DESKTOP_REDIRECT,
  GITHUB_TOKEN,
  type OAuthRouteHarness,
} from '../test/oauth-route-harness.js'

// 口令失败延迟 400ms 会拖慢用例
vi.mock('../lib/rate-limit.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/rate-limit.js')>()
  return { ...mod, sleep: async () => {} }
})

type TokenData = { accessToken: string, refreshToken: string, username: string, roles: string[] }

async function tokens(res: Response): Promise<TokenData> {
  const body = await res.json() as { data: TokenData }
  expect(res.status, JSON.stringify(body)).toBe(200)
  return body.data
}

async function errorCode(res: Response): Promise<string | undefined> {
  return (await res.json() as { code?: string }).code
}

let h: OAuthRouteHarness

const userRow = (username: string) => h.d1.raw.prepare('SELECT * FROM users WHERE username = ?').get(username) as Record<string, unknown> | undefined

async function adminToken(): Promise<string> {
  if (!userRow('root'))
    await h.addUser('root', 'Root-Password-123', 'admin')
  return (await tokens(await h.passwordLogin('root', 'Root-Password-123', 'admin'))).accessToken
}

async function approve(username: string, body: Record<string, unknown> = {}): Promise<Response> {
  const id = userRow(username)!.id as string
  return h.request(`/api/admin/users/${id}/approve`, { method: 'POST', token: await adminToken(), body: JSON.stringify(body) })
}

beforeEach(() => {
  h = createOAuthRouteHarness()
})

describe('providers and deployment switch', () => {
  it('lists GitHub when both secrets are configured', async () => {
    const res = await h.request('/api/auth/oauth/providers')
    expect(await res.json()).toEqual({ providers: [{ id: 'github', name: 'GitHub' }] })
  })

  it('without secrets: empty provider list, start/callback return oauth_disabled', async () => {
    h = createOAuthRouteHarness({ githubEnabled: false })
    expect(await (await h.request('/api/auth/oauth/providers')).json()).toEqual({ providers: [] })
    const s = await h.start()
    expect(s.res.status).toBe(404)
    expect(await errorCode(s.res)).toBe('oauth_disabled')
    const cb = await h.callback('whatever')
    expect(cb.status).toBe(404)
    expect(await errorCode(cb)).toBe('oauth_disabled')
  })

  it('unknown providers are disabled', async () => {
    const res = await h.request('/api/auth/oauth/google/start?client=desktop')
    expect(res.status).toBe(404)
    expect(await errorCode(res)).toBe('oauth_disabled')
  })
})

describe('start', () => {
  it('redirects to GitHub with the API callback, a server-side state and S256 PKCE', async () => {
    const s = await h.start()
    expect(s.res.status).toBe(302)
    expect(s.res.headers.get('Cache-Control')).toBe('no-store')
    expect(s.authorizeUrl.origin + s.authorizeUrl.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(s.authorizeUrl.searchParams.get('client_id')).toBe('test-client-id')
    expect(s.authorizeUrl.searchParams.get('redirect_uri')).toBe('http://api.test/api/auth/oauth/github/callback')
    expect(s.authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')
    // 发给 GitHub 的 state 是服务端生成的，不是客户端的 state
    expect(s.serverState).not.toBe(s.clientState)
    expect(s.serverState).toHaveLength(43)
    const row = h.d1.raw.prepare('SELECT kind, client, redirect_uri, client_state FROM oauth_flows WHERE id = ?').get(s.serverState)
    expect(row).toEqual({ kind: 'state', client: 'desktop', redirect_uri: DESKTOP_REDIRECT, client_state: s.clientState })
  })

  it.each([
    ['desktop', 'http://localhost:53682/cb'],
    ['desktop', 'https://127.0.0.1:53682/cb'],
    ['desktop', 'http://127.0.0.1/cb'],
    ['desktop', 'http://127.0.0.1:53682/cb#frag'],
    ['desktop', 'http://user:pw@127.0.0.1:53682/cb'],
    ['desktop', 'http://127.0.0.2:53682/cb'],
    ['desktop', 'https://evil.example/cb'],
    ['admin', 'https://evil.example/oauth-callback'],
    ['admin', 'https://admin.example.com.evil.example/cb'],
    ['admin', 'http://admin.example.com/cb'],
    ['admin', DESKTOP_REDIRECT],
    ['desktop', 'not a url'],
  ] as const)('rejects redirect_uri for %s: %s', async (client, redirectUri) => {
    const s = await h.start({ client, redirectUri })
    expect(s.res.status).toBe(400)
    expect(await errorCode(s.res)).toBe('oauth_invalid_redirect')
  })

  it('admin redirect needs a configured ADMIN_ORIGIN', async () => {
    h = createOAuthRouteHarness({ adminOrigin: null })
    const s = await h.start({ client: 'admin', redirectUri: ADMIN_REDIRECT })
    expect(await errorCode(s.res)).toBe('oauth_invalid_redirect')
  })

  it('rejects a plain or malformed code_challenge and a bad client', async () => {
    let res = await h.request(`/api/auth/oauth/github/start?client=desktop&redirect_uri=${encodeURIComponent(DESKTOP_REDIRECT)}&state=abcdefgh12345&code_challenge=short`)
    expect(res.status).toBe(400)
    res = await h.request(`/api/auth/oauth/github/start?client=desktop&redirect_uri=${encodeURIComponent(DESKTOP_REDIRECT)}&state=abcdefgh12345&code_challenge=${'a'.repeat(43)}&code_challenge_method=plain`)
    expect(res.status).toBe(400)
    res = await h.request(`/api/auth/oauth/github/start?client=cli&redirect_uri=${encodeURIComponent(DESKTOP_REDIRECT)}&state=abcdefgh12345&code_challenge=${'a'.repeat(43)}`)
    expect(res.status).toBe(400)
  })

  it('is rate limited per IP', async () => {
    for (let i = 0; i < 20; i++)
      expect((await h.start({ ip: '198.51.100.9' })).res.status).toBe(302)
    const blocked = await h.start({ ip: '198.51.100.9' })
    expect(blocked.res.status).toBe(429)
    expect((await h.start({ ip: '198.51.100.10' })).res.status).toBe(302)
  })
})

describe('first GitHub sign-in creates a pending account', () => {
  it('callback redirects back with a one-time code; exchange returns account_pending without a session', async () => {
    const { redirect, verifier, clientState } = await h.authorize()
    expect(redirect.origin + redirect.pathname).toBe(DESKTOP_REDIRECT)
    expect(redirect.searchParams.get('state')).toBe(clientState)
    const code = redirect.searchParams.get('code')!
    expect(code).toHaveLength(43)

    const user = userRow('gh-octo')!
    expect(user).toMatchObject({ role: 'user', status: 'pending', avatar: 'https://avatars.example/1001', nickname: 'Octo', trial_expires_at: null })
    expect(user.password_hash).toBe(UNUSABLE_PASSWORD_HASH)
    expect(h.d1.raw.prepare('SELECT provider, provider_user_id, user_id, login FROM user_identities').all())
      .toEqual([{ provider: 'github', provider_user_id: '1001', user_id: user.id, login: 'Octo' }])

    const res = await h.exchange(code, verifier)
    expect(res.status).toBe(403)
    expect(await errorCode(res)).toBe('account_pending')
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
  })

  it('never persists the GitHub access token and sends the server PKCE verifier to GitHub', async () => {
    await h.authorize()
    const tokenCall = h.github.calls.find(call => call.url.endsWith('/access_token'))!
    const sent = new URLSearchParams(tokenCall.body)
    expect(sent.get('client_secret')).toBe('test-client-secret')
    expect(sent.get('redirect_uri')).toBe('http://api.test/api/auth/oauth/github/callback')
    expect(sent.get('code_verifier')).toMatch(/^[\w-]{43}$/)
    const dump = JSON.stringify([
      h.d1.raw.prepare('SELECT * FROM oauth_flows').all(),
      h.d1.raw.prepare('SELECT * FROM user_identities').all(),
      h.d1.raw.prepare('SELECT * FROM users').all(),
    ])
    expect(dump).not.toContain(GITHUB_TOKEN)
  })

  it('username collisions get a short random suffix', async () => {
    await h.addUser('GH-Octo', 'Some-Password-123')
    await h.authorize()
    const rows = h.d1.raw.prepare(`SELECT username FROM users WHERE username LIKE 'gh-octo-%'`).all() as Array<{ username: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.username).toMatch(/^gh-octo-[a-z0-9]{4}$/)
  })

  it('the unusable password hash never verifies and password login fails', async () => {
    await h.authorize()
    expect(await verifyPassword('anything', UNUSABLE_PASSWORD_HASH)).toBe(false)
    expect(await verifyPassword(UNUSABLE_PASSWORD_HASH, UNUSABLE_PASSWORD_HASH)).toBe(false)
    // 先放行，确保失败原因是口令而不是 pending
    expect((await approve('gh-octo')).status).toBe(200)
    // 登录口按 IP 每分钟 5 次（放行时 admin 已用掉 1 次）
    for (const password of [UNUSABLE_PASSWORD_HASH, 'Long-Enough-Password-1']) {
      const res = await h.passwordLogin('gh-octo', password)
      expect(res.status).toBe(401)
      expect(await errorCode(res)).toBe('invalid_credentials')
    }
  })

  it('trial.max_pending caps auto-created accounts (trial_closed)', async () => {
    const admin = await adminToken()
    expect((await h.request('/api/admin/settings/trial', { method: 'PUT', token: admin, body: JSON.stringify({ maxPending: 1 }) })).status).toBe(200)
    await h.authorize()
    h.github.user = { id: 2002, login: 'second', created_at: '2015-01-01T00:00:00Z' }
    const { redirect } = await h.authorize()
    expect(redirect.searchParams.get('error')).toBe('trial_closed')
    expect(redirect.searchParams.get('code')).toBeNull()
    expect(userRow('gh-second')).toBeUndefined()
    // 已有身份的人不受上限影响
    h.github.user = { id: 1001, login: 'Octo' }
    expect((await h.authorize()).redirect.searchParams.get('code')).toBeTruthy()
  })

  it('trial.min_github_account_age_days rejects young GitHub accounts', async () => {
    h.d1.raw.prepare(`INSERT INTO app_settings (key, value) VALUES ('trial.min_github_account_age_days', '30')`).run()
    h.github.user = { id: 3003, login: 'fresh', created_at: new Date(Date.now() - 86_400_000).toISOString() }
    const { redirect } = await h.authorize()
    expect(redirect.searchParams.get('error')).toBe('oauth_account_too_new')
    expect(userRow('gh-fresh')).toBeUndefined()
  })

  it('user cancelling at GitHub and token errors redirect back with an error code', async () => {
    let s = await h.start()
    let cb = await h.callback(s.serverState, { error: 'access_denied' })
    expect(cb.status).toBe(302)
    let loc = new URL(cb.headers.get('Location')!)
    expect(loc.searchParams.get('error')).toBe('oauth_access_denied')
    expect(loc.searchParams.get('state')).toBe(s.clientState)

    h.github.tokenError = 'bad_verification_code'
    s = await h.start()
    cb = await h.callback(s.serverState)
    loc = new URL(cb.headers.get('Location')!)
    expect(loc.searchParams.get('error')).toBe('oauth_provider_error')
  })
})

describe('state and login code integrity', () => {
  it('unknown, reused or expired state is rejected without redirecting', async () => {
    let cb = await h.callback('not-a-real-state')
    expect(cb.status).toBe(400)
    expect(cb.headers.get('Location')).toBeNull()
    expect(await errorCode(cb)).toBe('oauth_state_invalid')

    const s = await h.start()
    expect((await h.callback(s.serverState)).status).toBe(302)
    cb = await h.callback(s.serverState)
    expect(await errorCode(cb)).toBe('oauth_state_invalid')

    const expired = await h.start()
    h.d1.raw.prepare('UPDATE oauth_flows SET expires_at = ? WHERE id = ?').run(Date.now() - 1, expired.serverState)
    expect(await errorCode(await h.callback(expired.serverState))).toBe('oauth_state_invalid')
  })

  it('PKCE mismatch is rejected and does not burn the code', async () => {
    const { redirect, verifier } = await h.authorize()
    expect((await approve('gh-octo')).status).toBe(200)
    const code = redirect.searchParams.get('code')!
    const wrong = await h.exchange(code, generateOAuthRandom())
    expect(wrong.status).toBe(400)
    expect(await errorCode(wrong)).toBe('oauth_code_invalid')
    await tokens(await h.exchange(code, verifier))
  })

  it('an outdated client gets 426 without burning the code', async () => {
    const { redirect, verifier } = await h.authorize()
    expect((await approve('gh-octo')).status).toBe(200)
    const code = redirect.searchParams.get('code')!
    const old = await h.request('/api/auth/oauth/exchange', {
      method: 'POST',
      headers: { [API_PROTOCOL_HEADER]: '1' },
      body: JSON.stringify({ code, codeVerifier: verifier, machineId: 'm' }),
    })
    expect(old.status).toBe(426)
    expect(await errorCode(old)).toBe('client_upgrade_required')
    // 升级后的客户端（同一次授权）仍能完成登录
    await tokens(await h.exchange(code, verifier))
  })

  it('a login code works once and only for 60 seconds', async () => {
    await h.authorize()
    expect((await approve('gh-octo')).status).toBe(200)
    const first = await h.authorize()
    const code = first.redirect.searchParams.get('code')!
    await tokens(await h.exchange(code, first.verifier))
    const replay = await h.exchange(code, first.verifier)
    expect(await errorCode(replay)).toBe('oauth_code_invalid')

    const second = await h.authorize()
    h.d1.raw.prepare(`UPDATE oauth_flows SET expires_at = ? WHERE kind = 'code' AND consumed_at IS NULL`).run(Date.now() - 1)
    expect(await errorCode(await h.exchange(second.redirect.searchParams.get('code')!, second.verifier))).toBe('oauth_code_invalid')
    const ttl = h.d1.raw.prepare(`SELECT MAX(expires_at - created_at) AS ttl FROM oauth_flows WHERE kind = 'code'`).get() as { ttl: number }
    expect(ttl.ttl).toBe(60_000)
  })

  it('rejects malformed exchange bodies', async () => {
    const res = await h.request('/api/auth/oauth/exchange', { method: 'POST', body: JSON.stringify({ code: 'x', codeVerifier: 'short' }) })
    expect(res.status).toBe(400)
    expect(await errorCode(res)).toBe('invalid_body')
  })
})

describe('approval, trial and sessions', () => {
  it('approve → active with a 7-day trial; GitHub login then issues a desktop session', async () => {
    await h.authorize()
    const res = await approve('gh-octo')
    expect(res.status).toBe(200)
    const body = await res.json() as { status: string, trialExpiresAt: string, identities: unknown[] }
    expect(body.status).toBe('active')
    expect(body.identities).toEqual([{ provider: 'github', login: 'Octo' }])
    const days = (Date.parse(body.trialExpiresAt) - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.99)
    expect(days).toBeLessThanOrEqual(7)

    const t = await tokens(await h.oauthLogin({ machineId: 'desk-9' }))
    expect(t.username).toBe('gh-octo')
    expect(h.d1.raw.prepare(`SELECT client_type, machine_id, audience FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = 'gh-octo')`).all())
      .toEqual([{ client_type: 'desktop', machine_id: 'desk-9', audience: 'client' }])
    const me = await h.request('/api/auth/me', { token: t.accessToken })
    expect(me.status).toBe(200)
    expect(await me.json()).toMatchObject({ username: 'gh-octo', status: 'active', trialExpiresAt: body.trialExpiresAt })
    // refresh 仍按 ADR-017 工作
    const refreshed = await h.request('/api/auth/refresh-token', { method: 'POST', body: JSON.stringify({ refreshToken: t.refreshToken }) })
    await tokens(refreshed)
  })

  it('approve with trial=false makes a regular account; approving twice is user_not_pending', async () => {
    await h.authorize()
    const res = await approve('gh-octo', { trial: false })
    expect(await res.json()).toMatchObject({ status: 'active', trialExpiresAt: null })
    const again = await approve('gh-octo')
    expect(again.status).toBe(409)
    expect(await errorCode(again)).toBe('user_not_pending')
  })

  it('reject → disabled; later GitHub sign-ins get account_disabled', async () => {
    await h.authorize()
    const id = userRow('gh-octo')!.id as string
    const res = await h.request(`/api/admin/users/${id}/reject`, { method: 'POST', token: await adminToken() })
    expect(await res.json()).toMatchObject({ status: 'disabled' })
    expect(await errorCode(await h.oauthLogin())).toBe('account_disabled')
  })

  it('admin list filters pending accounts', async () => {
    await h.authorize()
    const admin = await adminToken()
    const res = await h.request('/api/admin/users?status=pending', { token: admin })
    const list = await res.json() as Array<{ username: string, status: string }>
    expect(list.map(u => u.username)).toEqual(['gh-octo'])
    expect((await h.request('/api/admin/users?status=bogus', { token: admin })).status).toBe(400)
    // pending 只能由系统产生，PUT 不能写入
    const put = await h.request(`/api/admin/users/${userRow('root')!.id as string}`, { method: 'PUT', token: admin, body: JSON.stringify({ status: 'pending' }) })
    expect(put.status).toBe(400)
  })

  it('expired trials get trial_expired on every path; extend restores access; clear makes a regular account', async () => {
    await h.authorize()
    await approve('gh-octo')
    const t = await tokens(await h.oauthLogin())
    const id = userRow('gh-octo')!.id as string
    h.d1.raw.prepare('UPDATE users SET trial_expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id)

    const me = await h.request('/api/auth/me', { token: t.accessToken })
    expect(me.status).toBe(403)
    expect(await errorCode(me)).toBe('trial_expired')
    const refreshed = await h.request('/api/auth/refresh-token', { method: 'POST', body: JSON.stringify({ refreshToken: t.refreshToken }) })
    expect(await errorCode(refreshed)).toBe('trial_expired')
    expect(await errorCode(await h.oauthLogin())).toBe('trial_expired')
    // 到期后仍能退出登录
    expect((await h.request('/api/auth/logout', { method: 'POST', token: t.accessToken })).status).toBe(200)

    const admin = await adminToken()
    const extended = await h.request(`/api/admin/users/${id}/trial`, { method: 'PUT', token: admin, body: JSON.stringify({ extendDays: 3 }) })
    const extendedBody = await extended.json() as { trialExpiresAt: string }
    expect(Date.parse(extendedBody.trialExpiresAt)).toBeGreaterThan(Date.now() + 2.9 * 86_400_000)
    await tokens(await h.oauthLogin())

    const cleared = await h.request(`/api/admin/users/${id}/trial`, { method: 'PUT', token: admin, body: JSON.stringify({ trialExpiresAt: null }) })
    expect(await cleared.json()).toMatchObject({ trialExpiresAt: null })
    const bad = await h.request(`/api/admin/users/${id}/trial`, { method: 'PUT', token: admin, body: JSON.stringify({ trialExpiresAt: null, extendDays: 1 }) })
    expect(bad.status).toBe(400)
  })

  it('password login reports account_pending for pending accounts that have a password', async () => {
    await h.authorize()
    const admin = await adminToken()
    const id = userRow('gh-octo')!.id as string
    expect((await h.request(`/api/admin/users/${id}`, { method: 'PUT', token: admin, body: JSON.stringify({ password: 'Fresh-Password-123' }) })).status).toBe(200)
    const res = await h.passwordLogin('gh-octo', 'Fresh-Password-123')
    expect(res.status).toBe(403)
    expect(await errorCode(res)).toBe('account_pending')
  })

  it('admin client: only admins; redirect goes to the configured admin origin with audience=admin', async () => {
    await h.authorize()
    await approve('gh-octo')
    const denied = await h.oauthLogin({ client: 'admin', redirectUri: ADMIN_REDIRECT })
    expect(denied.status).toBe(403)
    expect(await errorCode(denied)).toBe('admin_only')

    h.d1.raw.prepare(`UPDATE users SET role = 'admin' WHERE username = 'gh-octo'`).run()
    const { redirect, verifier } = await h.authorize({ client: 'admin', redirectUri: ADMIN_REDIRECT })
    expect(redirect.origin + redirect.pathname).toBe(ADMIN_REDIRECT)
    await tokens(await h.exchange(redirect.searchParams.get('code')!, verifier, 'browser-tab'))
    expect(h.d1.raw.prepare(`SELECT client_type, audience FROM sessions WHERE machine_id = 'browser-tab'`).get())
      .toEqual({ client_type: 'admin', audience: 'admin' })
  })
})

describe('linking a GitHub identity to an existing account', () => {
  async function linkStart(token: string, verifier: string) {
    const { computePkceChallenge } = await import('@mb-browser/shared')
    const clientState = generateOAuthRandom()
    const res = await h.request('/api/auth/oauth/github/link', {
      method: 'POST',
      token,
      body: JSON.stringify({ client: 'desktop', redirectUri: DESKTOP_REDIRECT, state: clientState, codeChallenge: await computePkceChallenge(verifier) }),
    })
    return { res, clientState }
  }

  async function linkFlow(token: string) {
    const verifier = generateOAuthRandom()
    const { res, clientState } = await linkStart(token, verifier)
    expect(res.status).toBe(200)
    const { authorizeUrl } = await res.json() as { authorizeUrl: string }
    const cb = await h.callback(new URL(authorizeUrl).searchParams.get('state')!)
    expect(cb.status).toBe(302)
    const redirect = new URL(cb.headers.get('Location')!)
    expect(redirect.searchParams.get('state')).toBe(clientState)
    return { redirect, verifier }
  }

  const complete = (token: string, code: string, verifier: string) =>
    h.request('/api/auth/oauth/link/complete', { method: 'POST', token, body: JSON.stringify({ code, codeVerifier: verifier }) })

  it('requires a bearer token', async () => {
    const res = await h.request('/api/auth/oauth/github/link', { method: 'POST', body: '{}' })
    expect(res.status).toBe(401)
  })

  it('links, then GitHub sign-in lands in the existing account; no pending account is created', async () => {
    await h.addUser('alice', 'Alice-Password-123')
    const alice = await tokens(await h.passwordLogin('alice', 'Alice-Password-123'))
    const { redirect, verifier } = await linkFlow(alice.accessToken)
    // 回调阶段还没写入身份
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM user_identities').get()).toEqual({ n: 0 })
    // 绑定码不能拿去登录
    expect(await errorCode(await h.exchange(redirect.searchParams.get('code')!, verifier))).toBe('oauth_code_invalid')

    const { redirect: r2, verifier: v2 } = await linkFlow(alice.accessToken)
    const res = await complete(alice.accessToken, r2.searchParams.get('code')!, v2)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ identity: { provider: 'github', providerUserId: '1001', login: 'Octo' } })

    const t = await tokens(await h.oauthLogin())
    expect(t.username).toBe('alice')
    expect(userRow('gh-octo')).toBeUndefined()
    const identities = await h.request('/api/auth/oauth/identities', { token: t.accessToken })
    expect(await identities.json()).toMatchObject([{ provider: 'github', login: 'Octo' }])
  })

  it('a link code only completes for the user who started it', async () => {
    await h.addUser('alice', 'Alice-Password-123')
    await h.addUser('mallory', 'Mallory-Password-123')
    const alice = await tokens(await h.passwordLogin('alice', 'Alice-Password-123'))
    const mallory = await tokens(await h.passwordLogin('mallory', 'Mallory-Password-123'))
    const { redirect, verifier } = await linkFlow(alice.accessToken)
    const res = await complete(mallory.accessToken, redirect.searchParams.get('code')!, verifier)
    expect(await errorCode(res)).toBe('oauth_code_invalid')
  })

  it('a GitHub identity already owned by another account cannot be linked', async () => {
    await h.authorize() // gh-octo 拥有 1001
    await h.addUser('alice', 'Alice-Password-123')
    const alice = await tokens(await h.passwordLogin('alice', 'Alice-Password-123'))
    const { redirect } = await linkFlow(alice.accessToken)
    expect(redirect.searchParams.get('error')).toBe('oauth_identity_in_use')
  })

  it('unlink: refused for OAuth-only accounts, allowed when a password exists', async () => {
    await h.addUser('alice', 'Alice-Password-123')
    const alice = await tokens(await h.passwordLogin('alice', 'Alice-Password-123'))
    const { redirect, verifier } = await linkFlow(alice.accessToken)
    expect((await complete(alice.accessToken, redirect.searchParams.get('code')!, verifier)).status).toBe(200)
    expect((await h.request('/api/auth/oauth/identities/github', { method: 'DELETE', token: alice.accessToken })).status).toBe(200)
    expect((await h.request('/api/auth/oauth/identities/github', { method: 'DELETE', token: alice.accessToken })).status).toBe(404)

    h.github.user = { id: 4004, login: 'solo' }
    await h.authorize()
    await approve('gh-solo')
    const solo = await tokens(await h.oauthLogin())
    const res = await h.request('/api/auth/oauth/identities/github', { method: 'DELETE', token: solo.accessToken })
    expect(res.status).toBe(409)
    expect(await errorCode(res)).toBe('oauth_unlink_forbidden')
  })
})

describe('admin trial settings', () => {
  it('returns code defaults, accepts partial updates and rejects wrong types', async () => {
    const admin = await adminToken()
    const res = await h.request('/api/admin/settings/trial', { token: admin })
    expect(await res.json()).toEqual({
      maxBrowsers: 2,
      maxStorageBytes: 200 * 1024 * 1024,
      durationDays: 7,
      allowPackageExport: false,
      allowProxyProfiles: false,
      maxPending: 50,
      minGithubAccountAgeDays: 0,
    })
    const put = await h.request('/api/admin/settings/trial', { method: 'PUT', token: admin, body: JSON.stringify({ maxBrowsers: 5, allowPackageExport: true }) })
    expect(await put.json()).toMatchObject({ maxBrowsers: 5, allowPackageExport: true, durationDays: 7 })
    const bad = await h.request('/api/admin/settings/trial', { method: 'PUT', token: admin, body: JSON.stringify({ maxBrowsers: '5' }) })
    expect(bad.status).toBe(400)
  })
})
