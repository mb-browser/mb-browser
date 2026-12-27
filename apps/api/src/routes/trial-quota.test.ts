import { describe, expect, it, vi } from 'vitest'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { createActorRouteHarness, type TestActor } from '../test/actor-route-harness.js'
import { createMockObjectStore } from '../test/mock-object-store.js'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { bundleKey, bundleStagingKey, syncHeadKey, syncObjectKey, syncVersionKey } from '../lib/sync-keys.js'
import { measureBrowserStorageBytes } from '../lib/trial-storage.js'
import { browsersRouter } from './browsers.js'
import { browserCloneRouter } from './browser-clone.js'
import { browserSharesRouter } from './browser-shares.js'
import { browserPackageLicensesRouter } from './browser-package-licenses.js'
import { browserConfigRouter } from './browser-config.js'
import { proxyProfilesRouter } from './proxy-profiles.js'
import { adminBrowserOwnerRouter } from './admin-browser-owner.js'
import { browserSyncRouter } from './browser-sync.js'
import type { ObjectStore } from '../ports/object-store.js'

// ADR-023 §5：试用配额与能力开关（按 Browser owner 计）

const FUTURE = () => new Date(Date.now() + 7 * 86_400_000).toISOString()

function harness() {
  const h = createActorRouteHarness((app) => {
    app.route('/api/browsers', browsersRouter)
    app.route('/api/browsers', browserCloneRouter)
    app.route('/api/browsers', browserSharesRouter)
    app.route('/api/browsers', browserPackageLicensesRouter)
    app.route('/api/browsers', browserConfigRouter)
    app.route('/api/proxy-profiles', proxyProfilesRouter)
    app.route('/api/admin/browsers', adminBrowserOwnerRouter)
  })
  const bucket = createMockObjectStore()
  ;(h.env as unknown as { STORAGE: ObjectStore }).STORAGE = bucket
  const makeTrial = (actor: TestActor, expiresAt = FUTURE()) =>
    h.d1.raw.prepare('UPDATE users SET trial_expires_at = ? WHERE id = ?').run(expiresAt, actor.sub)
  const setting = (key: string, value: string) =>
    h.d1.raw.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  return { ...h, bucket, makeTrial, setting }
}

async function code(res: Response): Promise<string | undefined> {
  return (await res.clone().json() as { code?: string }).code
}

describe('browser count quota', () => {
  it('trial users can own at most trial.max_browsers; regular users are unlimited', async () => {
    const h = harness()
    const trial = h.addUser('trial')
    const regular = h.addUser('regular')
    h.makeTrial(trial)
    for (let i = 0; i < 2; i++)
      expect((await h.request(trial, 'POST', '/api/browsers', { name: `t${i}` })).status).toBe(201)
    const third = await h.request(trial, 'POST', '/api/browsers', { name: 't3' })
    expect(third.status).toBe(403)
    expect(await third.json()).toMatchObject({ code: 'quota_exceeded', quota: 'browsers', limit: 2, used: 2 })
    for (let i = 0; i < 3; i++)
      expect((await h.request(regular, 'POST', '/api/browsers', { name: `r${i}` })).status).toBe(201)

    h.setting('trial.max_browsers', '3')
    expect((await h.request(trial, 'POST', '/api/browsers', { name: 't3' })).status).toBe(201)
  })

  it('an admin assigning a browser to a trial user is limited by the owner quota', async () => {
    const h = harness()
    const admin = h.addUser('admin', 'admin')
    const trial = h.addUser('trial')
    h.makeTrial(trial)
    h.setting('trial.max_browsers', '1')
    h.addBrowser('owned', trial.sub)
    const res = await h.request(admin, 'POST', '/api/browsers', { name: 'assigned', ownerUserId: trial.sub })
    expect(await code(res)).toBe('quota_exceeded')
    // 共享池不受影响
    expect((await h.request(admin, 'POST', '/api/browsers', { name: 'pool' })).status).toBe(201)
  })

  it('cloning is limited by count, and by storage including the copied bundle', async () => {
    const h = harness()
    const trial = h.addUser('trial')
    h.makeTrial(trial)
    const source = h.addBrowser('src', trial.sub)
    h.addBrowser('second', trial.sub)
    const atLimit = await h.request(trial, 'POST', `/api/browsers/${source}/clone`, {})
    expect(atLimit.status).toBe(403)
    expect(await code(atLimit)).toBe('quota_exceeded')

    h.setting('trial.max_browsers', '5')
    h.setting('trial.max_storage_bytes', '1000')
    await h.bucket.put(bundleKey(source), new Uint8Array(600))
    const overStorage = await h.request(trial, 'POST', `/api/browsers/${source}/clone`, {})
    expect(overStorage.status).toBe(403)
    expect(await overStorage.json()).toMatchObject({ code: 'quota_exceeded', quota: 'storage', limit: 1000, used: 1200 })
  })

  it('transfers into a trial account respect its quota (user transfer and admin owner change)', async () => {
    const h = harness()
    const admin = h.addUser('admin', 'admin')
    const owner = h.addUser('owner')
    const trial = h.addUser('trial')
    h.makeTrial(trial)
    h.setting('trial.max_browsers', '1')
    h.addBrowser('trial-own', trial.sub)
    const browser = h.addBrowser('gift', owner.sub)
    const transfer = await h.request(owner, 'POST', `/api/browsers/${browser}/transfer`, { username: 'trial' })
    expect(await code(transfer)).toBe('quota_exceeded')
    const assign = await h.request(admin, 'PUT', `/api/admin/browsers/${browser}/owner`, { ownerUserId: trial.sub })
    expect(await code(assign)).toBe('quota_exceeded')
  })
})

