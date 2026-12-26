import { describe, expect, it } from 'vitest'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { isValidR2Prefix } from '../lib/cloudflare-accounts.js'
import { cloudflareAccountsRouter } from './cloudflare-accounts.js'

function setup() {
  const h = createSyncRouteHarness(app => app.route('/api/cloudflare-accounts', cloudflareAccountsRouter), {
    users: [{ id: 'admin1', role: 'admin' }],
  })
  ;(h.env as unknown as Record<string, string>).CONFIG_ENCRYPTION_KEY = 'test-key'
  const call = (method: string, path: string, body?: unknown) =>
    h.request(`/api/cloudflare-accounts${path}`, { method, user: 'admin1', body: body === undefined ? undefined : JSON.stringify(body) })
  const base = { name: 'acc', accountId: 'abc', r2Bucket: 'bucket' }
  return { ...h, call, base }
}

describe('r2Prefix is restricted to [A-Za-z0-9._/-]', () => {
  it.each(['browsers/', 'team-1/browsers.v2/', 'a_b', 'A/B/C'])('isValidR2Prefix accepts %j', (prefix) => {
    expect(isValidR2Prefix(prefix)).toBe(true)
  })

  it.each(['', 'a@b/', 'a+b/', 'a:b/', 'a=b/', 'a&b/', 'a$b/', 'a,b/', 'a;b/', 'a b/', '中文/', '../x/', 'a/../b/', 'a/./b', 'a//b/', '/abs/', 'a?b', 'a#b', 'a\\b', 'a%2Fb', 42, null])('isValidR2Prefix rejects %j', (prefix) => {
    expect(isValidR2Prefix(prefix)).toBe(false)
  })

  it('POST rejects an invalid prefix with 400 cloudflare_r2_prefix_invalid and stores nothing', async () => {
    const { call, base, d1 } = setup()
    const before = (d1.raw.prepare('SELECT COUNT(*) AS n FROM cloudflare_accounts').get() as { n: number }).n
    const res = await call('POST', '', { ...base, r2Prefix: 'team@a/' })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('cloudflare_r2_prefix_invalid')
    expect((d1.raw.prepare('SELECT COUNT(*) AS n FROM cloudflare_accounts').get() as { n: number }).n).toBe(before)
  })

  it('POST accepts a valid prefix and defaults to browsers/ when omitted', async () => {
    const { call, base } = setup()
    const a = await call('POST', '', { ...base, r2Prefix: 'team-1/browsers.v2/' })
    expect(a.status).toBe(201)
    expect((await a.json() as { r2Prefix: string }).r2Prefix).toBe('team-1/browsers.v2/')
    const b = await call('POST', '', base)
    expect(b.status).toBe(201)
    expect((await b.json() as { r2Prefix: string }).r2Prefix).toBe('browsers/')
  })

  it('PUT rejects changing to an invalid prefix; the stored value is unchanged', async () => {
    const { call, base, d1 } = setup()
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    const res = await call('PUT', `/${id}`, { r2Prefix: 'a;b/' })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('cloudflare_r2_prefix_invalid')
    expect((d1.raw.prepare('SELECT r2_prefix FROM cloudflare_accounts WHERE id = ?').get(id) as { r2_prefix: string }).r2_prefix).toBe('browsers/')
    expect((await call('PUT', `/${id}`, { r2Prefix: 'ok/' })).status).toBe(200)
  })

  it('PUT that resubmits an unchanged legacy prefix (the form always sends it) can still edit other fields', async () => {
    const { call, base, d1 } = setup()
    const { id } = await (await call('POST', '', base)).json() as { id: string }
    d1.raw.prepare('UPDATE cloudflare_accounts SET r2_prefix = ? WHERE id = ?').run('legacy@x/', id)
    const res = await call('PUT', `/${id}`, { name: 'renamed', r2Prefix: 'legacy@x/' })
    expect(res.status).toBe(200)
    expect((await res.json() as { name: string }).name).toBe('renamed')
  })
})
