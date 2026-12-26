import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { issueAccessToken } from '../lib/jwt.js'
import { DEV_JWT_SECRET } from '../lib/env.js'
import { authRouter } from '../routes/auth.js'
import { authMiddleware } from './auth.js'
import { apiErrorHandler } from './error-handler.js'

function protectedApp() {
  const app = new Hono<{ Bindings: Env }>()
  app.onError(apiErrorHandler as never)
  app.use('/api/*', authMiddleware)
  app.get('/api/ping', c => c.json({ ok: true }))
  return app
}

const noDb = { prepare: () => { throw new Error('DB must not be reached') } }

describe('authMiddleware fail-closed', () => {
  it('returns 503 server_misconfigured in production without JWT_SECRET', async () => {
    const res = await protectedApp().request('/api/ping', {
      headers: { Authorization: 'Bearer anything' },
    }, { DB: noDb } as unknown as Env)
    expect(res.status).toBe(503)
    expect((await res.json() as { code?: string }).code).toBe('server_misconfigured')
  })

  it('does not accept tokens signed with the dev secret in production', async () => {
    const token = await issueAccessToken({ sub: 'u1', username: 'admin', role: 'admin', sid: 's1' }, DEV_JWT_SECRET, 60)
    const res = await protectedApp().request('/api/ping', {
      headers: { Authorization: `Bearer ${token}` },
    }, { DB: noDb } as unknown as Env)
    expect(res.status).toBe(503)
  })

  it('keeps local dev behaviour: dev secret is used, bad token is 401', async () => {
    const res = await protectedApp().request('/api/ping', {
      headers: { Authorization: 'Bearer not-a-jwt' },
    }, { DB: noDb, ENVIRONMENT: 'local' } as unknown as Env)
    expect(res.status).toBe(401)
  })
})

describe('POST /login fail-closed', () => {
  it('returns 503 server_misconfigured in production without JWT_SECRET', async () => {
    const app = new Hono<{ Bindings: Env }>()
    app.onError(apiErrorHandler as never)
    app.route('/', authRouter)
    const res = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'x' }),
    }, { DB: noDb } as unknown as Env)
    expect(res.status).toBe(503)
    expect((await res.json() as { code?: string }).code).toBe('server_misconfigured')
  })
})
