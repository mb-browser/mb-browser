import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserManifest, BrowserSyncVersion } from '@mb-browser/shared'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import {
  bundleKey,
  manifestKey,
  readSyncHead,
  storageStateKey,
  storageStateStagingKey,
  syncHeadKey,
  syncObjectKey,
} from '../lib/sync-keys.js'

vi.mock('../lib/browser-access.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/browser-access.js')>()
  return { ...mod, requireBrowserAccess: vi.fn(async () => ({ ok: true, access: { role: 'admin', ownerUserId: null, ownerUsername: null } })) }
})

const { browserSyncRouter } = await import('./browser-sync.js')
const { browserDataRouter } = await import('./browser-data.js')
const { adminBrowserSnapshotsRouter } = await import('./admin-browser-snapshots.js')
const { adminBrowserCloneRouter } = await import('./admin-browser-clone.js')
const { createBrowserBatchRouter, MAX_BATCH_CLONE } = await import('./browser-batch.js')
const { syncRouter } = await import('./sync.js')

const B = 'b1'
const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const V3 = '33333333-3333-4333-8333-333333333333'
const INSTANCE = 'inst-a'
const HASH_A = 'a'.repeat(64)
const SNAPSHOT_KEY = `browsers/${B}/snapshots/s1.tar.gz`

function version(overrides: Partial<BrowserSyncVersion> = {}): BrowserSyncVersion {
  return {
    version: V1,
    parentVersion: null,
    type: 'full',
    browserId: B,
    lastFullVersion: V1,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes: 0,
    createdAt: '2000-01-01T00:00:00.000Z',
    files: { 'Default/Preferences': { hash: HASH_A, size: 1 } },
    deleted: [],
    ...overrides,
  }
}

const delta = (id: string, parent: string) =>
  version({ version: id, parentVersion: parent, type: 'delta', lastFullVersion: V1 })

