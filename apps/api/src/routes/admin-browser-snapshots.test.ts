import { describe, expect, it, vi } from 'vitest'
import type { BrowserSyncHead } from '@mb-browser/shared'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { bundleKey, readSyncHead, syncHeadKey, syncVersionsPrefix } from '../lib/sync-keys.js'

const { adminBrowserSnapshotsRouter } = await import('./admin-browser-snapshots.js')
const { adminBrowserCloneRouter } = await import('./admin-browser-clone.js')

const B = 'b1'
const SNAPSHOT_KEY = `browsers/${B}/snapshots/s1.tar.gz`
const OLD_HEAD: BrowserSyncHead = {
  browserId: B,
  version: '11111111-1111-4111-8111-111111111111',
  type: 'full',
  lastFullVersion: '11111111-1111-4111-8111-111111111111',
  lastFullAt: null,
  deltaBytesSinceLastFull: 0,
  deltaCountSinceLastFull: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
}

async function setup() {
  const h = createSyncRouteHarness((app) => {
    app.route('/api/admin/browsers', adminBrowserSnapshotsRouter)
    app.route('/api/admin/browsers', adminBrowserCloneRouter)
  }, { browserId: B, users: [{ id: 'admin1', role: 'admin' }] })
  await h.bucket.put(SNAPSHOT_KEY, 'snapshot-tar')
  await h.bucket.put(bundleKey(B), 'client-tar', { customMetadata: { syncVersion: OLD_HEAD.version } })
  await h.bucket.put(syncHeadKey(B), JSON.stringify(OLD_HEAD))
  h.d1.raw.prepare(
    `INSERT INTO browser_snapshots (id, browser_id, r2_key, size_bytes, source_instance_id, created_at) VALUES ('s1', ?, ?, 12, 'x', '2026-01-01 00:00:00')`,
  ).run(B, SNAPSHOT_KEY)
  const admin = (path: string, method = 'POST', body?: unknown) =>
    h.request(`/api/admin/browsers/${B}${path}`, { method, user: 'admin1', body: body === undefined ? undefined : JSON.stringify(body) })
  const staleRunningInstance = () => {
    const old = new Date(Date.now() - 10 * 60_000).toISOString()
    h.d1.raw.prepare(
      `INSERT INTO instances (id, browser_id, machine_id, platform, status, last_heartbeat_at, created_at, updated_at) VALUES ('inst-a', ?, 'm', 'linux', 'running', ?, ?, ?)`,
    ).run(B, old, old, old)
  }
  return { ...h, admin, staleRunningInstance }
}

describe('admin guard also checks the sync lock', () => {
  it('unexpired lock + stale instance heartbeat: restore / snapshot / delete / clone are refused with 409 sync_in_progress', async () => {
    const h = await setup()
    h.staleRunningInstance()
    h.holdLock('inst-a')
    for (const res of [
      await h.admin('/snapshots/s1/restore'),
      await h.admin('/snapshots'),
      await h.admin('/snapshots/s1', 'DELETE'),
      await h.admin('/clone', 'POST', {}),
    ]) {
      expect(res.status).toBe(409)
      expect((await res.json() as { code: string }).code).toBe('sync_in_progress')
    }
    expect(await (await h.bucket.get(bundleKey(B)))!.text()).toBe('client-tar')
    expect((await readSyncHead(h.bucket, B))!.version).toBe(OLD_HEAD.version)
  })

  it('a fresh running instance is still reported as browser_running, distinct from a sync in progress', async () => {
    const h = await setup()
    const now = new Date().toISOString()
    h.d1.raw.prepare(
      `INSERT INTO instances (id, browser_id, machine_id, platform, status, last_heartbeat_at, created_at, updated_at) VALUES ('inst-a', ?, 'm', 'linux', 'running', ?, ?, ?)`,
    ).run(B, now, now, now)
    const res = await h.admin('/snapshots/s1/restore')
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('browser_running')
  })

  it('an expired lock does not block the restore', async () => {
    const h = await setup()
    h.staleRunningInstance()
    h.holdLock('inst-a', { ttlMs: -1000 })
    expect((await h.admin('/snapshots/s1/restore')).status).toBe(200)
    const head = (await readSyncHead(h.bucket, B))!
    expect(head.version).not.toBe(OLD_HEAD.version)
    const bundle = (await h.bucket.get(bundleKey(B)))!
    expect(await bundle.text()).toBe('snapshot-tar')
    expect(bundle.customMetadata?.syncVersion).toBe(head.version)
    expect(h.bucket.allKeys(`browsers/${B}/bundle-staging/`)).toEqual([])
  })
})

describe('restore advances head with CAS', () => {
  it('head moved during the restore → 409 sync_conflict, bundle untouched, nothing left behind', async () => {
    const h = await setup()
    // 让恢复停在「已读 head、尚未写 head」之间，期间模拟一次客户端 push 推进 head
    const gate = h.bucket.gatePut(key => key.startsWith(syncVersionsPrefix(B)))
    const pending = h.admin('/snapshots/s1/restore')
    await vi.waitFor(() => expect(gate.waiting()).toBe(1))
    const pushed: BrowserSyncHead = { ...OLD_HEAD, version: '22222222-2222-4222-8222-222222222222' }
    await h.bucket.put(syncHeadKey(B), JSON.stringify(pushed))
    await h.bucket.put(bundleKey(B), 'client-tar-v2', { customMetadata: { syncVersion: pushed.version } })
    gate.release()

    const res = await pending
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('sync_conflict')
    expect((await readSyncHead(h.bucket, B))!.version).toBe(pushed.version)
    const bundle = (await h.bucket.get(bundleKey(B)))!
    expect(await bundle.text()).toBe('client-tar-v2')
    expect(bundle.customMetadata?.syncVersion).toBe(pushed.version)
    expect(h.bucket.allKeys(syncVersionsPrefix(B))).toEqual([])
    expect(h.bucket.allKeys(`browsers/${B}/bundle-staging/`)).toEqual([])
  })

  it('first restore on a browser without a head creates it', async () => {
    const h = await setup()
    await h.bucket.delete(syncHeadKey(B))
    expect((await h.admin('/snapshots/s1/restore')).status).toBe(200)
    expect(await readSyncHead(h.bucket, B)).not.toBeNull()
  })
})
