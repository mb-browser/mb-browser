import { describe, expect, it, vi } from 'vitest'
import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { bundleKey, bundleStagingKey, syncHeadKey, syncObjectKey, syncVersionKey } from '../lib/sync-keys.js'

vi.mock('../lib/browser-access.js', () => ({
  requireBrowserAccess: vi.fn(async () => ({ ok: true })),
}))

const { browserSyncRouter } = await import('./browser-sync.js')
const { browserDataRouter } = await import('./browser-data.js')

const BROWSER_ID = 'b1'
const VID = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const V3 = '33333333-3333-4333-8333-333333333333'
const INSTANCE = 'inst-a'
const HASH_A = 'a'.repeat(64)

function fullVersion(overrides: Partial<BrowserSyncVersion> = {}): BrowserSyncVersion {
  return {
    version: VID,
    parentVersion: null,
    type: 'full',
    browserId: BROWSER_ID,
    lastFullVersion: VID,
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

async function setup(opts: { lock?: boolean } = {}) {
  const h = createSyncRouteHarness((app) => {
    app.route('/api/browsers', browserSyncRouter)
    app.route('/api/browsers', browserDataRouter)
  }, { browserId: BROWSER_ID })
  if (opts.lock !== false)
    h.holdLock(INSTANCE)
  await h.bucket.put(syncObjectKey(BROWSER_ID, HASH_A), 'a')
  const push = (body: unknown, init: { instanceId?: string, query?: string } = {}) =>
    h.request(`/api/browsers/${BROWSER_ID}/sync/push${init.query ?? ''}`, {
      method: 'POST',
      body: JSON.stringify(body),
      instanceId: init.instanceId ?? INSTANCE,
    })
  const putStaging = (versionId: string, body: string, instanceId = INSTANCE) =>
    h.request(`/api/browsers/${BROWSER_ID}/sync/bundle-staging/${versionId}`, { method: 'PUT', body, instanceId })
  return { ...h, push, putStaging }
}

describe('POST /:id/sync/push validation', () => {
  it('accepts a legal first full push and overrides createdAt with server time', async () => {
    const { bucket, push } = await setup()
    const res = await push(fullVersion())
    expect(res.status).toBe(200)
    const stored = await (await bucket.get(syncVersionKey(BROWSER_ID, VID)))!.json<BrowserSyncVersion>()
    expect(stored.createdAt).not.toBe('2000-01-01T00:00:00.000Z')
  })

  it.each<[string, Partial<BrowserSyncVersion>]>([
    ['../ path', { files: { '../x': { hash: HASH_A, size: 1 } } }],
    ['absolute path', { files: { '/etc/passwd': { hash: HASH_A, size: 1 } } }],
    ['invalid hash', { files: { a: { hash: 'nope', size: 1 } } }],
    ['deleted ../', { deleted: ['../../evil'] }],
  ])('rejects %s with 400 invalid_body', async (_label, overrides) => {
    const { push } = await setup()
    const res = await push(fullVersion(overrides))
    expect(res.status).toBe(400)
    expect((await res.json() as { code?: string }).code).toBe('invalid_body')
  })

  it('rejects a duplicate of an older (non-head) version id', async () => {
    const { push } = await setup()
    expect((await push(fullVersion())).status).toBe(200)
    expect((await push(fullVersion({ version: V2, parentVersion: VID, lastFullVersion: V2 }))).status).toBe(200)
    const res = await push(fullVersion({ parentVersion: V2 }))
    expect([400, 409]).toContain(res.status)
  })

  it('033: re-pushing the version that is already head (client retry after a lost response) is idempotent and keeps staging', async () => {
    const { bucket, push, putStaging } = await setup()
    expect((await push(fullVersion())).status).toBe(200)
    // 首个请求的暂存仍在（模拟它尚未提升完），重试不得清理
    await putStaging(VID, 'tar-in-flight')
    const res = await push(fullVersion())
    expect(res.status).toBe(200)
    expect((await res.json() as { head: { version: string } }).head.version).toBe(VID)
    expect(await bucket.head(bundleStagingKey(BROWSER_ID, VID))).not.toBeNull()
  })
})

describe('PUT /:id/sync/objects/:hash (D1)', () => {
  it('refreshes uploaded when the object already exists so GC will not reap it', async () => {
    const { bucket, request } = await setup()
    const body = new TextEncoder().encode('payload')
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map(b => b.toString(16).padStart(2, '0')).join('')
    const put = () => request(`/api/browsers/${BROWSER_ID}/sync/objects/${hash}`, { method: 'PUT', body, instanceId: INSTANCE })

    expect((await put()).status).toBe(200)
    const key = syncObjectKey(BROWSER_ID, hash)
    bucket.setUploaded(key, new Date(0))
    expect((await put()).status).toBe(200)
    expect((await bucket.head(key))!.uploaded.getTime()).toBeGreaterThan(0)
  })
})

describe('push background tasks are isolated', () => {
  it('a throwing materialize still lets prune and GC run, and no snapshot is created', async () => {
    const { bucket, push, settle, d1 } = await setup()
    expect((await push(fullVersion({ files: { A: { hash: HASH_A, size: 1 } } }))).status).toBe(200)
    await settle()
    const snapshotsAfterFull = d1.raw.prepare('SELECT COUNT(*) AS n FROM browser_snapshots').get() as { n: number }

    const orphan = 'c'.repeat(64)
    await bucket.put(syncObjectKey(BROWSER_ID, orphan), 'orphan')
    bucket.setUploaded(syncObjectKey(BROWSER_ID, orphan), new Date(0))
    bucket.failOn('get', key => key.includes('/sync/objects/'))

    const delta = fullVersion({ version: V2, parentVersion: VID, type: 'delta', files: { A: { hash: HASH_A, size: 1 } } })
    expect((await push(delta)).status).toBe(200)
    const results = await settle()
    expect(results.every(r => r.status === 'fulfilled')).toBe(true)
    expect(await bucket.head(syncObjectKey(BROWSER_ID, orphan))).toBeNull()
    expect((d1.raw.prepare('SELECT COUNT(*) AS n FROM browser_snapshots').get() as { n: number }).n).toBe(snapshotsAfterFull.n)
  })
})

describe('head CAS', () => {
  it('two concurrent pushes from the same parent: exactly one wins, loser gets 409 and its version JSON is removed', async () => {
    const { bucket, push } = await setup()
    expect((await push(fullVersion())).status).toBe(200)

    const gate = bucket.gatePut(key => key === syncHeadKey(BROWSER_ID))
    const a = push(fullVersion({ version: V2, parentVersion: VID, type: 'delta' }))
    const b = push(fullVersion({ version: V3, parentVersion: VID, type: 'delta' }))
    await vi.waitFor(() => expect(gate.waiting()).toBe(2))
    gate.release()
    const [ra, rb] = await Promise.all([a, b])

    const statuses = [ra.status, rb.status].sort()
    expect(statuses).toEqual([200, 409])
    const loser = ra.status === 409 ? ra : rb
    const loserVersion = ra.status === 409 ? V2 : V3
    const body = await loser.json() as { code: string, headVersion: string }
    expect(body.code).toBe('sync_conflict')
    const head = await (await bucket.get(syncHeadKey(BROWSER_ID)))!.json<BrowserSyncHead>()
    expect(body.headVersion).toBe(head.version)
    expect(head.version).not.toBe(loserVersion)
    expect(await bucket.head(syncVersionKey(BROWSER_ID, loserVersion))).toBeNull()
  })

  it('two concurrent first pushes (no head yet): only one creates the head', async () => {
    const { bucket, push } = await setup()
    const gate = bucket.gatePut(key => key === syncHeadKey(BROWSER_ID))
    const a = push(fullVersion({ version: V2, lastFullVersion: V2 }))
    const b = push(fullVersion({ version: V3, lastFullVersion: V3 }))
    await vi.waitFor(() => expect(gate.waiting()).toBe(2))
    gate.release()
    const statuses = (await Promise.all([a, b])).map(r => r.status).sort()
    expect(statuses).toEqual([200, 409])
  })

  it('force=1 skips the parent check but still loses a concurrent CAS', async () => {
    const { bucket, push } = await setup()
    expect((await push(fullVersion())).status).toBe(200)
    const gate = bucket.gatePut(key => key === syncHeadKey(BROWSER_ID))
    const forced = push(fullVersion({ version: V2, parentVersion: null, lastFullVersion: V2 }), { query: '?force=1' })
    const normal = push(fullVersion({ version: V3, parentVersion: VID, type: 'delta' }))
    await vi.waitFor(() => expect(gate.waiting()).toBe(2))
    gate.release()
    const statuses = (await Promise.all([forced, normal])).map(r => r.status).sort()
    expect(statuses).toEqual([200, 409])
  })
})

describe('lock required for writes', () => {
  it('push while another instance holds an unexpired lock → 409 lock_not_held, head untouched', async () => {
    const { bucket, push, holdLock } = await setup({ lock: false })
    holdLock('someone-else')
    const res = await push(fullVersion())
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_not_held')
    expect(await bucket.head(syncHeadKey(BROWSER_ID))).toBeNull()
  })

  it('push with the holder instance id but a different user → 409', async () => {
    const { request, holdLock } = await setup({ lock: false })
    holdLock(INSTANCE, { userId: 'u2' })
    const res = await request(`/api/browsers/${BROWSER_ID}/sync/push`, { method: 'POST', body: JSON.stringify(fullVersion()), instanceId: INSTANCE })
    expect(res.status).toBe(409)
  })

  it('sync object PUT and staging PUT are refused while someone else holds the lock', async () => {
    const { request, putStaging, holdLock } = await setup({ lock: false })
    holdLock('someone-else')
    const body = new TextEncoder().encode('x')
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map(b => b.toString(16).padStart(2, '0')).join('')
    expect((await request(`/api/browsers/${BROWSER_ID}/sync/objects/${hash}`, { method: 'PUT', body, instanceId: INSTANCE })).status).toBe(409)
    expect((await putStaging(V2, 'tar')).status).toBe(409)
  })
})

describe('implicit lock acquire when nobody holds the lock', () => {
  const lockRow = (d1: Awaited<ReturnType<typeof setup>>['d1']) =>
    d1.raw.prepare('SELECT * FROM sync_locks WHERE browser_id = ?').get(BROWSER_ID) as Record<string, string | null> | undefined

  it('no lock + legal caller: push succeeds and the lock row belongs to the caller (instance + user)', async () => {
    const { bucket, push, d1 } = await setup({ lock: false })
    const before = Date.now()
    const res = await push(fullVersion())
    expect(res.status).toBe(200)
    expect(await bucket.head(syncHeadKey(BROWSER_ID))).not.toBeNull()
    const row = lockRow(d1)!
    expect(row.holder_instance_id).toBe(INSTANCE)
    expect(row.holder_user_id).toBe('u1')
    expect(row.renewed_at).toBeTruthy()
    expect(Date.parse(row.expires_at!)).toBeGreaterThan(before + 500_000)
  })

  it('an expired lock left by anyone is taken over by the writer', async () => {
    const { push, holdLock, d1 } = await setup({ lock: false })
    holdLock('gone', { userId: 'u2', ttlMs: -1000 })
    expect((await push(fullVersion())).status).toBe(200)
    expect(lockRow(d1)!.holder_instance_id).toBe(INSTANCE)
    expect(lockRow(d1)!.holder_user_id).toBe('u1')
  })

  it('object PUT and staging PUT also acquire implicitly', async () => {
    for (const run of [
      async (h: Awaited<ReturnType<typeof setup>>) => {
        const body = new TextEncoder().encode('x')
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map(b => b.toString(16).padStart(2, '0')).join('')
        return h.request(`/api/browsers/${BROWSER_ID}/sync/objects/${hash}`, { method: 'PUT', body, instanceId: INSTANCE })
      },
      (h: Awaited<ReturnType<typeof setup>>) => h.putStaging(V2, 'tar'),
    ]) {
      const h = await setup({ lock: false })
      expect((await run(h)).status).toBe(200)
      expect(lockRow(h.d1)!.holder_instance_id).toBe(INSTANCE)
    }
  })

  it('missing X-Instance-Id → 409 and no lock row is created', async () => {
    const { request, d1, bucket } = await setup({ lock: false })
    const res = await request(`/api/browsers/${BROWSER_ID}/sync/push`, { method: 'POST', body: JSON.stringify(fullVersion()) })
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_not_held')
    expect(lockRow(d1)).toBeUndefined()
    expect(await bucket.head(syncHeadKey(BROWSER_ID))).toBeNull()
  })

  it('two writers without a lock: the implicit acquire is atomic, only one becomes holder', async () => {
    const { push, d1 } = await setup({ lock: false })
    const [a, b] = await Promise.all([
      push(fullVersion({ version: V2, lastFullVersion: V2 }), { instanceId: 'inst-x' }),
      push(fullVersion({ version: V3, lastFullVersion: V3 }), { instanceId: 'inst-y' }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(lockRow(d1)!.holder_instance_id).toBe(a.status === 200 ? 'inst-x' : 'inst-y')
  })

  it('032: an instance revoked by an admin cannot take the lock back by writing', async () => {
    const { push, d1, bucket } = await setup({ lock: false })
    d1.raw.prepare(
      `INSERT INTO sync_lock_revocations (browser_id, instance_id, action, revoked_at) VALUES (?, ?, 'lock_force_release', ?)`,
    ).run(BROWSER_ID, INSTANCE, new Date().toISOString())

    const res = await push(fullVersion())
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_revoked')
    expect(lockRow(d1)).toBeUndefined()
    expect(await bucket.head(syncHeadKey(BROWSER_ID))).toBeNull()
  })
})

describe('two-phase full upload', () => {
  it('full push promotes the staging bundle with syncVersion metadata and removes staging', async () => {
    const { bucket, push, putStaging, settle, d1 } = await setup()
    expect((await putStaging(VID, 'tar-v1')).status).toBe(200)
    expect((await push(fullVersion())).status).toBe(200)
    const bundle = await bucket.get(bundleKey(BROWSER_ID))
    expect(await bundle!.text()).toBe('tar-v1')
    expect(bundle!.customMetadata?.syncVersion).toBe(VID)
    expect(await bucket.head(bundleStagingKey(BROWSER_ID, VID))).toBeNull()
    await settle()
    expect((d1.raw.prepare('SELECT COUNT(*) AS n FROM browser_snapshots').get() as { n: number }).n).toBe(1)
  })

  it('rejected push leaves the official bundle unchanged and deletes its staging', async () => {
    const { bucket, push, putStaging } = await setup()
    expect((await putStaging(VID, 'tar-v1')).status).toBe(200)
    expect((await push(fullVersion())).status).toBe(200)

    // 落后的客户端：parent 不是 head
    expect((await putStaging(V3, 'tar-stale')).status).toBe(200)
    const res = await push(fullVersion({ version: V3, parentVersion: V2, lastFullVersion: V3 }))
    expect(res.status).toBe(409)
    expect(await (await bucket.get(bundleKey(BROWSER_ID)))!.text()).toBe('tar-v1')
    expect(await bucket.head(bundleStagingKey(BROWSER_ID, V3))).toBeNull()
  })

  it('CAS loser does not promote its staging bundle', async () => {
    const { bucket, push, putStaging } = await setup()
    expect((await push(fullVersion())).status).toBe(200)
    await putStaging(V2, 'tar-A')
    await putStaging(V3, 'tar-B')
    const gate = bucket.gatePut(key => key === syncHeadKey(BROWSER_ID))
    const a = push(fullVersion({ version: V2, parentVersion: VID, lastFullVersion: V2 }))
    const b = push(fullVersion({ version: V3, parentVersion: VID, lastFullVersion: V3 }))
    await vi.waitFor(() => expect(gate.waiting()).toBe(2))
    gate.release()
    const [ra] = await Promise.all([a, b])
    const winnerBody = ra.status === 200 ? 'tar-A' : 'tar-B'
    expect(await (await bucket.get(bundleKey(BROWSER_ID)))!.text()).toBe(winnerBody)
    expect(bucket.allKeys(`browsers/${BROWSER_ID}/bundle-staging/`)).toEqual([])
  })

  it('the official bundle can no longer be written by clients (PUT / POST /bundle are gone)', async () => {
    const { bucket, request } = await setup()
    await bucket.put(bundleKey(BROWSER_ID), 'server-written', { customMetadata: { syncVersion: VID } })
    for (const method of ['PUT', 'POST']) {
      const res = await request(`/api/browsers/${BROWSER_ID}/bundle`, { method, body: method === 'PUT' ? 'legacy' : '{}', instanceId: INSTANCE })
      expect(res.status).toBe(404)
    }
    expect(await (await bucket.get(bundleKey(BROWSER_ID)))!.text()).toBe('server-written')
  })

  it('GET /bundle carries the bundle sync version next to the bytes', async () => {
    const { bucket, request } = await setup()
    await bucket.put(bundleKey(BROWSER_ID), 'tar', { customMetadata: { syncVersion: VID } })
    const res = await request(`/api/browsers/${BROWSER_ID}/bundle`, { instanceId: INSTANCE })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-amz-meta-syncversion')).toBe(VID)
    expect(await res.text()).toBe('tar')
  })

  it('staging PUT rejects a non-UUID version id', async () => {
    const { putStaging } = await setup()
    expect((await putStaging('../evil', 'x')).status).toBe(404)
    expect((await putStaging('not-a-uuid', 'x')).status).toBe(400)
  })
})

describe('failed pushes only clean up what they wrote', () => {
  it('a push refused for not holding the lock leaves the holder\'s staging bundle alone', async () => {
    const { bucket, push, holdLock } = await setup({ lock: false })
    holdLock('holder')
    await bucket.put(bundleStagingKey(BROWSER_ID, VID), 'holder-tar')
    const res = await push(fullVersion())
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_not_held')
    expect(await (await bucket.get(bundleStagingKey(BROWSER_ID, VID)))!.text()).toBe('holder-tar')
  })

  it('two concurrent pushes of the same version id: the loser does not delete the winner\'s version JSON', async () => {
    const { bucket, push } = await setup()
    // 两个请求都通过「版本不存在」的预检后才开始写版本 JSON
    const gate = bucket.gatePut(key => key === syncVersionKey(BROWSER_ID, VID))
    const a = push(fullVersion())
    const b = push(fullVersion())
    await vi.waitFor(() => expect(gate.waiting()).toBe(2))
    gate.release()
    const statuses = (await Promise.all([a, b])).map(r => r.status).sort()
    expect(statuses).toEqual([200, 400])
    const head = await (await bucket.get(syncHeadKey(BROWSER_ID)))!.json<BrowserSyncHead>()
    expect(head.version).toBe(VID)
    expect(await bucket.head(syncVersionKey(BROWSER_ID, VID))).not.toBeNull()
  })
})

describe('version JSON carries a server-side createdAt', () => {
  it('push stores customMetadata.createdAt equal to the server-assigned version time', async () => {
    const { bucket, push } = await setup()
    expect((await push(fullVersion())).status).toBe(200)
    const obj = (await bucket.get(syncVersionKey(BROWSER_ID, VID)))!
    const stored = await obj.json<BrowserSyncVersion>()
    expect(obj.customMetadata?.createdAt).toBe(stored.createdAt)
    expect(stored.createdAt).not.toBe('2000-01-01T00:00:00.000Z')
  })
})