async function setup() {
  const h = createSyncRouteHarness((app) => {
    app.route('/api/browsers', browserSyncRouter)
    app.route('/api/browsers', browserDataRouter)
    app.route('/api/sync', syncRouter)
    app.route('/api/admin/browsers', adminBrowserSnapshotsRouter)
    app.route('/api/admin/browsers', adminBrowserCloneRouter)
    app.route('/api/admin/browsers', createBrowserBatchRouter('admin'))
  }, { browserId: B, users: [{ id: 'admin1', role: 'admin' }] })
  h.holdLock(INSTANCE)
  await h.bucket.put(syncObjectKey(B, HASH_A), 'a')
  const api = (path: string, init: { method?: string, body?: unknown, raw?: string } = {}) =>
    h.request(`/api/browsers/${B}${path}`, {
      method: init.method ?? 'POST',
      body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
      instanceId: INSTANCE,
    })
  const admin = (path: string, method = 'POST', body?: unknown) =>
    h.request(`/api/admin/browsers${path}`, { method, user: 'admin1', body: body === undefined ? undefined : JSON.stringify(body) })
  const pushFullV1 = async () => {
    expect((await api(`/sync/bundle-staging/${V1}`, { method: 'PUT', raw: 'v1-tar' })).status).toBe(200)
    expect((await api('/sync/push', { body: version() })).status).toBe(200)
    await h.settle()
  }
  const releaseLock = () => h.d1.raw.prepare('DELETE FROM sync_locks WHERE browser_id = ?').run(B)
  const addSnapshot = async () => {
    await h.bucket.put(SNAPSHOT_KEY, 'snapshot-tar')
    h.d1.raw.prepare(
      `INSERT INTO browser_snapshots (id, browser_id, r2_key, size_bytes, source_instance_id, created_at) VALUES ('s1', ?, ?, 12, 'x', '2026-01-01 00:00:00')`,
    ).run(B, SNAPSHOT_KEY)
  }
  const syncLog = (action: string) =>
    h.d1.raw.prepare('SELECT detail FROM sync_log WHERE browser_id = ? AND action = ?').all(B, action) as Array<{ detail: string | null }>
  return { ...h, api, admin, pushFullV1, releaseLock, addSnapshot, syncLog }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a late materialize must not overwrite a restored bundle', () => {
  it('full V1 → delta V2 (materialize blocked) → lock released → restore → materialize resumes: bundle is still the restored one', async () => {
    const h = await setup()
    await h.pushFullV1()
    expect(await (await h.bucket.get(bundleKey(B)))!.text()).toBe('v1-tar')

    const gate = h.bucket.gateGet(key => key.includes('/sync/objects/'))
    expect((await h.api('/sync/push', { body: delta(V2, V1) })).status).toBe(200)
    await vi.waitFor(() => expect(gate.waiting()).toBe(1))

    // 客户端 push 返回后立即释放锁；物化还卡在读对象
    h.releaseLock()
    await h.addSnapshot()
    expect((await h.admin(`/${B}/snapshots/s1/restore`)).status).toBe(200)
    const restoredHead = (await readSyncHead(h.bucket, B))!
    expect(restoredHead.version).not.toBe(V2)

    gate.release()
    const settled = await h.settle()
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true)

    const bundle = (await h.bucket.get(bundleKey(B)))!
    expect(await bundle.text()).toBe('snapshot-tar')
    expect(bundle.customMetadata?.syncVersion).toBe(restoredHead.version)
    expect((await readSyncHead(h.bucket, B))!.version).toBe(restoredHead.version)
    // 主动放弃不是失败：不写 materialize_fail，也不留暂存
    expect(h.syncLog('materialize_fail')).toEqual([])
    expect(h.bucket.allKeys(`browsers/${B}/bundle-staging/`)).toEqual([])
  })

  it('the restore holds the sync lock as the server: clients cannot acquire or write until it finishes', async () => {
    const h = await setup()
    await h.pushFullV1()
    h.releaseLock()
    await h.addSnapshot()

    // 把恢复卡在写暂存 bundle 这一步
    const gate = h.bucket.gatePut(key => key.includes('/bundle-staging/'))
    const pending = h.admin(`/${B}/snapshots/s1/restore`)
    await vi.waitFor(() => expect(gate.waiting()).toBe(1))

    const lock = h.d1.raw.prepare('SELECT holder_instance_id, holder_user_id FROM sync_locks WHERE browser_id = ?').get(B) as Record<string, string>
    expect(lock.holder_instance_id).toMatch(/^server:restore:/)
    expect(lock.holder_user_id).toBe('@server')

    const acquire = await h.request('/api/sync/lock/acquire', {
      method: 'POST',
      body: JSON.stringify({ browserId: B, instanceId: 'inst-b', ttlSeconds: 600 }),
    })
    expect(acquire.status).toBe(409)
    expect((await acquire.json() as { code: string }).code).toBe('lock_held')
    // 照抄服务端的 holder id 也不算持锁
    const spoofed = await h.request(`/api/browsers/${B}/sync/push`, {
      method: 'POST',
      body: JSON.stringify(delta(V2, V1)),
      instanceId: lock.holder_instance_id,
    })
    expect(spoofed.status).toBe(409)
    expect((await spoofed.json() as { code: string }).code).toBe('lock_not_held')

    gate.release()
    expect((await pending).status).toBe(200)
    expect(h.d1.raw.prepare('SELECT 1 FROM sync_locks WHERE browser_id = ?').get(B)).toBeUndefined()
    expect(await (await h.bucket.get(bundleKey(B)))!.text()).toBe('snapshot-tar')
  })

  it('a second restore / snapshot / clone while the server lock is held → 409 sync_in_progress', async () => {
    const h = await setup()
    await h.pushFullV1()
    h.releaseLock()
    await h.addSnapshot()
    const gate = h.bucket.gatePut(key => key.includes('/bundle-staging/'))
    const pending = h.admin(`/${B}/snapshots/s1/restore`)
    await vi.waitFor(() => expect(gate.waiting()).toBe(1))
    for (const res of [await h.admin(`/${B}/snapshots/s1/restore`), await h.admin(`/${B}/snapshots`), await h.admin(`/${B}/clone`, 'POST', {})]) {
      expect(res.status).toBe(409)
      expect((await res.json() as { code: string }).code).toBe('sync_in_progress')
    }
    gate.release()
    expect((await pending).status).toBe(200)
  })
})

