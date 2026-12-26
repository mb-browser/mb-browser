import { computePkceChallenge, OAUTH_STATE_TTL_SECONDS, PKCE_VERIFIER_RE } from '@mb-browser/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  OAUTH_CALLBACK_KEY,
  OAUTH_PENDING_KEY,
  buildAdminRedirectUri,
  buildLandingUrl,
  buildOAuthStartUrl,
  captureOAuthCallback,
  createPendingFlow,
  oauthErrorMessageKey,
  parseOAuthCallback,
  type PendingOAuthFlow,
  resolveOAuthCallback,
  savePendingFlow,
  takeOAuthCallback,
} from './oauth-flow'

/**
 * Admin GitHub 登录的纯逻辑：回跳参数识别、state 核对、地址拼装、错误码文案。
 * 这些规则出错时界面上只会表现为「登录没反应」或「登录码泄露在地址栏」，所以单独守住。
 */

const NOW = 1_800_000_000_000

function pending(overrides: Partial<PendingOAuthFlow> = {}): PendingOAuthFlow {
  return {
    intent: 'login',
    provider: 'github',
    state: 'state-abcdefgh',
    verifier: 'v'.repeat(43),
    createdAt: NOW,
    ...overrides,
  }
}

describe('parseOAuthCallback', () => {
  it('recognizes success and error redirects', () => {
    expect(parseOAuthCallback('?code=abc&state=s1')).toEqual({ code: 'abc', state: 's1' })
    expect(parseOAuthCallback('?error=oauth_access_denied&state=s1')).toEqual({ error: 'oauth_access_denied', state: 's1' })
  })

  it('ignores queries that are not OAuth callbacks', () => {
    expect(parseOAuthCallback('')).toBeNull()
    expect(parseOAuthCallback('?code=abc')).toBeNull()
    expect(parseOAuthCallback('?state=s1')).toBeNull()
    expect(parseOAuthCallback('?foo=bar')).toBeNull()
  })
})

describe('resolveOAuthCallback', () => {
  const callback = { code: 'login-code', state: 'state-abcdefgh' }

  it('returns the code and stored verifier when state, intent and age match', () => {
    expect(resolveOAuthCallback({ callback, pending: pending(), intent: 'login', now: NOW + 1000 })).toEqual({
      kind: 'code',
      code: 'login-code',
      verifier: 'v'.repeat(43),
      provider: 'github',
    })
  })

  it('rejects a mismatched state, missing record, wrong intent or expired record', () => {
    const invalid = { kind: 'error', code: 'oauth_state_invalid' }
    expect(resolveOAuthCallback({ callback: { ...callback, state: 'other-state' }, pending: pending(), intent: 'login', now: NOW })).toEqual(invalid)
    expect(resolveOAuthCallback({ callback, pending: null, intent: 'login', now: NOW })).toEqual(invalid)
    expect(resolveOAuthCallback({ callback, pending: pending({ intent: 'link' }), intent: 'login', now: NOW })).toEqual(invalid)
    expect(resolveOAuthCallback({
      callback,
      pending: pending(),
      intent: 'login',
      now: NOW + OAUTH_STATE_TTL_SECONDS * 1000 + 1,
    })).toEqual(invalid)
  })

  it('passes through error codes but sanitizes arbitrary text', () => {
    expect(resolveOAuthCallback({ callback: { error: 'trial_closed', state: callback.state }, pending: pending(), intent: 'login', now: NOW }))
      .toEqual({ kind: 'error', code: 'trial_closed' })
    expect(resolveOAuthCallback({ callback: { error: '<script>alert(1)</script>', state: callback.state }, pending: pending(), intent: 'login', now: NOW }))
      .toEqual({ kind: 'error', code: 'oauth_provider_error' })
  })

  it('checks state before trusting an error from the address bar', () => {
    expect(resolveOAuthCallback({ callback: { error: 'trial_closed', state: 'forged-state' }, pending: pending(), intent: 'login', now: NOW }))
      .toEqual({ kind: 'error', code: 'oauth_state_invalid' })
  })

  it('returns null when there is no callback', () => {
    expect(resolveOAuthCallback({ callback: null, pending: pending(), intent: 'login' })).toBeNull()
  })
})

describe('URL building', () => {
  it('uses the admin site root as redirect_uri, never a fragment', () => {
    expect(buildAdminRedirectUri('https://admin.example.com', '/')).toBe('https://admin.example.com/')
    expect(buildAdminRedirectUri('https://admin.example.com', '/console/')).toBe('https://admin.example.com/console/')
    expect(buildAdminRedirectUri('http://localhost:8848', '')).toBe('http://localhost:8848/')
    expect(buildAdminRedirectUri('https://admin.example.com', '/')).not.toContain('#')
  })

  it('builds a same-origin start URL when the API base is empty', () => {
    const url = buildOAuthStartUrl({
      apiBase: '',
      provider: 'github',
      redirectUri: 'https://admin.example.com/',
      state: 'state-abcdefgh',
      codeChallenge: 'c'.repeat(43),
    })
    expect(url.startsWith('/api/auth/oauth/github/start?')).toBe(true)
    const query = new URLSearchParams(url.split('?')[1])
    expect(Object.fromEntries(query)).toEqual({
      client: 'admin',
      redirect_uri: 'https://admin.example.com/',
      state: 'state-abcdefgh',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
    })
  })

  it('prefixes a direct Worker API base and drops trailing slashes', () => {
    const url = buildOAuthStartUrl({
      apiBase: 'https://api.example.workers.dev/',
      provider: 'github',
      redirectUri: 'https://admin.example.com/',
      state: 'state-abcdefgh',
      codeChallenge: 'c'.repeat(43),
    })
    expect(url.startsWith('https://api.example.workers.dev/api/auth/oauth/github/start?')).toBe(true)
  })

  it('rewrites the callback URL to the landing route for hash and h5 routers', () => {
    expect(buildLandingUrl({ pathname: '/', search: '?code=x&state=y', historyMode: 'hash', landing: '/login' })).toBe('/#/login')
    expect(buildLandingUrl({ pathname: '/', search: '?code=x&state=y&keep=1', historyMode: undefined, landing: '/mbbrowser/account' }))
      .toBe('/?keep=1#/mbbrowser/account')
    expect(buildLandingUrl({ pathname: '/', search: '?error=e&state=y', historyMode: 'h5', landing: '/login' })).toBe('/login')
    expect(buildLandingUrl({ pathname: '/admin/', search: '?code=x&state=y', historyMode: 'h5,/admin/', landing: '/login' })).toBe('/admin/login')
  })
})

