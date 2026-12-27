import { Hono } from 'hono'
import { API_ROUTES } from '@mb-browser/shared'
import { describe, expect, it, vi } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'

vi.mock('../lib/browser-access.js', async orig => ({
  ...(await orig<typeof import('../lib/browser-access.js')>()),
  requireBrowserAccess: vi.fn(async () => ({ ok: true, access: { role: 'owner', ownerUserId: 'u1', ownerUsername: 'alice' } })),
}))

const { browserPackageLicensesRouter } = await import('./browser-package-licenses.js')

/** 导出失败时 owner 撤销刚签发、从未激活的许可。 */
function setup(actor = { sub: 'u1', username: 'alice', role: 'user' }) {
  const d1 = createTestD1()
  d1.raw.prepare(`INSERT INTO users (id, username, password_hash, role, permissions, status, created_at, updated_at) VALUES ('u1','alice','x','user','[]','active','',''), ('u2','bob','x','user','[]','active','','')`).run()
  d1.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES ('b1','b1','browsers/b1','',''), ('b2','b2','browsers/b2','','')`).run()
  const insert = (id: string, extra: { browserId?: string, createdBy?: string, launchCount?: number, bound?: string | null, status?: string } = {}) =>
    d1.raw.prepare(
      `INSERT INTO package_licenses (id, package_id, browser_id, license_key_hash, launch_count, bound_machine_hash, status, wrapped_dek, dek_nonce, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'w', 'n', ?)`,
    ).run(id, `pkg-${id}`, extra.browserId ?? 'b1', `hash-${id}`, extra.launchCount ?? 0, extra.bound ?? null, extra.status ?? 'active', extra.createdBy ?? 'u1')
  const status = (id: string) => (d1.raw.prepare('SELECT status, revoked_by_user_id AS by FROM package_licenses WHERE id = ?').get(id) as { status: string, by: string | null })

  const app = new Hono<{ Bindings: Env, Variables: { authUser: typeof actor } }>()
  app.use('*', async (c, next) => {
    c.set('authUser', actor)
    await next()
  })
  app.route('/api/browsers', browserPackageLicensesRouter)
  const env = { DB: d1 } as unknown as Env
  const abandon = (browserId: string, licenseId: string) =>
    app.request(API_ROUTES.browsers.packageLicenseAbandon(browserId, licenseId), { method: 'POST' }, env)
  return { insert, status, abandon }
}

describe('POST /api/browsers/:id/package-licenses/:licenseId/abandon', () => {
  it('revokes a never-activated license created by the caller', async () => {
    const { insert, status, abandon } = setup()
    insert('l1')
    const res = await abandon('b1', 'l1')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, changed: true })
    expect(status('l1')).toEqual({ status: 'revoked', by: 'u1' })
  })

  it('does not touch a license that has already been activated or bound', async () => {
    const { insert, status, abandon } = setup()
    insert('used', { launchCount: 1 })
    insert('bound', { bound: 'machine' })
    for (const id of ['used', 'bound']) {
      const res = await abandon('b1', id)
      expect(await res.json()).toEqual({ ok: true, changed: false })
      expect(status(id).status).toBe('active')
    }
  })

  it('does not touch a license created by another user (non-admin)', async () => {
    const { insert, status, abandon } = setup()
    insert('other', { createdBy: 'u2' })
    expect(await (await abandon('b1', 'other')).json()).toEqual({ ok: true, changed: false })
    expect(status('other').status).toBe('active')
  })

  it('admin may abandon another user\'s unused license', async () => {
    const { insert, status, abandon } = setup({ sub: 'u2', username: 'bob', role: 'admin' })
    insert('l2', { createdBy: 'u1' })
    expect(await (await abandon('b1', 'l2')).json()).toEqual({ ok: true, changed: true })
    expect(status('l2').status).toBe('revoked')
  })

  it('license of another browser → 404', async () => {
    const { insert, status, abandon } = setup()
    insert('l3', { browserId: 'b2' })
    expect((await abandon('b1', 'l3')).status).toBe(404)
    expect(status('l3').status).toBe('active')
  })
})