describe('clone and manual snapshot never copy a bundle that is behind head', () => {
  async function staleBundle() {
    const h = await setup()
    await h.pushFullV1()
    // V2 的物化失败：bundle 停在 V1，head 是 V2
    const undo = h.bucket.failOn('get', key => key.includes('/sync/objects/'))
    expect((await h.api('/sync/push', { body: delta(V2, V1) })).status).toBe(200)
    await h.settle()
    expect((await h.bucket.head(bundleKey(B)))!.customMetadata?.syncVersion).toBe(V1)
    expect((await readSyncHead(h.bucket, B))!.version).toBe(V2)
    h.releaseLock()
    return { ...h, undo }
  }
  const browserCount = (h: Awaited<ReturnType<typeof setup>>) =>
    (h.d1.raw.prepare('SELECT COUNT(*) AS n FROM browsers').get() as { n: number }).n

  it('bundle behind head and it cannot be rebuilt → clone and snapshot are refused with 409 bundle_stale', async () => {
    const h = await staleBundle()
    for (const res of [await h.admin(`/${B}/clone`, 'POST', {}), await h.admin(`/${B}/snapshots`)]) {
      expect(res.status).toBe(409)
      const body = await res.json() as { code: string, headVersion: string, bundleVersion: string }
      expect(body).toMatchObject({ code: 'bundle_stale', headVersion: V2, bundleVersion: V1 })
    }
    expect(browserCount(h)).toBe(1)
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM browser_snapshots WHERE source_instance_id = ?').get('admin-manual')).toEqual({ n: 0 })
    expect(h.bucket.allKeys().every(key => key.startsWith(`browsers/${B}/`))).toBe(true)
    // 拒绝后服务端锁已释放
    expect(h.d1.raw.prepare('SELECT 1 FROM sync_locks WHERE browser_id = ?').get(B)).toBeUndefined()
  })

  it('bundle behind head but rebuildable → it is materialized first, then copied', async () => {
    const h = await staleBundle()
    h.undo()
    const snap = await h.admin(`/${B}/snapshots`)
    expect(snap.status).toBe(201)
    const bundle = (await h.bucket.get(bundleKey(B)))!
    expect(bundle.customMetadata?.syncVersion).toBe(V2)
    const snapshot = await snap.json() as { id: string }
    const copied = (await h.bucket.get(`browsers/${B}/snapshots/${snapshot.id}.tar.gz`))!
    expect(new Uint8Array(await copied.arrayBuffer())).toEqual(new Uint8Array(await bundle.arrayBuffer()))

    const clone = await h.admin(`/${B}/clone`, 'POST', {})
    expect(clone.status).toBe(201)
    const cloned = await clone.json() as { id: string }
    const cloneBundle = (await h.bucket.get(bundleKey(cloned.id)))!
    expect(new Uint8Array(await cloneBundle.arrayBuffer())).toEqual(new Uint8Array(await bundle.arrayBuffer()))
    expect(cloneBundle.customMetadata?.syncVersion).toBe((await readSyncHead(h.bucket, cloned.id))!.version)
  })

  it('a bundle-authoritative head whose bundle carries another version cannot be rebuilt → 409', async () => {
    const h = await setup()
    await h.pushFullV1()
    h.releaseLock()
    await h.addSnapshot()
    expect((await h.admin(`/${B}/snapshots/s1/restore`)).status).toBe(200)
    // 模拟「head 已是恢复版本，bundle 却被换成别的」
    await h.bucket.put(bundleKey(B), 'something-else', { customMetadata: { syncVersion: V1 } })
    const res = await h.admin(`/${B}/clone`, 'POST', {})
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('bundle_stale')
  })
})