describe('trial capability gates', () => {
  it('package export is disabled for trial users unless trial.allow_package_export', async () => {
    const h = harness()
    const trial = h.addUser('trial')
    h.makeTrial(trial)
    const browser = h.addBrowser('b', trial.sub)
    const res = await h.request(trial, 'POST', `/api/browsers/${browser}/package-licenses`, {})
    expect(res.status).toBe(403)
    expect(await code(res)).toBe('trial_feature_disabled')
    h.setting('trial.allow_package_export', 'true')
    const allowed = await h.request(trial, 'POST', `/api/browsers/${browser}/package-licenses`, {})
    expect(await code(allowed)).not.toBe('trial_feature_disabled')
  })

  it('trial users cannot set a new proxy, but can keep saving an existing one', async () => {
    const h = harness()
    const trial = h.addUser('trial')
    h.makeTrial(trial)
    const browser = h.addBrowser('b', trial.sub)
    const res = await h.request(trial, 'PUT', `/api/browsers/${browser}/browser-config`, { proxy: { server: 'socks5://192.0.2.1:1080' } })
    expect(res.status).toBe(403)
    expect(await code(res)).toBe('trial_feature_disabled')

    h.d1.raw.prepare(`INSERT INTO proxy_profiles (id, name, kind, config_json_enc) VALUES ('p1', 'p', 'endpoint', 'x')`).run()
    const bind = await h.request(trial, 'PUT', `/api/browsers/${browser}/browser-config`, { proxyProfileId: 'p1' })
    expect(await code(bind)).toBe('trial_feature_disabled')

    // 已由 Admin 配好的代理：表单原样带回不应挡住保存
    h.d1.raw.prepare(`UPDATE browsers SET proxy_server = 'socks5://192.0.2.1:1080' WHERE id = ?`).run(browser)
    const resave = await h.request(trial, 'PUT', `/api/browsers/${browser}/browser-config`, { proxy: { server: 'socks5://192.0.2.1:1080' }, locale: 'en-US' })
    expect(resave.status).toBe(200)
    // 清除代理不受限
    expect((await h.request(trial, 'PUT', `/api/browsers/${browser}/browser-config`, { proxy: null })).status).toBe(200)

    h.setting('trial.allow_proxy_profiles', 'true')
    expect((await h.request(trial, 'PUT', `/api/browsers/${browser}/browser-config`, { proxy: { server: 'socks5://192.0.2.2:1080' } })).status).toBe(200)
  })

  it('admins cannot grant proxy profiles to trial users while the gate is off', async () => {
    const h = harness()
    const admin = h.addUser('admin', 'admin')
    const trial = h.addUser('trial')
    h.makeTrial(trial)
    h.d1.raw.prepare(`INSERT INTO proxy_profiles (id, name, kind, config_json_enc) VALUES ('p1', 'p', 'endpoint', 'x')`).run()
    const res = await h.request(admin, 'PUT', `/api/proxy-profiles/p1/grants/${trial.sub}`)
    expect(await code(res)).toBe('trial_feature_disabled')
  })
})

// ---------------------------------------------------------------------------
// 同步提交的存储配额
// ---------------------------------------------------------------------------

vi.mock('../lib/browser-access.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/browser-access.js')>()
  return {
    ...mod,
    // 同步夹具绕过 JWT，访问控制在其它用例里已覆盖；这里只放行同步路由的 guard
    requireBrowserAccess: vi.fn(async (...args: Parameters<typeof mod.requireBrowserAccess>) => {
      const [, actor, browserId] = args
      if (browserId === 'sb1' && actor)
        return { ok: true as const }
      return mod.requireBrowserAccess(...args)
    }),
  }
})

const VID = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_OLD = 'c'.repeat(64)

