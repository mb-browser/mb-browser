import { beforeEach, describe, expect, it } from 'vitest'
import type { BrowserProxyProfileResponse, ProxyProfileGrant, ProxyProfileSummary } from '@mb-browser/shared'
import { listAdminOperationsAudit } from '../lib/browser-audit.js'
import { createActorRouteHarness, type ActorRouteHarness, type TestActor } from '../test/actor-route-harness.js'
import { browserConfigRouter } from './browser-config.js'
import { proxyProfilesRouter } from './proxy-profiles.js'

/**
 * 代理档案分配制 + 取凭据审计。
 * 真实路由 + 内存 SQLite（全部迁移，含 0018），档案配置走真实加解密。
 */
let h: ActorRouteHarness
let admin: TestActor
let alice: TestActor
let bob: TestActor
let profileA: string
let profileB: string

const SECRET_LINK = 'vless://11111111-2222-4333-8444-555555555555@node.example:443?security=tls#n1'

async function createProfile(name: string): Promise<string> {
  const res = await h.request(admin, 'POST', '/api/proxy-profiles', { name, kind: 'core', config: { protocol: 'vless', link: SECRET_LINK } })
  expect(res.status).toBe(201)
  return (await res.json() as ProxyProfileSummary).id
}

const list = async (actor: TestActor) => (await (await h.request(actor, 'GET', '/api/proxy-profiles')).json() as ProxyProfileSummary[]).map(p => p.name)
const grant = (profileId: string, user: TestActor, actor: TestActor = admin) => h.request(actor, 'PUT', `/api/proxy-profiles/${profileId}/grants/${user.sub}`)
const revoke = (profileId: string, user: TestActor, actor: TestActor = admin) => h.request(actor, 'DELETE', `/api/proxy-profiles/${profileId}/grants/${user.sub}`)
const bind = (actor: TestActor, browserId: string, proxyProfileId: string | null, extra: Record<string, unknown> = {}) =>
  h.request(actor, 'PUT', `/api/browsers/${browserId}/browser-config`, { proxyProfileId, ...extra })
const readProfile = (actor: TestActor, browserId: string) => h.request(actor, 'GET', `/api/browsers/${browserId}/proxy-profile`)
const boundId = (browserId: string) => (h.d1.raw.prepare('SELECT proxy_profile_id AS id FROM browsers WHERE id = ?').get(browserId) as { id: string | null }).id
const code = async (res: Response) => (await res.json() as { code?: string }).code
const credentialAudits = () => h.d1.raw.prepare(
  `SELECT browser_id AS browserId, actor_username AS actor, details_json AS details
   FROM browser_access_audit WHERE action = 'proxy_credentials_read' ORDER BY created_at, id`,
).all() as Array<{ browserId: string, actor: string, details: string }>

beforeEach(async () => {
  h = createActorRouteHarness((app) => {
    app.route('/api/proxy-profiles', proxyProfilesRouter)
    app.route('/api/browsers', browserConfigRouter)
  })
  admin = h.addUser('root-admin', 'admin')
  alice = h.addUser('alice')
  bob = h.addUser('bob')
  profileA = await createProfile('node-a')
  profileB = await createProfile('node-b')
})

describe('listing', () => {
  it('a regular user sees nothing until a profile is assigned, then only that profile', async () => {
    expect(await list(alice)).toEqual([])
    expect((await grant(profileA, alice)).status).toBe(200)
    expect(await list(alice)).toEqual(['node-a'])
    expect(await list(bob)).toEqual([])
  })

  it('an admin always sees every profile', async () => {
    expect(await list(admin)).toEqual(['node-a', 'node-b'])
  })

  it('the list never carries the secret config', async () => {
    await grant(profileA, alice)
    const text = await (await h.request(alice, 'GET', '/api/proxy-profiles')).text()
    expect(text).not.toContain('11111111-2222')
    expect(text).not.toContain('config')
  })

  it('the full config of a team profile stays admin-only even for an assigned user', async () => {
    await grant(profileA, alice)
    // 对非 admin 不存在与无权同为 404，不透露档案 id 是否存在
    expect((await h.request(alice, 'GET', `/api/proxy-profiles/${profileA}`)).status).toBe(404)
    expect((await h.request(admin, 'GET', `/api/proxy-profiles/${profileA}`)).status).toBe(200)
  })

  it('an unauthenticated list is 401', async () => {
    expect((await h.request(null, 'GET', '/api/proxy-profiles')).status).toBe(401)
  })
})