describe('clone leaves nothing behind when it fails', () => {
  it('an R2 failure after the bundle copy rolls back: no extra browser row, no objects under the new prefix', async () => {
    const h = await setup()
    await h.pushFullV1()
    h.releaseLock()
    const shares = () => (h.d1.raw.prepare('SELECT COUNT(*) AS n FROM browser_shares').get() as { n: number }).n
    const sharesBefore = shares()
    h.bucket.failOn('put', key => key.endsWith('/sync/head.json') && !key.startsWith(`browsers/${B}/`))

    const res = await h.admin(`/${B}/clone`, 'POST', {})
    expect(res.status).toBe(500)
    expect(h.d1.raw.prepare('SELECT id FROM browsers').all()).toEqual([{ id: B }])
    expect(shares()).toBe(sharesBefore)
    expect(h.bucket.allKeys().filter(key => !key.startsWith(`browsers/${B}/`))).toEqual([])
    expect(h.d1.raw.prepare('SELECT 1 FROM sync_locks WHERE browser_id = ?').get(B)).toBeUndefined()
  })

  it('a D1 failure after the browser row is inserted also rolls back the row and the objects', async () => {
    const h = await setup()
    await h.pushFullV1()
    h.releaseLock()
    // 审计表写入失败：发生在 browsers 行与标签都写完之后
    h.d1.raw.exec('DROP TABLE browser_metadata_audit')
    const res = await h.admin(`/${B}/clone`, 'POST', {})
    expect(res.status).toBe(500)
    expect(h.d1.raw.prepare('SELECT id FROM browsers').all()).toEqual([{ id: B }])
    expect(h.bucket.allKeys().filter(key => !key.startsWith(`browsers/${B}/`))).toEqual([])
  })

  it('a successful clone has head, bundle and an ISO created_at in its audit row', async () => {
    const h = await setup()
    await h.pushFullV1()
    h.releaseLock()
    const res = await h.admin(`/${B}/clone`, 'POST', {})
    expect(res.status).toBe(201)
    const cloned = await res.json() as { id: string }
    expect(await h.bucket.head(syncHeadKey(cloned.id))).not.toBeNull()
    expect(await h.bucket.head(bundleKey(cloned.id))).not.toBeNull()
    const audit = h.d1.raw.prepare('SELECT created_at FROM browser_metadata_audit WHERE browser_id = ?').get(cloned.id) as { created_at: string }
    expect(audit.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it(`batch clone is capped at ${MAX_BATCH_CLONE} per request`, async () => {
    const h = await setup()
    const ids = Array.from({ length: MAX_BATCH_CLONE + 1 }, (_, i) => `id-${i}`)
    const tooMany = await h.admin('/batch', 'POST', { ids, action: 'clone' })
    expect(tooMany.status).toBe(400)
    expect((await tooMany.json() as { code: string }).code).toBe('batch_too_large')
    // 其余动作仍按原上限
    const tags = await h.admin('/batch', 'POST', { ids, action: 'tag_add', payload: { tagIds: ['t'] } })
    expect(tags.status).toBe(200)
  })
})

describe('consecutive sync failures are counted across storage-state uploads', () => {
  it('three rounds of "PUT storage-state → POST sync/fail" count 1, 2, 3 and alert on the third', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const h = await setup()
    Object.assign(h.env, { ALERT_WEBHOOK_URL: 'https://alert.example/hook' })
    const counts: number[] = []
    let alerted = false
    for (let i = 0; i < 3; i++) {
      expect((await h.api('/storage-state', { method: 'PUT', raw: '{"cookies":[]}' })).status).toBe(200)
      await h.settle()
      const res = await h.api('/sync/fail', { body: { phase: 'uploading_bundle', message: 'network down' } })
      const body = await res.json() as { consecutiveFailures: number, alerted: boolean }
      counts.push(body.consecutiveFailures)
      alerted = body.alerted
    }
    expect(counts).toEqual([1, 2, 3])
    expect(alerted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a successful push is still the boundary', async () => {
    const h = await setup()
    for (let i = 0; i < 2; i++)
      await h.api('/sync/fail', { body: { phase: 'uploading_bundle', message: 'x' } })
    await h.pushFullV1()
    const res = await h.api('/sync/fail', { body: { phase: 'uploading_bundle', message: 'x' } })
    expect((await res.json() as { consecutiveFailures: number }).consecutiveFailures).toBe(1)
  })
})

describe('sync/fail input is bounded', () => {
  it('a huge message is truncated before it reaches the alert webhook', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const h = await setup()
    Object.assign(h.env, { ALERT_WEBHOOK_URL: 'https://alert.example/hook' })
    for (let i = 0; i < 3; i++)
      await h.api('/sync/fail', { body: { phase: 'uploading_bundle', message: 'x'.repeat(200_000) } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const sent = String(fetchMock.mock.calls[0]![1]!.body)
    expect(sent.length).toBeLessThan(4000)
    expect(h.syncLog('sync_fail').every(row => (row.detail?.length ?? 0) <= 500)).toBe(true)
  })

  it('reports beyond the per-browser budget are answered 429 and not recorded', async () => {
    const h = await setup()
    const statuses: number[] = []
    for (let i = 0; i < 25; i++)
      statuses.push((await h.api('/sync/fail', { body: { phase: 'uploading_bundle', message: 'x' } })).status)
    expect(statuses.filter(s => s === 200).length).toBe(20)
    expect(statuses.slice(20).every(s => s === 429)).toBe(true)
    expect(h.syncLog('sync_fail')).toHaveLength(20)
  })
})

describe('storage-state follows the sync version', () => {
  const state = (name: string) => JSON.stringify({ cookies: [{ name }] })

  it('staged storage-state becomes official only when its push succeeds', async () => {
    const h = await setup()
    await h.bucket.put(storageStateKey(B), state('old'))
    expect((await h.api(`/sync/storage-state-staging/${V1}`, { method: 'PUT', raw: state('v1') })).status).toBe(200)
    // push 之前正式对象不变
    expect(await (await h.bucket.get(storageStateKey(B)))!.text()).toBe(state('old'))
    await h.pushFullV1()
    expect(await (await h.bucket.get(storageStateKey(B)))!.text()).toBe(state('v1'))
    expect(await h.bucket.head(storageStateStagingKey(B, V1))).toBeNull()
    const manifest = await (await h.bucket.get(manifestKey(B)))!.json<BrowserManifest>()
    expect(manifest.storageStateUpdatedAt).toBeTruthy()
  })

  it('a rejected push (conflict) drops the staged storage-state and keeps the cloud one', async () => {
    const h = await setup()
    await h.pushFullV1()
    await h.bucket.put(storageStateKey(B), state('cloud'))
    // 另一端已推进到 V2；本端基于 V1 再推 V3 会 409
    expect((await h.api('/sync/push', { body: delta(V2, V1) })).status).toBe(200)
    await h.settle()
    expect((await h.api(`/sync/storage-state-staging/${V3}`, { method: 'PUT', raw: state('mine') })).status).toBe(200)
    const res = await h.api('/sync/push', { body: delta(V3, V1) })
    expect(res.status).toBe(409)
    expect(await (await h.bucket.get(storageStateKey(B)))!.text()).toBe(state('cloud'))
    expect(await h.bucket.head(storageStateStagingKey(B, V3))).toBeNull()
  })

  it('staging requires the lock, a UUID and a JSON body', async () => {
    const h = await setup()
    expect((await h.api('/sync/storage-state-staging/not-a-uuid', { method: 'PUT', raw: '{}' })).status).toBe(400)
    expect((await h.api(`/sync/storage-state-staging/${V1}`, { method: 'PUT', raw: 'not json' })).status).toBe(400)
    const other = await h.request(`/api/browsers/${B}/sync/storage-state-staging/${V1}`, { method: 'PUT', body: '{}', instanceId: 'someone-else' })
    expect(other.status).toBe(409)
  })

  it('the official storage-state is written only by the current lock holder', async () => {
    const h = await setup()
    const put = (instanceId: string) =>
      h.request(`/api/browsers/${B}/storage-state`, { method: 'PUT', body: state('periodic'), instanceId })

    expect((await put(INSTANCE)).status).toBe(200)
    const stranger = await put('someone-else')
    expect(stranger.status).toBe(409)
    expect((await stranger.json() as { code: string }).code).toBe('lock_not_held')

    // 丢锁后（别人已接管）周期抓取的写入被拒，云端仍是持锁期间最后一次的内容
    h.holdLock('taker', { userId: 'u1' })
    expect((await put(INSTANCE)).status).toBe(409)
    // 无人持锁时也不隐式获取：丢锁后的迟到写入正是要挡住的
    h.releaseLock()
    expect((await put(INSTANCE)).status).toBe(409)
    expect(await (await h.bucket.get(storageStateKey(B)))!.text()).toBe(state('periodic'))
  })

  it('restoring a snapshot invalidates the storage-state of the pre-restore session', async () => {
    const h = await setup()
    await h.pushFullV1()
    expect((await h.api('/storage-state', { method: 'PUT', raw: state('last-session') })).status).toBe(200)
    await h.settle()
    h.releaseLock()
    await h.addSnapshot()
    expect((await h.admin(`/${B}/snapshots/s1/restore`)).status).toBe(200)
    expect(await h.bucket.head(storageStateKey(B))).toBeNull()
    expect((await h.api('/storage-state', { method: 'GET' })).status).toBe(404)
    const manifest = await (await h.bucket.get(manifestKey(B)))!.json<BrowserManifest>()
    expect(manifest.storageStateUpdatedAt).toBeNull()
  })
})
