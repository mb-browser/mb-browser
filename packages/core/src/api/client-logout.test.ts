import { afterEach, describe, expect, it, vi } from 'vitest'
import { API_ROUTES } from '@mb-browser/shared'
import { ApiHttpError, createApiClient } from './client.js'

/** 登出撤销服务端会话。 */
afterEach(() => vi.unstubAllGlobals())

describe('ApiClient.logout', () => {
  it('POSTs /api/auth/logout with the access token and no body', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await createApiClient({ baseUrl: 'http://t', token: 'acc' }).logout()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`http://t${API_ROUTES.auth.logout}`)
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer acc')
    expect(init.body).toBeUndefined()
  })

  it('treats 401 (already expired) as success and skips the call without a token', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(createApiClient({ baseUrl: 'http://t', token: 'acc' }).logout()).resolves.toBeUndefined()
    await createApiClient({ baseUrl: 'http://t' }).logout()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('surfaces other failures so callers can log them (and still clear locally)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"boom"}', { status: 500 })))
    await expect(createApiClient({ baseUrl: 'http://t', token: 'acc' }).logout()).rejects.toBeInstanceOf(ApiHttpError)
  })
})