describe('grant management', () => {
  it('only admins can list, grant or revoke', async () => {
    expect((await h.request(alice, 'GET', `/api/proxy-profiles/${profileA}/grants`)).status).toBe(403)
    expect((await grant(profileA, alice, alice)).status).toBe(403)
    expect((await grant(profileA, bob, alice)).status).toBe(403)
    await grant(profileA, alice)
    expect((await revoke(profileA, alice, bob)).status).toBe(403)
    expect(await list(alice)).toEqual(['node-a'])
  })

  it('granting is idempotent and keeps the original grant record', async () => {
    const first = await (await grant(profileA, alice)).json() as { ok: true, grant: ProxyProfileGrant }
    expect(first.grant).toMatchObject({ profileId: profileA, userId: alice.sub, username: 'alice', createdByUserId: admin.sub, createdByUsername: 'root-admin' })
    const otherAdmin = h.addUser('second-admin', 'admin')
    const second = await (await grant(profileA, alice, otherAdmin)).json() as { grant: ProxyProfileGrant }
    expect(second.grant).toEqual(first.grant)

    const grants = await (await h.request(admin, 'GET', `/api/proxy-profiles/${profileA}/grants`)).json() as ProxyProfileGrant[]
    expect(grants.map(g => g.username)).toEqual(['alice'])
  })

  it('rejects unknown profiles, unknown users and admin targets', async () => {
    const missing = '00000000-0000-4000-8000-000000000000'
    expect(await code(await h.request(admin, 'PUT', `/api/proxy-profiles/${missing}/grants/${alice.sub}`))).toBe('proxy_profile_not_found')
    expect(await code(await h.request(admin, 'GET', `/api/proxy-profiles/${missing}/grants`))).toBe('proxy_profile_not_found')
    expect(await code(await h.request(admin, 'PUT', `/api/proxy-profiles/${profileA}/grants/${missing}`))).toBe('user_not_found')
    const res = await grant(profileA, admin)
    expect(res.status).toBe(400)
    expect(await code(res)).toBe('invalid_target')
  })

  it('revoke reports whether a grant was removed', async () => {
    await grant(profileA, alice)
    expect(await (await revoke(profileA, alice)).json()).toEqual({ ok: true, removed: true })
    expect(await (await revoke(profileA, alice)).json()).toEqual({ ok: true, removed: false })
    expect(await list(alice)).toEqual([])
  })

  it('grants disappear with the profile and with the user', async () => {
    await grant(profileA, alice)
    await grant(profileB, alice)
    await grant(profileB, bob)
    expect((await h.request(admin, 'DELETE', `/api/proxy-profiles/${profileA}`)).status).toBe(200)
    h.d1.raw.prepare('DELETE FROM users WHERE id = ?').run(bob.sub)
    expect(h.d1.raw.prepare('SELECT profile_id AS p, user_id AS u FROM proxy_profile_grants').all()).toEqual([{ p: profileB, u: alice.sub }])
  })
})

