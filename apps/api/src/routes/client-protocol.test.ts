import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { createAuthRouteHarness, type AuthRouteHarness } from '../test/auth-route-harness.js'

// 过旧的 Desktop / CLI（0.2.x 不发送协议头）在登录、刷新与已登录请求上都得到明确的 426
let h: AuthRouteHarness
const PASSWORD = 'correct-horse-battery'

beforeEach(async () => {
  h = createAuthRouteHarness()
  await h.addUser('admin', PASSWORD, 'admin')
})

function login(audience: 'admin' | 'client', protocol: string) {
  return h.request('/api/auth/login', {
    method: 'POST',
    headers: { [API_PROTOCOL_HEADER]: protocol },
    body: JSON.stringify({ username: 'admin', password: PASSWORD, audience, clientType: audience === 'admin' ? 'admin' : 'desktop', machineId: 'm1' }),
  })
}

async function tokens(): Promise<{ accessToken: string, refreshToken: string }> {
  const res = await login('client', String(API_PROTOCOL_VERSION))
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: { accessToken: string, refreshToken: string } }).data
}

describe('client protocol version', () => {
  it.each([['missing', ''], ['older', '1'], ['garbage', 'v2']])('client login with a %s protocol header → 426 client_upgrade_required', async (_name, protocol) => {
    const res = await login('client', protocol)
    expect(res.status).toBe(426)
    const body = await res.json() as { code: string, message: string }
    expect(body.code).toBe('client_upgrade_required')
    // 0.2.x 不认识错误码，直接显示这句话
    expect(body.message).toMatch(/upgrade MB Browser Desktop to 0\.3\.0/)
  })

  it('admin audience is not checked (Admin ships with the server)', async () => {
    expect((await login('admin', '')).status).toBe(200)
  })

  it('a client session used without the header → 426; with it → OK', async () => {
    const { accessToken } = await tokens()
    const old = await h.request('/api/auth/me', { token: accessToken, headers: { [API_PROTOCOL_HEADER]: '1' } })
    expect(old.status).toBe(426)
    expect(((await old.json()) as { code: string }).code).toBe('client_upgrade_required')
    expect((await h.request('/api/auth/me', { token: accessToken })).status).toBe(200)
  })

  it('an old client can still log out, which revokes the session', async () => {
    const { accessToken } = await tokens()
    const res = await h.request('/api/auth/logout', { method: 'POST', token: accessToken, headers: { [API_PROTOCOL_HEADER]: '' } })
    expect(res.status).toBe(200)
    expect((await h.request('/api/auth/me', { token: accessToken })).status).toBe(401)
  })

  it('refresh from an old client → 426', async () => {
    const { refreshToken } = await tokens()
    const res = await h.request('/api/auth/refresh-token', {
      method: 'POST',
      headers: { [API_PROTOCOL_HEADER]: '' },
      body: JSON.stringify({ refreshToken, audience: 'client' }),
    })
    expect(res.status).toBe(426)
  })
})
