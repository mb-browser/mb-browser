import { describe, expect, it } from 'vitest'
import { createSyncRouteHarness } from '../test/sync-route-harness.js'
import { seedUserAndBrowser } from '../test/sqlite-d1.js'
import { browsersRouter } from './browsers.js'
import { instancesRouter } from './instances.js'
import { adminAuditRouter } from './admin-audit.js'

const B = 'b1'

/** 真实访问控制：b1 在共享池里，u1 / u2 都有 use 权限；admin1 是管理员。 */
function setup() {
  const h = createSyncRouteHarness((app) => {
    app.route('/api/instances', instancesRouter)
    app.route('/api/browsers', browsersRouter)
    app.route('/api/admin/audit', adminAuditRouter)
  }, { browserId: B, users: [{ id: 'u2' }, { id: 'admin1', role: 'admin' }] })
  const heartbeat = (user: string, body: Record<string, unknown>) =>
    h.request('/api/instances/heartbeat', { method: 'POST', user, body: JSON.stringify(body) })
  const beat = (user: string, instanceId: string, overrides: Record<string, unknown> = {}) =>
    heartbeat(user, { instanceId, browserId: B, machineId: 'm1', platform: 'linux', status: 'running', pid: 1, ...overrides })
  const instance = (id: string) =>
    h.d1.raw.prepare('SELECT user_id, status FROM instances WHERE id = ?').get(id) as { user_id: string | null, status: string } | undefined
  return { ...h, heartbeat, beat, instance }
}

describe('a sharer cannot squat the lock holder\'s instance id', () => {
  it('B heartbeats with the holder\'s instance id before A does → refused; A\'s heartbeats keep working', async () => {
    const h = setup()
    h.holdLock('inst-a', { userId: 'u1' })

    const squat = await h.beat('u2', 'inst-a')
    expect(squat.status).toBe(403)
    expect(h.instance('inst-a')).toBeUndefined()

    expect((await h.beat('u1', 'inst-a')).status).toBe(200)
    expect((await h.beat('u1', 'inst-a')).status).toBe(200)
    expect(h.instance('inst-a')!.user_id).toBe('u1')
  })

  it('a row squatted before the lock existed is taken back by the lock holder', async () => {
    const h = setup()
    // B 先用这个 id 发了心跳（此时还没有锁），随后 A 以同一 instanceId 抢到锁
    expect((await h.beat('u2', 'inst-a')).status).toBe(200)
    expect(h.instance('inst-a')!.user_id).toBe('u2')
    h.holdLock('inst-a', { userId: 'u1' })

    expect((await h.beat('u1', 'inst-a')).status).toBe(200)
    expect(h.instance('inst-a')!.user_id).toBe('u1')
    // 行已归还给持锁者，B 不能再改写
    expect((await h.beat('u2', 'inst-a', { status: 'stopped' })).status).toBe(403)
    expect(h.instance('inst-a')!.status).toBe('running')
  })

  it('a row squatted under a different Browser is taken back as well', async () => {
    const h = setup()
    seedUserAndBrowser(h.d1, { userId: 'u2', browserId: 'b2' })
    // B 读到 holderInstanceId 后，把同一个 id 建在自己能用的另一个 Browser 下
    expect((await h.beat('u2', 'inst-a', { browserId: 'b2' })).status).toBe(200)
    h.holdLock('inst-a', { userId: 'u1' })

    expect((await h.beat('u1', 'inst-a')).status).toBe(200)
    const row = h.d1.raw.prepare('SELECT user_id, browser_id FROM instances WHERE id = ?').get('inst-a') as { user_id: string, browser_id: string }
    expect(row).toEqual({ user_id: 'u1', browser_id: B })
  })

  it('without a lock the existing rule still holds: another user cannot update someone else\'s instance row', async () => {
    const h = setup()
    expect((await h.beat('u1', 'inst-a')).status).toBe(200)
    expect((await h.beat('u2', 'inst-a')).status).toBe(403)
  })

  it('an expired lock gives its former holder no claim on the row', async () => {
    const h = setup()
    expect((await h.beat('u2', 'inst-a')).status).toBe(200)
    h.holdLock('inst-a', { userId: 'u1', ttlMs: -1000 })
    expect((await h.beat('u1', 'inst-a')).status).toBe(403)
  })
})