describe('binding a profile to a Browser', () => {
  it('a user who was not assigned the profile cannot bind it to their own Browser', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    const res = await bind(alice, browser, profileA)
    expect(res.status).toBe(403)
    expect(await code(res)).toBe('proxy_profile_not_granted')
    expect(boundId(browser)).toBeNull()
    // 拿不到凭据
    expect((await readProfile(alice, browser)).status).toBe(404)
    expect(credentialAudits()).toEqual([])
  })

  it('an unknown profile id gives a non-admin the same answer as an unassigned one', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    const res = await bind(alice, browser, '00000000-0000-4000-8000-000000000000')
    expect(res.status).toBe(403)
    expect(await code(res)).toBe('proxy_profile_not_granted')
  })

  it('once assigned, the user can bind it and read the credentials, and the read is audited', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    await grant(profileA, alice)
    expect((await bind(alice, browser, profileA)).status).toBe(200)
    expect(boundId(browser)).toBe(profileA)

    const res = await readProfile(alice, browser)
    expect(res.status).toBe(200)
    const profile = await res.json() as BrowserProxyProfileResponse
    expect(profile).toMatchObject({ id: profileA, name: 'node-a', config: { link: SECRET_LINK } })

    const audits = credentialAudits()
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ browserId: browser, actor: 'alice' })
    expect(JSON.parse(audits[0]!.details)).toMatchObject({ source: 'proxy_profile', purpose: 'launch', profileId: profileA, profileName: 'node-a', accessRole: 'owner' })
    // 审计里不出现凭据
    expect(audits[0]!.details).not.toContain('11111111-2222')
  })

  it('records the read purpose so tests can be told apart from launches', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    await grant(profileA, alice)
    expect((await bind(alice, browser, profileA)).status).toBe(200)

    expect((await h.request(alice, 'GET', `/api/browsers/${browser}/proxy-profile?purpose=test`)).status).toBe(200)
    // 未知用途按 launch 记，不影响权限
    expect((await h.request(alice, 'GET', `/api/browsers/${browser}/proxy-profile?purpose=bogus`)).status).toBe(200)

    const purposes = credentialAudits().map(a => (JSON.parse(a.details) as { purpose: string }).purpose)
    // 同一毫秒内的两行没有可靠先后（PostgreSQL 无 rowid），按集合比较
    expect(purposes.sort()).toEqual(['launch', 'test'])
  })

  it('an assignment covers only the assigned profile', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    await grant(profileA, alice)
    expect((await bind(alice, browser, profileB)).status).toBe(403)
    expect(boundId(browser)).toBeNull()
  })

  it('a user still needs manage rights on the Browser: assignment does not open someone else\'s Browser', async () => {
    const browser = h.addBrowser('bob-1', bob.sub)
    await grant(profileA, alice)
    expect((await bind(alice, browser, profileA)).status).toBe(404)
    h.d1.raw.prepare('INSERT INTO browser_shares (browser_id, user_id) VALUES (?, ?)').run(browser, alice.sub)
    expect((await bind(alice, browser, profileA)).status).toBe(403)
    expect(boundId(browser)).toBeNull()
  })

  it('an admin binds any profile without an assignment', async () => {
    const pool = h.addBrowser('pool-1', null)
    const owned = h.addBrowser('alice-1', alice.sub)
    expect((await bind(admin, pool, profileA)).status).toBe(200)
    expect((await bind(admin, owned, profileB)).status).toBe(200)
    expect((await readProfile(admin, pool)).status).toBe(200)
    expect(credentialAudits().map(a => a.actor)).toEqual(['root-admin'])
    // 不存在的档案对 admin 仍是 400
    expect((await bind(admin, pool, '00000000-0000-4000-8000-000000000000')).status).toBe(400)
  })

  it('unbinding needs no assignment', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    await bind(admin, browser, profileA)
    expect((await bind(alice, browser, null)).status).toBe(200)
    expect(boundId(browser)).toBeNull()
  })
})

