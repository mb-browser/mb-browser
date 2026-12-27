import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { extensionStagingKey } from '../lib/browser-extensions.js'
import { EXTENSION_MAX_ZIP_BYTES } from '../lib/browser-extension-normalize.js'

vi.mock('../lib/browser-access.js', async orig => ({
  ...(await orig<typeof import('../lib/browser-access.js')>()),
  requireBrowserAccess: vi.fn(async () => ({ ok: true, access: { role: 'owner', ownerUserId: 'u1', ownerUsername: 'alice' } })),
}))

const { browserExtensionsRouter } = await import('./browser-extensions.js')

/** commit 先 head() 检查 staging 大小，超限不读入内存。 */
describe('POST /api/browsers/:id/extensions/commit size guard', () => {
  it('rejects an oversized staging object without reading its body', async () => {
    const bucket = createMockObjectStore()
    const sha = 'a'.repeat(64)
    const key = extensionStagingKey('b1', sha)
    await bucket.put(key, new Uint8Array(EXTENSION_MAX_ZIP_BYTES + 1))
    const get = vi.spyOn(bucket, 'get')

    const app = new Hono<{ Bindings: Env, Variables: { authUser: { sub: string, username: string, role: string } } }>()
    app.use('*', async (c, next) => {
      c.set('authUser', { sub: 'u1', username: 'alice', role: 'user' })
      await next()
    })
    app.route('/api/browsers', browserExtensionsRouter)
    const res = await app.request('/api/browsers/b1/extensions/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ originalSha256: sha }),
    }, { DB: {} as D1Database, STORAGE: bucket } as unknown as Env)

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'extension_invalid' })
    expect(get).not.toHaveBeenCalled()
    expect(await bucket.head(key)).toBeNull()
  })
})
