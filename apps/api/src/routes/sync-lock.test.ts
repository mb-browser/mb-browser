import { describe, expect, it, vi } from 'vitest'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'

// 访问控制本身另有单测；这里默认放行，个别用例改为拒绝
const access = vi.hoisted(() => ({ allow: true }))
vi.mock('../lib/browser-access.js', () => ({
  requireBrowserAccess: vi.fn(async () => (access.allow
    ? { ok: true }
    : { ok: false, status: 403, body: { error: 'Forbidden', code: 'forbidden' } })),
}))

const { syncRouter } = await import('./sync.js')
const { instancesRouter } = await import('./instances.js')
const { browserTakeoverRouter } = await import('./browser-takeover.js')
const { browserSyncRouter } = await import('./browser-sync.js')

const B = 'b1'

function setup() {
  access.allow = true
  const h = createSyncRouteHarness((app) => {
    app.route('/api/sync', syncRouter)
    app.route('/api/instances', instancesRouter)
    app.route('/api/browsers', browserTakeoverRouter)
    app.route('/api/browsers', browserSyncRouter)
  }, { browserId: B, users: [{ id: 'u2' }, { id: 'admin1', role: 'admin' }] })
  const json = (body: unknown) => JSON.stringify(body)
  const acquire = (instanceId: string, user = 'u1', extra: Record<string, unknown> = {}) =>
    h.request('/api/sync/lock/acquire', { method: 'POST', user, body: json({ browserId: B, instanceId, ttlSeconds: 600, ...extra }) })
  const renew = (instanceId: string, user = 'u1') =>
    h.request('/api/sync/lock/acquire', { method: 'POST', user, body: json({ browserId: B, instanceId, ttlSeconds: 600, renewOnly: true }) })
  const release = (instanceId: string, user = 'u1') =>
    h.request('/api/sync/lock/release', { method: 'POST', user, body: json({ browserId: B, instanceId }) })
  const heartbeat = (instanceId: string, user = 'u1', browserId = B) =>
    h.request('/api/instances/heartbeat', { method: 'POST', user, body: json({ instanceId, browserId, machineId: 'm', platform: 'darwin', status: 'running' }) })
  const lockRow = () => h.d1.raw.prepare('SELECT * FROM sync_locks WHERE browser_id = ?').get(B) as Record<string, string | null> | undefined
  return { ...h, acquire, renew, release, heartbeat, lockRow }
}

describe('atomic acquire', () => {
  it('concurrent acquires from different instances: exactly one succeeds', async () => {
    const { acquire, lockRow } = setup()
    const results = await Promise.all([acquire('inst-a', 'u1'), acquire('inst-b', 'u2'), acquire('inst-c', 'u1')])
    const ok = results.filter(r => r.status === 200)
    expect(ok).toHaveLength(1)
    expect(results.filter(r => r.status === 409)).toHaveLength(2)
    const winner = (await ok[0]!.json() as { lock: { holderInstanceId: string } }).lock.holderInstanceId
    expect(lockRow()!.holder_instance_id).toBe(winner)
  })

  it('binds the lock to the JWT user and records renewed_at', async () => {
    const { acquire, lockRow } = setup()
    expect((await acquire('inst-a', 'u2')).status).toBe(200)
    expect(lockRow()!.holder_user_id).toBe('u2')
    expect(lockRow()!.renewed_at).toBeTruthy()
  })

  it('re-acquire by the same instance is allowed for the same user, refused for another user', async () => {
    const { acquire } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    const res = await acquire('inst-a', 'u2')
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_held')
  })

  it('an expired lock is taken over by the next acquire', async () => {
    const { acquire, holdLock, lockRow } = setup()
    holdLock('old', { ttlMs: -1000 })
    expect((await acquire('inst-b', 'u2')).status).toBe(200)
    expect(lockRow()!.holder_instance_id).toBe('inst-b')
  })
})