describe('after the assignment is revoked', () => {
  let first: string
  let second: string

  beforeEach(async () => {
    first = h.addBrowser('alice-1', alice.sub)
    second = h.addBrowser('alice-2', alice.sub)
    await grant(profileA, alice)
    await bind(alice, first, profileA)
    await revoke(profileA, alice)
  })

  it('the Browser that is already bound keeps its profile and can still be started', async () => {
    expect(boundId(first)).toBe(profileA)
    const res = await readProfile(alice, first)
    expect(res.status).toBe(200)
    expect((await res.json() as BrowserProxyProfileResponse).id).toBe(profileA)
    expect(credentialAudits()).toHaveLength(1)
  })

  it('the user no longer sees the profile and cannot bind it to another Browser', async () => {
    expect(await list(alice)).toEqual([])
    const res = await bind(alice, second, profileA)
    expect(res.status).toBe(403)
    expect(await code(res)).toBe('proxy_profile_not_granted')
    expect(boundId(second)).toBeNull()
  })

  it('saving other settings with the unchanged proxyProfileId still works', async () => {
    const res = await bind(alice, first, profileA, { timezone: 'Asia/Tokyo' })
    expect(res.status).toBe(200)
    expect(boundId(first)).toBe(profileA)
    expect(h.d1.raw.prepare('SELECT timezone FROM browsers WHERE id = ?').get(first)).toEqual({ timezone: 'Asia/Tokyo' })
  })

  it('after unbinding, the same user cannot bind it back', async () => {
    expect((await bind(alice, first, null)).status).toBe(200)
    expect((await bind(alice, first, profileA)).status).toBe(403)
    expect(boundId(first)).toBeNull()
  })
})

describe('use-level access to a bound Browser', () => {
  it('a share recipient and a pool user can read the credentials without an assignment; each read is audited', async () => {
    const owned = h.addBrowser('alice-1', alice.sub)
    const pool = h.addBrowser('pool-1', null)
    await bind(admin, owned, profileA)
    await bind(admin, pool, profileB)
    h.d1.raw.prepare('INSERT INTO browser_shares (browser_id, user_id) VALUES (?, ?)').run(owned, bob.sub)

    expect(await list(bob)).toEqual([])
    expect((await readProfile(bob, owned)).status).toBe(200)
    expect((await readProfile(bob, pool)).status).toBe(200)
    expect((await readProfile(bob, pool)).status).toBe(200)

    const audits = credentialAudits()
      .map(a => ({ browserId: a.browserId, actor: a.actor, ...JSON.parse(a.details) as { profileId: string, accessRole: string } }))
      .sort((x, y) => x.accessRole.localeCompare(y.accessRole))
    expect(audits).toMatchObject([
      { browserId: pool, actor: 'bob', profileId: profileB, accessRole: 'pool' },
      { browserId: pool, actor: 'bob', profileId: profileB, accessRole: 'pool' },
      { browserId: owned, actor: 'bob', profileId: profileA, accessRole: 'shared' },
    ])
  })

  it('no access to the Browser means no credentials and no audit row', async () => {
    const owned = h.addBrowser('alice-1', alice.sub)
    await bind(admin, owned, profileA)
    await grant(profileA, bob)
    expect((await readProfile(bob, owned)).status).toBe(404)
    expect(credentialAudits()).toEqual([])
  })

  it('a Browser with no bound profile is 404 and leaves no audit row', async () => {
    const owned = h.addBrowser('alice-1', alice.sub)
    expect((await readProfile(alice, owned)).status).toBe(404)
    expect(credentialAudits()).toEqual([])
  })
})