function version(id: string, files: BrowserSyncVersion['files'], overrides: Partial<BrowserSyncVersion> = {}): BrowserSyncVersion {
  return {
    version: id,
    parentVersion: null,
    type: 'full',
    browserId: 'sb1',
    lastFullVersion: id,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes: 0,
    createdAt: '2000-01-01T00:00:00.000Z',
    files,
    deleted: [],
    ...overrides,
  }
}

async function syncSetup() {
  const h = createSyncRouteHarness(app => app.route('/api/browsers', browserSyncRouter), { browserId: 'sb1' })
  h.d1.raw.prepare(`UPDATE browsers SET owner_user_id = 'u1' WHERE id = 'sb1'`).run()
  h.d1.raw.prepare('UPDATE users SET trial_expires_at = ? WHERE id = ?').run(FUTURE(), 'u1')
  h.d1.raw.prepare(`INSERT INTO app_settings (key, value) VALUES ('trial.max_storage_bytes', '1000')`).run()
  h.holdLock('inst')
  const push = (body: BrowserSyncVersion) => h.request('/api/browsers/sb1/sync/push', { method: 'POST', body: JSON.stringify(body), instanceId: 'inst' })
  return { ...h, push }
}

describe('sync push storage quota', () => {
  it('counts server-recorded object sizes, not the sizes the client declares', async () => {
    const h = await syncSetup()
    await h.bucket.put(syncObjectKey('sb1', HASH_A), new Uint8Array(700))
    await h.bucket.put(syncObjectKey('sb1', HASH_B), new Uint8Array(400))
    // 客户端谎报 size=1，仍按 R2 实际大小 1100 计
    const res = await h.push(version(VID, { a: { hash: HASH_A, size: 1 }, b: { hash: HASH_B, size: 1 } }))
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'quota_exceeded', quota: 'storage', limit: 1000, used: 1100 })
    expect(await h.bucket.head(syncHeadKey('sb1'))).toBeNull()
  })

  it('accepts pushes under the limit and ignores objects the new version no longer references', async () => {
    const h = await syncSetup()
    await h.bucket.put(syncObjectKey('sb1', HASH_A), new Uint8Array(700))
    await h.bucket.put(syncObjectKey('sb1', HASH_OLD), new Uint8Array(900))
    const res = await h.push(version(VID, { a: { hash: HASH_A, size: 700 } }))
    expect(res.status).toBe(200)
    await h.settle()
  })

  it('a full push counts the staged bundle instead of the bundle it replaces, and discards staging on rejection', async () => {
    const h = await syncSetup()
    await h.bucket.put(syncObjectKey('sb1', HASH_A), new Uint8Array(100))
    await h.bucket.put(bundleKey('sb1'), new Uint8Array(800))
    await h.bucket.put(bundleStagingKey('sb1', VID), new Uint8Array(500))
    expect((await h.push(version(VID, { a: { hash: HASH_A, size: 100 } }))).status).toBe(200)
    await h.settle()

    await h.bucket.put(bundleStagingKey('sb1', V2), new Uint8Array(950))
    const res = await h.push(version(V2, { a: { hash: HASH_A, size: 100 } }, { parentVersion: VID, lastFullVersion: V2 }))
    expect(await code(res)).toBe('quota_exceeded')
    expect(await h.bucket.head(bundleStagingKey('sb1', V2))).toBeNull()
  })

  it('pool browsers and regular owners are not limited', async () => {
    const h = await syncSetup()
    h.d1.raw.prepare(`UPDATE users SET trial_expires_at = NULL WHERE id = 'u1'`).run()
    await h.bucket.put(syncObjectKey('sb1', HASH_A), new Uint8Array(5000))
    expect((await h.push(version(VID, { a: { hash: HASH_A, size: 5000 } }))).status).toBe(200)
    await h.settle()
  })
})

describe('measureBrowserStorageBytes', () => {
  it('counts head-referenced objects, bundle and metadata; skips staging, snapshots and unreferenced objects', async () => {
    const bucket = createMockObjectStore()
    await bucket.put(syncVersionKey('m1', VID), JSON.stringify(version(VID, { a: { hash: HASH_A, size: 1 } })))
    await bucket.put(syncHeadKey('m1'), JSON.stringify({ version: VID }))
    await bucket.put(syncObjectKey('m1', HASH_A), new Uint8Array(10))
    await bucket.put(syncObjectKey('m1', HASH_OLD), new Uint8Array(1000))
    await bucket.put(bundleKey('m1'), new Uint8Array(20))
    await bucket.put(bundleStagingKey('m1', V2), new Uint8Array(1000))
    await bucket.put('browsers/m1/snapshots/s1.tar.gz', new Uint8Array(1000))
    const metadata = (await bucket.head(syncVersionKey('m1', VID)))!.size + (await bucket.head(syncHeadKey('m1')))!.size
    expect(await measureBrowserStorageBytes(bucket, 'm1')).toBe(10 + 20 + metadata)
  })
})
