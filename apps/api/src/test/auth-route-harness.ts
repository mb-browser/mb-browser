import { Hono } from 'hono'
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { authMiddleware } from '../middleware/auth.js'
import { hashPassword } from '../lib/password.js'
import { authRouter } from '../routes/auth.js'
import { createTestD1, type TestD1 } from './sqlite-d1.js'

/**
 * auth 路由级测试夹具——真实 JWT、真实 authMiddleware、内存 SQLite（全部迁移）。
 * `ip` 选项作为入口注入的对端 IP（CLIENT_IP），用于限流键测试。
 */
export interface AuthRouteHarness {
  d1: TestD1
  env: Env
  request: (path: string, init?: RequestInit & { ip?: string, token?: string }) => Promise<Response>
  login: (username: string, password: string, opts?: { ip?: string, audience?: 'admin' | 'client', machineId?: string, clientType?: string }) => Promise<Response>
  refresh: (refreshToken: string, opts?: { ip?: string, audience?: 'admin' | 'client' }) => Promise<Response>
  addUser: (username: string, password: string, role?: 'admin' | 'user') => Promise<string>
}

export const TEST_JWT_SECRET = 'test-jwt-secret-for-auth-routes-0123456789'

export function createAuthRouteHarness(): AuthRouteHarness {
  const d1 = createTestD1()
  const env = { DB: d1, JWT_SECRET: TEST_JWT_SECRET } as unknown as Env
  const app = new Hono<{ Bindings: Env }>()
  app.use('/api/*', authMiddleware)
  app.route('/api/auth', authRouter)

  const request: AuthRouteHarness['request'] = (path, init = {}) => {
    const { ip, token, ...rest } = init
    const headers = new Headers(rest.headers)
    if (token)
      headers.set('Authorization', `Bearer ${token}`)
    if (rest.body && !headers.has('Content-Type'))
      headers.set('Content-Type', 'application/json')
    // 默认是当前客户端；测旧客户端时显式传旧版本号
    if (!headers.has(API_PROTOCOL_HEADER))
      headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION))
    return Promise.resolve(app.request(`http://test${path}`, { ...rest, headers }, { ...env, CLIENT_IP: ip ?? '203.0.113.1' }))
  }

  return {
    d1,
    env,
    request,
    login: (username, password, opts = {}) => request('/api/auth/login', {
      method: 'POST',
      ip: opts.ip,
      body: JSON.stringify({
        username,
        password,
        audience: opts.audience ?? 'client',
        clientType: opts.clientType ?? 'desktop',
        machineId: opts.machineId ?? 'm1',
      }),
    }),
    refresh: (refreshToken, opts = {}) => request('/api/auth/refresh-token', {
      method: 'POST',
      ip: opts.ip,
      body: JSON.stringify({ refreshToken, audience: opts.audience ?? 'client' }),
    }),
    async addUser(username, password, role = 'user') {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      d1.raw.prepare(
        `INSERT INTO users (id, username, password_hash, role, permissions, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 'active', ?, ?)`,
      ).run(id, username, await hashPassword(password), role, now, now)
      return id
    },
  }
}