describe('legacy proxy password (launch-secrets)', () => {
  it('returning a stored password is audited; an empty answer is not', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    const secrets = () => h.request(alice, 'GET', `/api/browsers/${browser}/launch-secrets`)

    expect(await (await secrets()).json()).toEqual({ browserId: browser, proxyPassword: null })
    expect(credentialAudits()).toEqual([])

    expect((await h.request(alice, 'PUT', `/api/browsers/${browser}/browser-config`, { proxy: { server: 'http://127.0.0.1:8080', username: 'u', password: 'legacy-secret-pw' } })).status).toBe(200)
    expect(await (await secrets()).json()).toEqual({ browserId: browser, proxyPassword: 'legacy-secret-pw' })
    const audits = credentialAudits()
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0]!.details)).toMatchObject({ source: 'launch_secrets', purpose: 'launch', accessRole: 'owner' })
    expect(audits[0]!.details).not.toContain('legacy-secret-pw')

    // 「测试代理」读口令时记为 test
    expect((await h.request(alice, 'GET', `/api/browsers/${browser}/launch-secrets?purpose=test`)).status).toBe(200)
    const purposes = credentialAudits().map(a => (JSON.parse(a.details) as { purpose: string }).purpose)
    expect(purposes.sort()).toEqual(['launch', 'test'])
  })
})