describe('stale judgement prefers renewed_at', () => {
  it('fresh renewed_at keeps the lock even without an instance row', async () => {
    const { acquire } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200) // renewed_at = now，没有实例行
    expect((await acquire('inst-b', 'u2')).status).toBe(409)
  })

  it('renewed_at older than STALE_HEARTBEAT_MS lets another instance steal', async () => {
    const { acquire, d1, lockRow } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    d1.raw.prepare('UPDATE sync_locks SET renewed_at = ? WHERE browser_id = ?').run(new Date(Date.now() - 120_000).toISOString(), B)
    expect((await acquire('inst-b', 'u2')).status).toBe(200)
    expect(lockRow()!.holder_instance_id).toBe('inst-b')
  })

  it('legacy row (no renewed_at) still uses the instance heartbeat', async () => {
    const { acquire, holdLock, heartbeat } = setup()
    holdLock('legacy', { userId: null })
    // 无实例行 → stale，可抢
    expect((await acquire('inst-b', 'u2')).status).toBe(200)
    holdLock('legacy2', { userId: null })
    expect((await heartbeat('legacy2', 'u1')).status).toBe(200)
    expect((await acquire('inst-c', 'u2')).status).toBe(409)
  })
})

describe('renew', () => {
  it('only the holder instance + user can renew; others get lock_lost and the expiry is unchanged', async () => {
    const { acquire, renew, lockRow } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    const before = lockRow()!.expires_at
    for (const [inst, user] of [['inst-x', 'u1'], ['inst-a', 'u2']] as const) {
      const res = await renew(inst, user)
      expect(res.status).toBe(409)
      expect((await res.json() as { code: string }).code).toBe('lock_lost')
    }
    expect(lockRow()!.expires_at).toBe(before)
    expect((await renew('inst-a', 'u1')).status).toBe(200)
  })

  it('the holder may renew its own expired lock while nobody took it over', async () => {
    const { renew, holdLock, lockRow } = setup()
    holdLock('inst-a', { ttlMs: -1000 })
    expect((await renew('inst-a', 'u1')).status).toBe(200)
    expect(Date.parse(lockRow()!.expires_at!)).toBeGreaterThan(Date.now())
    expect(lockRow()!.holder_instance_id).toBe('inst-a')
  })

  it('renew never re-acquires — expired lock of another holder, or a removed row, is lock_lost', async () => {
    const { renew, holdLock, lockRow, d1 } = setup()
    holdLock('inst-b', { ttlMs: -1000 })
    for (const [inst, user] of [['inst-a', 'u1'], ['inst-b', 'u2']] as const) {
      const res = await renew(inst, user)
      expect(res.status).toBe(409)
      expect((await res.json() as { code: string }).code).toBe('lock_lost')
    }
    expect(lockRow()!.holder_instance_id).toBe('inst-b')
    expect(Date.parse(lockRow()!.expires_at!)).toBeLessThan(Date.now())
    d1.raw.prepare('DELETE FROM sync_locks').run()
    expect((await renew('inst-b', 'u1')).status).toBe(409)
    expect(lockRow()).toBeUndefined()
  })

  it('after another instance took over the expired lock, the old holder cannot renew', async () => {
    const { acquire, renew, holdLock } = setup()
    holdLock('inst-a', { ttlMs: -1000 })
    expect((await acquire('inst-b', 'u2')).status).toBe(200)
    expect((await renew('inst-a', 'u1')).status).toBe(409)
  })

  it('renew backfills holder_user_id on a legacy (unbound) row', async () => {
    const { renew, holdLock, lockRow } = setup()
    holdLock('inst-a', { userId: null })
    expect((await renew('inst-a', 'u2')).status).toBe(200)
    expect(lockRow()!.holder_user_id).toBe('u2')
  })

  it('031: 管理员强制释放后原持有者续期得到 lock_revoked，自然过期仍是 lock_lost', async () => {
    const { acquire, renew, request, d1 } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)

    const forced = await request('/api/sync/lock/force-release', {
      method: 'POST',
      user: 'admin1',
      body: JSON.stringify({ browserId: B, reason: 'e2e' }),
    })
    expect(forced.status).toBe(200)
    // 判定不依赖异步写入的审计日志——即使审计尚未落库（这里直接清空），续期也必须是终态
    d1.raw.prepare('DELETE FROM sync_log WHERE browser_id = ?').run(B)

    const revoked = await renew('inst-a', 'u1')
    expect(revoked.status).toBe(409)
    expect((await revoked.json() as { code: string }).code).toBe('lock_revoked')

    // 被吊销的实例也不能直接重新抢锁
    const reacquire = await acquire('inst-a', 'u1')
    expect(reacquire.status).toBe(409)
    expect((await reacquire.json() as { code: string }).code).toBe('lock_revoked')

    // 对照：没有强制释放时，锁行消失（自然过期被回收）仍是可恢复的 lock_lost
    const second = setup()
    expect((await second.acquire('inst-b', 'u1')).status).toBe(200)
    second.d1.raw.prepare('DELETE FROM sync_locks WHERE browser_id = ?').run(B)
    const lost = await second.renew('inst-b', 'u1')
    expect(lost.status).toBe(409)
    expect((await lost.json() as { code: string }).code).toBe('lock_lost')
  })

  it('032: 吊销只针对被删除那一行的持有者，新持有者的自然过期仍是 lock_lost', async () => {
    const { acquire, renew, request, d1 } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    expect((await request('/api/sync/lock/force-release', {
      method: 'POST',
      user: 'admin1',
      body: JSON.stringify({ browserId: B }),
    })).status).toBe(200)

    // 新实例接手后锁行被自然回收：它的续期不能被 inst-a 的吊销波及
    expect((await acquire('inst-c', 'u1')).status).toBe(200)
    d1.raw.prepare('DELETE FROM sync_locks WHERE browser_id = ?').run(B)
    const lost = await renew('inst-c', 'u1')
    expect(lost.status).toBe(409)
    expect((await lost.json() as { code: string }).code).toBe('lock_lost')
  })
})

