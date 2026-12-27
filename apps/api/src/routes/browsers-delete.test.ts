import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { createMockObjectStore } from '../test/mock-object-store.js'

vi.mock('../lib/browser-access.js', async (orig) => ({
  ...(await orig<typeof import('../lib/browser-access.js')>()),
  requireBrowserAccess: vi.fn(async () => ({ ok: true, access: { role: 'owner', ownerUserId: 'u1', ownerUsername: 'alice' } })),
  hasActiveBrowserLock: vi.fn(async () => false),
  recordBrowserAccessAudit: vi.fn(async () => {}),
}))

const { browsersRouter } = await import('./browsers.js')

function setup() {
  const bucket = createMockObjectStore()
  const app = new Hono<{ Bindings: Env, Variables: { authUser: { sub: string, username: string, role: string } } }>()
  app.use('*', async (c, next) => {
    c.set('authUser', { sub: 'u1', username: 'alice', role: 'user' })
    await next()
  })
  app.route('/api/browsers', browsersRouter)
  const stmt = {
    bind: () => stmt,
    first: async () => ({ name: 'B' }),
    run: async () => ({ meta: { changes: 1 } }),
  }
  const env = { DB: { prepare: () => stmt }, STORAGE: bucket } as unknown as Env
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughOnException: () => {} } as unknown as ExecutionContext
  const del = () => app.request('/api/browsers/b1', { method: 'DELETE' }, env, ctx)
  return { bucket, del, pending }
}

describe('DELETE /api/browsers/:id purges R2', () => {
  it('removes the browser prefix after the D1 delete', async () => {
    const { bucket, del, pending } = setup()
    await bucket.put('browsers/b1/bundle.tar.gz', 'x')
    await bucket.put('browsers/b1/sync/head.json', '{}')
    expect((await del()).status).toBe(200)
    await Promise.allSettled(pending)
    expect(bucket.allKeys('browsers/b1/')).toEqual([])
  })

  it('still returns 200 when the purge throws', async () => {
    const { bucket, del, pending } = setup()
    await bucket.put('browsers/b1/bundle.tar.gz', 'x')
    bucket.failOn('list', () => true)
    expect((await del()).status).toBe(200)
    const results = await Promise.allSettled(pending)
    expect(results.every(r => r.status === 'fulfilled')).toBe(true)
  })
})