describe('private profiles (owned by a user)', () => {
  const ENDPOINT = { server: 'http://proxy.example:8080', username: 'u', password: 'private-secret-pw' }
  async function createPrivate(actor: TestActor, name: string): Promise<ProxyProfileSummary> {
    const res = await h.request(actor, 'POST', '/api/proxy-profiles', { name, kind: 'endpoint', config: ENDPOINT })
    expect(res.status).toBe(201)
    return await res.json() as ProxyProfileSummary
  }

  it('a user creates a private profile; only the owner and admins see it', async () => {
    const mine = await createPrivate(alice, 'alice-own')
    expect(mine).toMatchObject({ ownerUserId: alice.sub, ownerUsername: 'alice', hasSecret: true })
    expect(await list(alice)).toEqual(['alice-own'])
    expect(await list(bob)).toEqual([])
    const adminView = (await (await h.request(admin, 'GET', '/api/proxy-profiles')).json() as ProxyProfileSummary[])
    expect(adminView.find(p => p.id === mine.id)).toMatchObject({ ownerUserId: alice.sub, ownerUsername: 'alice' })
    expect(adminView.find(p => p.id === profileA)).toMatchObject({ ownerUserId: null, ownerUsername: null })
  })

  it('admin-created profiles default to team profiles; an admin can still create a private one', async () => {
    const res = await h.request(admin, 'GET', '/api/proxy-profiles')
    expect((await res.json() as ProxyProfileSummary[]).every(p => p.ownerUserId === null)).toBe(true)
    const own = await h.request(admin, 'POST', '/api/proxy-profiles', { name: 'admin-own', kind: 'endpoint', config: ENDPOINT, scope: 'private' })
    expect(await own.json()).toMatchObject({ ownerUserId: admin.sub })
  })

  it('a regular user cannot create a team profile', async () => {
    const res = await h.request(alice, 'POST', '/api/proxy-profiles', { name: 'team?', kind: 'endpoint', config: ENDPOINT, scope: 'team' })
    expect(res.status).toBe(403)
    expect(await list(alice)).toEqual([])
  })

  it('the owner reads, edits and deletes it; other users get 404', async () => {
    const mine = await createPrivate(alice, 'alice-own')
    const detail = await h.request(alice, 'GET', `/api/proxy-profiles/${mine.id}`)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({ config: { password: 'private-secret-pw' } })

    expect((await h.request(bob, 'GET', `/api/proxy-profiles/${mine.id}`)).status).toBe(404)
    expect((await h.request(bob, 'PUT', `/api/proxy-profiles/${mine.id}`, { name: 'stolen' })).status).toBe(404)
    expect((await h.request(bob, 'DELETE', `/api/proxy-profiles/${mine.id}`)).status).toBe(404)

    const renamed = await h.request(alice, 'PUT', `/api/proxy-profiles/${mine.id}`, { name: 'alice-renamed' })
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toMatchObject({ name: 'alice-renamed', ownerUserId: alice.sub })
    expect((await h.request(admin, 'GET', `/api/proxy-profiles/${mine.id}`)).status).toBe(200)
    expect((await h.request(alice, 'DELETE', `/api/proxy-profiles/${mine.id}`)).status).toBe(200)
    expect(await list(alice)).toEqual([])
  })

  it('a regular user still cannot edit or delete team profiles', async () => {
    await grant(profileA, alice)
    expect((await h.request(alice, 'PUT', `/api/proxy-profiles/${profileA}`, { name: 'x' })).status).toBe(404)
    expect((await h.request(alice, 'DELETE', `/api/proxy-profiles/${profileA}`)).status).toBe(404)
  })

  it('private profiles cannot be granted to anyone', async () => {
    const mine = await createPrivate(alice, 'alice-own')
    const res = await grant(mine.id, bob)
    expect(res.status).toBe(400)
    expect(await code(res)).toBe('proxy_profile_private')
  })

  it('the owner binds it and reads the credentials; another user cannot bind it', async () => {
    const mine = await createPrivate(alice, 'alice-own')
    const own = h.addBrowser('alice-1', alice.sub)
    expect((await bind(alice, own, mine.id)).status).toBe(200)
    const res = await readProfile(alice, own)
    expect(await res.json()).toMatchObject({ id: mine.id, config: { password: 'private-secret-pw' } })

    const bobs = h.addBrowser('bob-1', bob.sub)
    const denied = await bind(bob, bobs, mine.id)
    expect(denied.status).toBe(403)
    expect(await code(denied)).toBe('proxy_profile_not_granted')
  })

  it('caps private profiles per user', async () => {
    for (let i = 0; i < 50; i++)
      h.d1.raw.prepare(`INSERT INTO proxy_profiles (id, name, kind, config_json_enc, has_secret, owner_user_id) VALUES (?, ?, 'endpoint', '{}', 0, ?)`).run(`fill-${i}`, `fill-${i}`, alice.sub)
    const res = await h.request(alice, 'POST', '/api/proxy-profiles', { name: 'one-too-many', kind: 'endpoint', config: ENDPOINT })
    expect(res.status).toBe(409)
    expect(await code(res)).toBe('proxy_profile_limit')
    // 上限按人计：别人不受影响
    await createPrivate(bob, 'bob-own')
  })

  it('deleting the user deletes their private profiles and unbinds them', async () => {
    const mine = await createPrivate(alice, 'alice-own')
    const shared = h.addBrowser('shared-1', bob.sub)
    // Admin 把它绑到别人的 Browser 上，用户删除后绑定也要解除
    expect((await bind(admin, shared, mine.id)).status).toBe(200)
    h.d1.raw.prepare('DELETE FROM users WHERE id = ?').run(alice.sub)
    expect(h.d1.raw.prepare('SELECT id FROM proxy_profiles WHERE id = ?').get(mine.id)).toBeUndefined()
    expect(boundId(shared)).toBeNull()
  })
})

describe('Admin global operations log', () => {
  it('lists credential reads under the access source with who / which Browser / which profile', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    await bind(admin, browser, profileA)
    await readProfile(alice, browser)

    const entries = await listAdminOperationsAudit(h.d1, { source: 'access', action: 'proxy_credentials_read' })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      source: 'access',
      action: 'proxy_credentials_read',
      browserId: browser,
      browserName: 'alice-1',
      actorUserId: alice.sub,
      actorUsername: 'alice',
      details: { source: 'proxy_profile', profileId: profileA, profileName: 'node-a' },
    })
    expect(entries[0]!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('the audit row survives deleting the Browser', async () => {
    const browser = h.addBrowser('alice-1', alice.sub)
    await bind(admin, browser, profileA)
    await readProfile(alice, browser)
    h.d1.raw.prepare('DELETE FROM browsers WHERE id = ?').run(browser)
    const rows = credentialAudits()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ browserId: null, actor: 'alice' })
  })
})
