import { describe, expect, it, vi } from 'vitest'
import { createApiClient } from '../api/client.js'
import { createSessionRefreshController, SessionExpiredError } from './session-refresh.js'

describe('ApiClient 401', () => {
  it('throws SessionExpiredError and clears local session', async () => {
    const clearSession = vi.fn()
    const sessionRefresh = createSessionRefreshController({
      getSession: () => ({
        apiBaseUrl: 'http://example.test',
        accessToken: 'tok',
        refreshToken: 'ref',
        accessTokenExpiresAt: Date.now() + 60 * 60_000,
      }),
      updateSession: vi.fn(),
      clearSession,
    })

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ error: 'Session expired. Please sign in again.' }),
    }))

    const api = createApiClient({
      baseUrl: 'http://example.test',
      token: 'tok',
      sessionRefresh,
    })

    await expect(api.listBrowsers()).rejects.toMatchObject({
      name: 'SessionExpiredError',
      message: expect.stringMatching(/Please sign in again/),
    })
    expect(clearSession).toHaveBeenCalled()
  })
})
