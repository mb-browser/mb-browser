import type { BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionRefreshController } from '../auth/session-refresh.js'
import { SessionExpiredError } from '../auth/session-refresh.js'
import { ApiHttpError, createApiClient } from './client.js'

const version: BrowserSyncVersion = {
  version: 'v2',
  parentVersion: 'v1',
  type: 'full',
  browserId: 'b1',
  lastFullVersion: 'v2',
  lastFullAt: null,
  deltaBytesSinceLastFull: 0,
  deltaCountSinceLastFull: 0,
  uploadedBytes: 0,
  createdAt: '2026-11-21T10:00:00.000Z',
  files: {},
  deleted: [],
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ApiHttpError', () => {
  it('preserves status, code and body while keeping the legacy message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, {
      error: 'parentVersion does not match head',
      code: 'sync_conflict',
      headVersion: 'v9',
    })))

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't' })
    const error = await api.pushSyncVersion('b1', version).catch(err => err)

    expect(error).toBeInstanceOf(ApiHttpError)
    const apiError = error as ApiHttpError
    expect(apiError.status).toBe(409)
    expect(apiError.code).toBe('sync_conflict')
    expect(apiError.message).toBe('API 409: parentVersion does not match head')
    expect(apiError.body).toMatchObject({ headVersion: 'v9' })
  })

  it('sends force=1 when requested', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, {
      ok: true,
      head: {
        browserId: 'b1',
        version: 'v2',
        type: 'full',
        lastFullVersion: 'v2',
        lastFullAt: null,
        deltaBytesSinceLastFull: 0,
        deltaCountSinceLastFull: 0,
        updatedAt: '2026-11-21T10:00:00.000Z',
      },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't' })
    await api.pushSyncVersion('b1', version, undefined, { force: true })

    const url = String((fetchMock.mock.calls[0] as unknown[])[0])
    expect(url).toContain('/api/browsers/b1/sync/push?force=1')
  })

  it('marks renew failures as lock_lost', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, {
      error: 'Lock not held by this instance',
      code: 'lock_lost',
    })))

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't' })
    const error = await api.renewLock('b1', 'instance-1').catch(err => err)
    expect(error).toBeInstanceOf(ApiHttpError)
    expect((error as ApiHttpError).code).toBe('lock_lost')
  })
})

describe('getMe', () => {
  it('refreshes the access token first and returns trialExpiresAt', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, {
      id: 'u1',
      username: 'alice',
      nickname: null,
      avatar: null,
      role: 'user',
      status: 'active',
      trialExpiresAt: '2026-12-31T00:00:00.000Z',
      permissions: [],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const sessionRefresh = {
      ensureAccessToken: vi.fn(async () => 'fresh'),
      clearLocalSession: vi.fn(),
    } as unknown as SessionRefreshController

    const api = createApiClient({ baseUrl: 'http://test.local', token: 'stale', sessionRefresh })
    const me = await api.getMe()

    expect(me.trialExpiresAt).toBe('2026-12-31T00:00:00.000Z')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://test.local/api/auth/me')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fresh')
  })

  it('clears the used session and throws SessionExpiredError on 401', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { error: 'Unauthorized', code: 'unauthorized' })))
    const clearLocalSession = vi.fn()
    const sessionRefresh = {
      ensureAccessToken: vi.fn(async () => undefined),
      clearLocalSession,
    } as unknown as SessionRefreshController

    const api = createApiClient({ baseUrl: 'http://test.local', token: 't', sessionRefresh })
    const error = await api.getMe().catch(err => err)

    expect(error).toBeInstanceOf(SessionExpiredError)
    expect(clearLocalSession).toHaveBeenCalledWith('t')
  })
})
