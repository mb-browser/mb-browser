import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSessionRefreshController,
  REFRESH_BEFORE_MS,
  resolveExpiresMs,
  SessionExpiredError,
  shouldRefreshAccessToken,
} from './session-refresh.js'

describe('shouldRefreshAccessToken', () => {
  it('returns false when expiry is beyond the refresh window', () => {
    const now = 1_000_000
    const expiresMs = now + REFRESH_BEFORE_MS + 60_000
    expect(shouldRefreshAccessToken(expiresMs, now)).toBe(false)
  })

  it('returns true when within the refresh window', () => {
    const now = 1_000_000
    const expiresMs = now + REFRESH_BEFORE_MS - 1
    expect(shouldRefreshAccessToken(expiresMs, now)).toBe(true)
  })

  it('returns true when already expired', () => {
    const now = 1_000_000
    expect(shouldRefreshAccessToken(now - 1, now)).toBe(true)
  })
})

describe('resolveExpiresMs', () => {
  it('prefers accessTokenExpiresAt', () => {
    expect(resolveExpiresMs({ expiresAt: 42_000 })).toBe(42_000)
  })

  it('parses numeric string expiresAt', () => {
    expect(resolveExpiresMs({ expiresAt: '1780865652598' })).toBe(1780865652598)
  })

  it('falls back to JWT exp when expiresAt is missing', () => {
    const expSec = Math.floor(Date.now() / 1000) + 3600
    const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    const payload = btoa(JSON.stringify({ exp: expSec }))
    const token = `${header}.${payload}.sig`
    expect(resolveExpiresMs({ accessToken: token })).toBe(expSec * 1000)
  })
})

describe('SessionRefreshController', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns current token when not near expiry', async () => {
    const store = {
      apiBaseUrl: 'http://127.0.0.1:8787',
      accessToken: 'token-a',
      refreshToken: 'refresh-a',
      accessTokenExpiresAt: Date.now() + 60 * 60 * 1000,
    }
    const controller = createSessionRefreshController({
      getSession: () => store,
      updateSession: vi.fn(),
      clearSession: vi.fn(),
    })

    await expect(controller.ensureAccessToken()).resolves.toBe('token-a')
  })

  it('refreshes and persists new tokens on success', async () => {
    const store = {
      apiBaseUrl: 'http://127.0.0.1:8787',
      accessToken: 'token-old',
      refreshToken: 'refresh-old',
      accessTokenExpiresAt: Date.now() - 1,
    }
    const updateSession = vi.fn((tokens) => {
      store.accessToken = tokens.accessToken
      store.refreshToken = tokens.refreshToken
      store.accessTokenExpiresAt = tokens.accessTokenExpiresAt
    })

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          accessToken: 'token-new',
          refreshToken: 'refresh-new',
          expiresAt: Date.now() + 3_600_000,
        },
      }),
    }))

    const controller = createSessionRefreshController({
      getSession: () => store,
      updateSession,
      clearSession: vi.fn(),
    })

    await expect(controller.ensureAccessToken()).resolves.toBe('token-new')
    expect(updateSession).toHaveBeenCalledWith({
      accessToken: 'token-new',
      refreshToken: 'refresh-new',
      accessTokenExpiresAt: expect.any(Number),
    })
  })

  it('clears session and throws on 401 refresh failure', async () => {
    const store = {
      apiBaseUrl: 'http://127.0.0.1:8787',
      accessToken: 'token-old',
      refreshToken: 'refresh-old',
      accessTokenExpiresAt: Date.now() - 1,
    }
    const clearSession = vi.fn()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({
        success: false,
        message: 'Session expired. Please sign in again.',
      }),
    }))

    const controller = createSessionRefreshController({
      getSession: () => store,
      updateSession: vi.fn(),
      clearSession,
    })

    await expect(controller.ensureAccessToken()).rejects.toBeInstanceOf(SessionExpiredError)
    expect(clearSession).toHaveBeenCalledOnce()
  })

  it('adopts tokens another process rotated instead of clearing on 401', async () => {
    const store = {
      apiBaseUrl: 'http://127.0.0.1:8787',
      accessToken: 'token-old',
      refreshToken: 'refresh-old',
      accessTokenExpiresAt: Date.now() - 1,
    }
    const clearSession = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ success: false, message: 'Refresh token already used' }),
    }))
    const controller = createSessionRefreshController({
      getSession: () => store,
      updateSession: vi.fn(),
      clearSession,
      // 磁盘上已是另一个进程写入的新 token
      reloadSession: () => ({ ...store, accessToken: 'token-peer', refreshToken: 'refresh-peer', accessTokenExpiresAt: Date.now() + 3_600_000 }),
    })

    await expect(controller.ensureAccessToken()).resolves.toBe('token-peer')
    expect(clearSession).not.toHaveBeenCalled()
  })

  it('still clears on 401 when the persisted refresh token is unchanged', async () => {
    const store = {
      apiBaseUrl: 'http://127.0.0.1:8787',
      accessToken: 'token-old',
      refreshToken: 'refresh-old',
      accessTokenExpiresAt: Date.now() - 1,
    }
    const clearSession = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ success: false, message: 'Session expired. Please sign in again.' }),
    }))
    const controller = createSessionRefreshController({
      getSession: () => store,
      updateSession: vi.fn(),
      clearSession,
      reloadSession: () => ({ ...store }),
    })

    await expect(controller.ensureAccessToken()).rejects.toBeInstanceOf(SessionExpiredError)
    expect(clearSession).toHaveBeenCalledOnce()
  })

  it('single-flights concurrent refresh calls', async () => {
    const store = {
      apiBaseUrl: 'http://127.0.0.1:8787',
      accessToken: 'token-old',
      refreshToken: 'refresh-old',
      accessTokenExpiresAt: Date.now() - 1,
    }
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          accessToken: 'token-new',
          refreshToken: 'refresh-new',
          expiresAt: Date.now() + 3_600_000,
        },
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const controller = createSessionRefreshController({
      getSession: () => store,
      updateSession: vi.fn((tokens) => {
        store.accessToken = tokens.accessToken!
        store.refreshToken = tokens.refreshToken
        store.accessTokenExpiresAt = tokens.accessTokenExpiresAt
      }),
      clearSession: vi.fn(),
    })

    const [a, b] = await Promise.all([
      controller.ensureAccessToken(),
      controller.ensureAccessToken(),
    ])
    expect(a).toBe('token-new')
    expect(b).toBe('token-new')
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})