describe('heartbeat input is validated', () => {
  it.each<[string, Record<string, unknown>]>([
    ['unknown status', { status: 'pwned' }],
    ['status of the wrong type', { status: { $ne: 1 } }],
    ['unknown platform', { platform: 'beos' }],
    ['non-string machineId', { machineId: 42 }],
    ['oversized machineId', { machineId: 'm'.repeat(500) }],
    ['non-integer pid', { pid: 'abc' }],
    ['empty instanceId', { instanceId: '' }],
    ['oversized instanceId', { instanceId: 'i'.repeat(500) }],
  ])('%s → 400 and nothing is written', async (_label, overrides) => {
    const h = setup()
    const res = await h.beat('u1', 'inst-x', overrides)
    expect(res.status).toBe(400)
    expect((h.d1.raw.prepare('SELECT COUNT(*) AS n FROM instances').get() as { n: number }).n).toBe(0)
  })

  it('an unknown status is reported with a stable code', async () => {
    const res = await setup().beat('u1', 'inst-x', { status: 'pwned' })
    expect((await res.json() as { code: string }).code).toBe('invalid_status')
  })

  it('malformed JSON → 400 invalid_body', async () => {
    const h = setup()
    const res = await h.request('/api/instances/heartbeat', { method: 'POST', body: '{nope', headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('invalid_body')
  })

  it('every documented status is accepted', async () => {
    const h = setup()
    for (const status of ['starting', 'running', 'stopping', 'syncing', 'stopped', 'error'])
      expect((await h.beat('u1', 'inst-ok', { status })).status).toBe(200)
  })
})

describe('browser create / update input is validated', () => {
  const create = (h: ReturnType<typeof setup>, body: string) =>
    h.request('/api/browsers', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })
  const update = (h: ReturnType<typeof setup>, body: string) =>
    h.request(`/api/browsers/${B}`, { method: 'PUT', user: 'admin1', body, headers: { 'Content-Type': 'application/json' } })
  const browserCount = (h: ReturnType<typeof setup>) =>
    (h.d1.raw.prepare('SELECT COUNT(*) AS n FROM browsers').get() as { n: number }).n

  it.each<[string, string]>([
    ['empty object', '{}'],
    ['malformed JSON', '{nope'],
    ['array body', '[]'],
    ['object name', '{"name":{}}'],
    ['numeric name', '{"name":12345}'],
    ['blank name', '{"name":"   "}'],
    ['200k character name', JSON.stringify({ name: 'x'.repeat(200_000) })],
    ['non-string userAgent', '{"name":"ok","userAgent":{}}'],
    ['oversized userAgent', JSON.stringify({ name: 'ok', userAgent: 'u'.repeat(5000) })],
    ['non-string fingerprintSeed', '{"name":"ok","fingerprintSeed":7}'],
  ])('POST %s → 400 invalid_body, no row', async (_label, body) => {
    const h = setup()
    const res = await create(h, body)
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('invalid_body')
    expect(browserCount(h)).toBe(1)
  })

  it('POST with a legal body still creates the browser, name trimmed', async () => {
    const h = setup()
    const res = await create(h, '{"name":"  Work profile  ","userAgent":"UA/1.0"}')
    expect(res.status).toBe(201)
    expect((await res.json() as { name: string }).name).toBe('Work profile')
  })

  it.each<[string, string]>([
    ['malformed JSON', '{nope'],
    ['null name', '{"name":null}'],
    ['object name', '{"name":{}}'],
    ['numeric name', '{"name":5}'],
    ['blank name', '{"name":""}'],
    ['oversized name', JSON.stringify({ name: 'x'.repeat(200_000) })],
    ['non-string userAgent', '{"userAgent":1}'],
  ])('PUT %s → 400 invalid_body, row untouched', async (_label, body) => {
    const h = setup()
    const res = await update(h, body)
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe('invalid_body')
    expect((h.d1.raw.prepare('SELECT name FROM browsers WHERE id = ?').get(B) as { name: string }).name).toBe(B)
  })

  it('PUT accepts null to clear userAgent / fingerprintSeed and renames', async () => {
    const h = setup()
    const res = await update(h, '{"name":"renamed","userAgent":null,"fingerprintSeed":null}')
    expect(res.status).toBe(200)
    expect((await res.json() as { name: string }).name).toBe('renamed')
  })
})

describe('GET /api/admin/audit cursor', () => {
  function seedSync(h: ReturnType<typeof setup>, n: number) {
    const insert = h.d1.raw.prepare(
      `INSERT INTO sync_log (id, browser_id, browser_name, instance_id, action, detail, created_at) VALUES (?, ?, 'b1', 'i', 'upload', NULL, ?)`,
    )
    for (let i = 0; i < n; i++)
      insert.run(`s-${String(i).padStart(3, '0')}`, B, new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString())
  }
  const list = (h: ReturnType<typeof setup>, query: string) => h.request(`/api/admin/audit${query}`, { user: 'admin1' })

  it('the body stays an array; X-Next-Cursor is the `before` value of the next page', async () => {
    const h = setup()
    seedSync(h, 5)
    const first = await list(h, '?source=sync&limit=2')
    expect(first.status).toBe(200)
    const page1 = await first.json() as Array<{ id: string, createdAt: string }>
    expect(page1.map(e => e.id)).toEqual(['s-004', 's-003'])
    const cursor = first.headers.get('X-Next-Cursor')!
    expect(cursor).toBe(`${page1[1]!.createdAt}|${page1[1]!.id}`)

    const second = await list(h, `?source=sync&limit=2&before=${encodeURIComponent(cursor)}`)
    expect((await second.json() as Array<{ id: string }>).map(e => e.id)).toEqual(['s-002', 's-001'])
    const third = await list(h, `?source=sync&limit=2&before=${encodeURIComponent(second.headers.get('X-Next-Cursor')!)}`)
    expect((await third.json() as Array<{ id: string }>).map(e => e.id)).toEqual(['s-000'])
    expect(third.headers.get('X-Next-Cursor')).toBeNull()
  })

  it('a malformed cursor → 400', async () => {
    const res = await list(setup(), '?before=garbage')
    expect(res.status).toBe(400)
  })
})
