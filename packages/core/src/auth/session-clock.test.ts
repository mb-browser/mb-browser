import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSessionRefreshController,
  isStoredSessionActive,
  REFRESH_BEFORE_MS,
  refreshSessionTokens,
  resolveLocalExpiresMs,
} from './session-refresh.js'
import { loginWithPassword } from './session-login.js'

function jwt(claims: Record<string, unknown>): string {
  const enc = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(claims)}.sig`
}

const TTL_S = 2 * 60 * 60

/** 以「服务端时钟比本机快 skewMs」签发一对 token。 */
function issue(skewMs: number, now = Date.now()) {
  const iat = Math.floor((now + skewMs) / 1000)
  return {
    accessToken: jwt({ sub: 'u', type: 'access', iat, exp: iat + TTL_S }),
    refreshToken: jwt({ sub: 'u', type: 'refresh', iat, exp: iat + TTL_S }),
    expiresAt: now + skewMs + TTL_S * 1000,
  }
}

function stubTokenResponse(tokens: ReturnType<typeof issue>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: tokens }),
  }))
}

// 到期时间按本机时钟记，不拿服务端绝对时间比本机时间
describe('local expiry is derived from token lifetime, not the server clock', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('resolveLocalExpiresMs uses exp - iat from the receipt time', () => {
    const t = issue(10 * 60_000, 1_000_000_000)
    expect(resolveLocalExpiresMs({ accessToken: t.accessToken, expiresAt: t.expiresAt }, 1_000_000_000))
      .toBe(1_000_000_000 + TTL_S * 1000)
  })

  it('falls back to the server value when the token has no iat', () => {
    expect(resolveLocalExpiresMs({ accessToken: 'opaque', expiresAt: 42_000 }, 1)).toBe(42_000)
  })

  it('login stores a local expiry when the local clock is 10 minutes slow', async () => {
    const now = Date.now()
    stubTokenResponse(issue(10 * 60_000, now))
    const result = await loginWithPassword('http://example.test', 'u', 'p')
    expect(Math.abs(result.expiresAt - (now + TTL_S * 1000))).toBeLessThan(5_000)
  })

  it('refresh stores a local expiry when the local clock is 3 hours fast', async () => {
    const now = Date.now()
    stubTokenResponse(issue(-3 * 60 * 60_000, now))
    const result = await refreshSessionTokens('http://example.test', 'ref')
    expect(Math.abs(result.expiresAt - (now + TTL_S * 1000))).toBeLessThan(5_000)
  })

  it('a slow local clock still enters the refresh window before the server-side expiry', async () => {
    // 本机慢 10 分钟：登录后过了 TTL - 3 分钟，服务端 token 还有 3 分钟到期，必须已在刷新窗口内
    const loginAt = Date.now() - (TTL_S * 1000 - 3 * 60_000)
    const t = issue(10 * 60_000, loginAt)
    const session = {
      apiBaseUrl: 'http://example.test',
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessTokenExpiresAt: resolveLocalExpiresMs(t, loginAt),
    }
    expect(session.accessTokenExpiresAt - Date.now()).toBeLessThan(REFRESH_BEFORE_MS)
    stubTokenResponse(issue(10 * 60_000))
    const updateSession = vi.fn()
    const controller = createSessionRefreshController({ getSession: () => session, updateSession, clearSession: vi.fn() })
    await controller.ensureAccessToken()
    expect(updateSession).toHaveBeenCalledOnce()
  })
})

describe('isStoredSessionActive', () => {
  it('accepts a freshly issued session when the local clock is ahead by more than the TTL', () => {
    const now = Date.now()
    const t = issue(-3 * 60 * 60_000, now)
    expect(isStoredSessionActive({
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessTokenExpiresAt: resolveLocalExpiresMs(t, now),
    }, now)).toBe(true)
  })

  it('reports inactive once the local lifetime has elapsed', () => {
    const issuedAt = Date.now() - (TTL_S * 1000 + 60_000)
    const t = issue(0, issuedAt)
    expect(isStoredSessionActive({
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      accessTokenExpiresAt: resolveLocalExpiresMs(t, issuedAt),
    })).toBe(false)
  })

  it('uses the refresh token lifetime when it is longer than the access token lifetime', () => {
    const issuedAt = Date.now() - 3 * 60 * 60_000
    const iat = Math.floor(issuedAt / 1000)
    const accessToken = jwt({ iat, exp: iat + TTL_S })
    const refreshToken = jwt({ iat, exp: iat + 24 * 60 * 60 })
    expect(isStoredSessionActive({
      accessToken,
      refreshToken,
      accessTokenExpiresAt: issuedAt + TTL_S * 1000,
    })).toBe(true)
  })

  it('is inactive without any token', () => {
    expect(isStoredSessionActive({})).toBe(false)
  })

  it('falls back to the refresh token exp when no local expiry was stored', () => {
    const iat = Math.floor(Date.now() / 1000) - 10 * TTL_S
    expect(isStoredSessionActive({ refreshToken: jwt({ iat, exp: iat + TTL_S }) })).toBe(false)
    expect(isStoredSessionActive({ refreshToken: 'opaque' })).toBe(true)
  })
})