describe('release', () => {
  it('another user cannot release with the holder instanceId', async () => {
    const { acquire, release, lockRow } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    expect((await release('inst-a', 'u2')).status).toBe(403)
    expect(lockRow()).toBeDefined()
    expect((await release('inst-a', 'u1')).status).toBe(200)
    expect(lockRow()).toBeUndefined()
  })

  it('release requires browser access', async () => {
    const { acquire, release } = setup()
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    access.allow = false
    expect((await release('inst-a', 'u1')).status).toBe(403)
  })

  it('releasing a non-existent lock is ok:false-released, other instance is 403', async () => {
    const { acquire, release } = setup()
    expect(await (await release('inst-a', 'u1')).json()).toEqual({ ok: true, released: false })
    expect((await acquire('inst-a', 'u1')).status).toBe(200)
    expect((await release('inst-b', 'u1')).status).toBe(403)
  })
})

describe('ttl clamp', () => {
  it.each([
    [1e12, 3600],
    [-5, 30],
    ['abc', 600],
    [undefined, 600],
  ])('ttlSeconds=%s → %ss', async (ttl, expected) => {
    const { acquire } = setup()
    const res = await acquire('inst-a', 'u1', { ttlSeconds: ttl })
    expect(res.status).toBe(200)
    const { lock } = await res.json() as { lock: { acquiredAt: string, expiresAt: string } }
    expect((Date.parse(lock.expiresAt) - Date.parse(lock.acquiredAt)) / 1000).toBe(expected)
  })
})

