import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginWithPassword } from '../auth/session-login.js'
import { refreshSessionTokens } from '../auth/session-refresh.js'
import { createApiClient } from './client.js'

// 服务端按协议版本拒绝过旧客户端（426 client_upgrade_required）：所有出口都要带上
afterEach(() => {
  vi.unstubAllGlobals()
})

function captureHeaders(body: unknown): { seen: Headers[] } {
  const seen: Headers[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers))
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  return { seen }
}

const session = { success: true, data: { accessToken: 'a', refreshToken: 'r', expires: '2030-01-01T00:00:00.000Z' } }

describe('client upgrade required', () => {
  it('a 426 during token refresh keeps its error code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false, message: 'upgrade', code: 'client_upgrade_required' }), { status: 426 })))
    await expect(refreshSessionTokens('http://test.local', 'r')).rejects.toMatchObject({ status: 426, code: 'client_upgrade_required' })
  })
})

describe('client protocol header', () => {
  it('API client requests carry it', async () => {
    const { seen } = captureHeaders([])
    await createApiClient({ baseUrl: 'http://test.local', token: 't' }).listBrowsers()
    expect(seen[0]?.get(API_PROTOCOL_HEADER)).toBe(String(API_PROTOCOL_VERSION))
  })

  it('login and refresh carry it', async () => {
    const { seen } = captureHeaders(session)
    await loginWithPassword('http://test.local', 'u', 'p').catch(() => {})
    await refreshSessionTokens('http://test.local', 'r').catch(() => {})
    expect(seen).toHaveLength(2)
    for (const headers of seen)
      expect(headers.get(API_PROTOCOL_HEADER)).toBe(String(API_PROTOCOL_VERSION))
  })
})
