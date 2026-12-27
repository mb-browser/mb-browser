import { Hono } from 'hono'
import { API_ROUTES, INSTANCE_LIST_DEFAULT_LIMIT, INSTANCE_LIST_MAX_LIMIT } from '@mb-browser/shared'
import { describe, expect, it } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'
import { instancesRouter } from './instances.js'

/** GET /api/instances 分页上限。 */
function setup(count: number) {
  const d1 = createTestD1()
  d1.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES ('b1','b1','browsers/b1','','')`).run()
  const insert = d1.raw.prepare(
    `INSERT INTO instances (id, browser_id, machine_id, platform, status, last_heartbeat_at, created_at, updated_at)
     VALUES (?, 'b1', 'm', 'linux', 'stopped', ?, '', '')`,
  )
  for (let i = 0; i < count; i++)
    insert.run(`i-${String(i).padStart(4, '0')}`, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString())
  const app = new Hono<{ Bindings: Env, Variables: { authUser: { sub: string, username: string, role: string } } }>()
  app.use('*', async (c, next) => {
    c.set('authUser', { sub: 'admin', username: 'admin', role: 'admin' })
    await next()
  })
  app.route('/api/instances', instancesRouter)
  const env = { DB: d1 } as unknown as Env
  return (query = '') => app.request(`${API_ROUTES.instances.list}${query}`, {}, env)
}

describe('GET /api/instances pagination', () => {
  it('caps the default page size', async () => {
    const list = setup(INSTANCE_LIST_DEFAULT_LIMIT + 5)
    const res = await list()
    expect(res.status).toBe(200)
    expect(await res.json()).toHaveLength(INSTANCE_LIST_DEFAULT_LIMIT)
  })

  it('clamps limit to the max and supports offset', async () => {
    const list = setup(INSTANCE_LIST_MAX_LIMIT + 10)
    expect(await (await list('?limit=100000')).json()).toHaveLength(INSTANCE_LIST_MAX_LIMIT)
    const page = await (await list('?limit=3&offset=2')).json() as Array<{ id: string }>
    // 按心跳倒序：最新的是 i-0509
    expect(page.map(r => r.id)).toEqual(['i-0507', 'i-0506', 'i-0505'])
  })
})