describe('pending flow', () => {
  it('generates a valid PKCE pair and distinct state', async () => {
    const { flow, codeChallenge } = await createPendingFlow('link', 'github', NOW)
    expect(flow.intent).toBe('link')
    expect(flow.createdAt).toBe(NOW)
    expect(flow.verifier).toMatch(PKCE_VERIFIER_RE)
    expect(flow.state).not.toBe(flow.verifier)
    expect(codeChallenge).toBe(await computePkceChallenge(flow.verifier))
  })
})

describe('capture and take (sessionStorage)', () => {
  beforeEach(() => {
    sessionStorage.clear()
  })

  it('captures callback params and routes by stored intent', () => {
    savePendingFlow(sessionStorage, pending({ intent: 'link' }))
    const target = captureOAuthCallback({
      storage: sessionStorage,
      pathname: '/',
      search: '?code=abc&state=state-abcdefgh',
      historyMode: 'hash',
    })
    expect(target).toBe('/#/mbbrowser/account')
    expect(JSON.parse(sessionStorage.getItem(OAUTH_CALLBACK_KEY) ?? 'null')).toEqual({ code: 'abc', state: 'state-abcdefgh' })
  })

  it('defaults to the login page and does nothing for unrelated queries', () => {
    expect(captureOAuthCallback({ storage: sessionStorage, pathname: '/', search: '?foo=1', historyMode: 'hash' })).toBeNull()
    expect(sessionStorage.getItem(OAUTH_CALLBACK_KEY)).toBeNull()
    expect(captureOAuthCallback({ storage: sessionStorage, pathname: '/', search: '?code=a&state=b1234567', historyMode: 'hash' }))
      .toBe('/#/login')
  })

  it('consumes the callback once and clears the pending record', () => {
    savePendingFlow(sessionStorage, pending())
    captureOAuthCallback({ storage: sessionStorage, pathname: '/', search: '?code=abc&state=state-abcdefgh', historyMode: 'hash' })

    expect(takeOAuthCallback(sessionStorage, 'login', NOW)).toMatchObject({ kind: 'code', code: 'abc' })
    expect(sessionStorage.getItem(OAUTH_CALLBACK_KEY)).toBeNull()
    expect(sessionStorage.getItem(OAUTH_PENDING_KEY)).toBeNull()
    expect(takeOAuthCallback(sessionStorage, 'login', NOW)).toBeNull()
  })

  it('leaves a callback for the other intent untouched', () => {
    savePendingFlow(sessionStorage, pending({ intent: 'link' }))
    captureOAuthCallback({ storage: sessionStorage, pathname: '/', search: '?code=abc&state=state-abcdefgh', historyMode: 'hash' })

    expect(takeOAuthCallback(sessionStorage, 'login', NOW)).toBeNull()
    expect(sessionStorage.getItem(OAUTH_CALLBACK_KEY)).not.toBeNull()
    expect(takeOAuthCallback(sessionStorage, 'link', NOW)).toMatchObject({ kind: 'code' })
  })

  it('reports an invalid state when the pending record is gone', () => {
    sessionStorage.setItem(OAUTH_CALLBACK_KEY, JSON.stringify({ code: 'abc', state: 'state-abcdefgh' }))
    expect(takeOAuthCallback(sessionStorage, 'login', NOW)).toEqual({ kind: 'error', code: 'oauth_state_invalid' })
  })
})

describe('oauthErrorMessageKey', () => {
  it('maps known codes to dedicated messages', () => {
    expect(oauthErrorMessageKey('account_pending')).toBe('mbbrowser.errors.codes.account_pending')
    expect(oauthErrorMessageKey('trial_expired')).toBe('mbbrowser.errors.codes.trial_expired')
    expect(oauthErrorMessageKey('oauth_account_too_new')).toBe('mbbrowser.errors.codes.oauth_account_too_new')
    expect(oauthErrorMessageKey('oauth_unlink_forbidden')).toBe('mbbrowser.errors.codes.oauth_unlink_forbidden')
    expect(oauthErrorMessageKey('admin_only')).toBe('shell.login.oauth.adminOnly')
  })

  it('falls back to a generic failure for unknown or missing codes', () => {
    expect(oauthErrorMessageKey('something_else')).toBe('shell.login.oauth.failed')
    expect(oauthErrorMessageKey(undefined)).toBe('shell.login.oauth.failed')
  })
})