describe('heartbeat binding', () => {
  it('another user cannot overwrite an existing instance row', async () => {
    const { heartbeat, d1 } = setup()
    expect((await heartbeat('inst-a', 'u1')).status).toBe(200)
    expect((await heartbeat('inst-a', 'u2')).status).toBe(403)
    expect((d1.raw.prepare('SELECT user_id FROM instances WHERE id = ?').get('inst-a') as { user_id: string }).user_id).toBe('u1')
  })

  it('an instance cannot move to another browser', async () => {
    const { heartbeat, d1 } = setup()
    d1.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES ('b2', 'b2', 'browsers/b2', '', '')`).run()
    expect((await heartbeat('inst-a', 'u1')).status).toBe(200)
    expect((await heartbeat('inst-a', 'u1', 'b2')).status).toBe(403)
  })

  it('a legacy unbound row is claimed by the next heartbeat', async () => {
    const { heartbeat, d1 } = setup()
    d1.raw.prepare(`INSERT INTO instances (id, browser_id, machine_id, platform, status) VALUES ('inst-a', ?, 'm', 'darwin', 'running')`).run(B)
    expect((await heartbeat('inst-a', 'u2')).status).toBe(200)
    expect((d1.raw.prepare('SELECT user_id FROM instances WHERE id = ?').get('inst-a') as { user_id: string }).user_id).toBe('u2')
  })
})

describe('takeover decision', () => {
  async function pendingRequest(h: ReturnType<typeof setup>) {
    expect((await h.acquire('inst-a', 'u1')).status).toBe(200)
    const res = await h.request(`/api/browsers/${B}/takeover`, { method: 'POST', user: 'u2', body: JSON.stringify({ browserId: B, fromInstanceId: 'inst-b' }) })
    expect(res.status).toBe(200)
    return (await res.json() as { request: { id: string } }).request.id
  }
  const decide = (h: ReturnType<typeof setup>, id: string, user: string, body: unknown) =>
    h.request(`/api/browsers/${B}/takeover/${id}/decision`, { method: 'POST', user, body: JSON.stringify(body) })

  it('knowing the holder instanceId is not enough: another user is refused', async () => {
    const h = setup()
    const id = await pendingRequest(h)
    expect((await decide(h, id, 'u2', { decision: 'approved', byInstanceId: 'inst-a' })).status).toBe(403)
    expect((await decide(h, id, 'u1', { decision: 'approved', byInstanceId: 'inst-a' })).status).toBe(200)
  })

  it('admin may decide; decision must be an enum', async () => {
    const h = setup()
    const id = await pendingRequest(h)
    expect((await decide(h, id, 'u1', { decision: 'maybe', byInstanceId: 'inst-a' })).status).toBe(400)
    expect((await decide(h, id, 'admin1', { decision: 'declined', byInstanceId: 'inst-a' })).status).toBe(200)
  })
})

describe('force release when the lock changed hands', () => {
  it('reports holderChanged instead of "no lock", and leaves the new holder untouched', async () => {
    const h = setup()
    expect((await h.acquire('inst-a', 'u1')).status).toBe(200)
    const original = h.d1.batch.bind(h.d1)
    let swapped = false
    h.d1.batch = (async (stmts: Parameters<typeof original>[0]) => {
      if (!swapped) {
        swapped = true
        h.d1.raw.prepare('UPDATE sync_locks SET holder_instance_id = ? WHERE browser_id = ?').run('inst-c', B)
      }
      return original(stmts)
    }) as typeof h.d1.batch

    const res = await h.request('/api/sync/lock/force-release', { method: 'POST', user: 'admin1', body: JSON.stringify({ browserId: B }) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, released: false, holderChanged: true })
    expect(h.lockRow()!.holder_instance_id).toBe('inst-c')
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM sync_lock_revocations').get()).toEqual({ n: 0 })
  })

  it('no lock at all: plain released=false', async () => {
    const h = setup()
    const res = await h.request('/api/sync/lock/force-release', { method: 'POST', user: 'admin1', body: JSON.stringify({ browserId: B }) })
    expect(await res.json()).toEqual({ ok: true, released: false })
  })
})

describe('force takeover', () => {
  async function pendingRequest(h: ReturnType<typeof setup>) {
    expect((await h.acquire('inst-a', 'u1')).status).toBe(200)
    const res = await h.request(`/api/browsers/${B}/takeover`, { method: 'POST', user: 'u2', body: JSON.stringify({ browserId: B, fromInstanceId: 'inst-b' }) })
    return (await res.json() as { request: { id: string } }).request.id
  }
  const force = (h: ReturnType<typeof setup>, id: string) =>
    h.request(`/api/browsers/${B}/takeover/${id}/force`, { method: 'POST', user: 'admin1', body: JSON.stringify({ byInstanceId: 'admin-console' }) })
  const requestStatus = (h: ReturnType<typeof setup>, id: string) =>
    (h.d1.raw.prepare('SELECT status FROM takeover_requests WHERE id = ?').get(id) as { status: string }).status

  it('revokes the holder and approves the request', async () => {
    const h = setup()
    const id = await pendingRequest(h)
    expect((await force(h, id)).status).toBe(200)
    expect(h.lockRow()).toBeUndefined()
    expect(requestStatus(h, id)).toBe('approved')
    expect(h.d1.raw.prepare('SELECT instance_id FROM sync_lock_revocations WHERE browser_id = ?').all(B)).toEqual([{ instance_id: 'inst-a' }])
  })

  it('request decided by someone else right after the revoke: caller is told to start normally (no_lock)', async () => {
    const h = setup()
    const id = await pendingRequest(h)
    const original = h.d1.batch.bind(h.d1)
    h.d1.batch = (async (stmts: Parameters<typeof original>[0]) => {
      const out = await original(stmts)
      // 吊销完成后、批准之前，持有者拒绝了申请
      h.d1.raw.prepare(`UPDATE takeover_requests SET status = 'declined' WHERE id = ?`).run(id)
      return out
    }) as typeof h.d1.batch
    const res = await force(h, id)
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('no_lock')
    expect(h.lockRow()).toBeUndefined()
  })

  it('a new takeover request after the holder changed targets the new holder instead of reusing the old one', async () => {
    const h = setup()
    const oldId = await pendingRequest(h)
    // 锁换给 inst-c（u1 的另一个实例）
    h.d1.raw.prepare('UPDATE sync_locks SET holder_instance_id = ? WHERE browser_id = ?').run('inst-c', B)
    const res = await h.request(`/api/browsers/${B}/takeover`, { method: 'POST', user: 'u2', body: JSON.stringify({ browserId: B, fromInstanceId: 'inst-b' }) })
    const created = (await res.json() as { request: { id: string, toInstanceId: string } }).request
    expect(created.id).not.toBe(oldId)
    expect(created.toInstanceId).toBe('inst-c')
    expect(requestStatus(h, oldId)).toBe('expired')
  })

  it('lock changed hands after it was read: nothing is revoked, the request stays pending, caller gets lock_held', async () => {
    const h = setup()
    const id = await pendingRequest(h)
    // 在吊销那次 batch 之前把锁换给 inst-c（模拟读锁与吊销之间的竞态）
    const original = h.d1.batch.bind(h.d1)
    let swapped = false
    h.d1.batch = (async (stmts: Parameters<typeof original>[0]) => {
      if (!swapped) {
        swapped = true
        h.d1.raw.prepare('UPDATE sync_locks SET holder_instance_id = ? WHERE browser_id = ?').run('inst-c', B)
      }
      return original(stmts)
    }) as typeof h.d1.batch

    const res = await force(h, id)
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_held')
    expect(h.lockRow()!.holder_instance_id).toBe('inst-c')
    expect(requestStatus(h, id)).toBe('requested')
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM sync_lock_revocations').get()).toEqual({ n: 0 })
  })
})

describe('lock user is enforced on sync writes', () => {
  it('push with the holder instanceId but a different user → lock_not_held', async () => {
    const h = setup()
    expect((await h.acquire('inst-a', 'u1')).status).toBe(200)
    const res = await h.request(`/api/browsers/${B}/sync/push`, {
      method: 'POST',
      user: 'u2',
      instanceId: 'inst-a',
      body: JSON.stringify({ version: '11111111-1111-4111-8111-111111111111', parentVersion: null, type: 'full', browserId: B, lastFullVersion: null, lastFullAt: null, deltaBytesSinceLastFull: 0, deltaCountSinceLastFull: 0, uploadedBytes: 0, createdAt: '', files: {}, deleted: [] }),
    })
    expect(res.status).toBe(409)
    expect((await res.json() as { code: string }).code).toBe('lock_not_held')
  })
})
