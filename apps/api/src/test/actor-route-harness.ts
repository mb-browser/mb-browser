import { Hono } from 'hono'
import { apiErrorHandler } from '../middleware/error-handler.js'
import { createSqliteD1, type SqliteD1 } from './sqlite-d1.js'

/**
 * 路由级测试夹具：内存 SQLite（全部迁移）+ 按请求指定的 actor，跳过 JWT。
 * 鉴权本身由 auth-route-harness 覆盖；这里测的是「已登录的某个人能做什么」。
 */
export interface TestActor {
  sub: string
  username: string
  role: 'admin' | 'user'
}

type AppEnv = { Bindings: Env, Variables: { authUser?: TestActor } }

/** 供测试在自己的 mount 回调里标注参数类型。 */
export type ActorRouteAppEnv = AppEnv

export interface ActorRouteHarness {
  d1: SqliteD1
  env: Env
  /** 挂载后的 app，用于断言「这条路由真的注册过」（避免测试抄错路径而假绿）。 */
  app: Hono<AppEnv>
  addUser: (username: string, role?: 'admin' | 'user', status?: string) => TestActor
  addBrowser: (name: string, ownerUserId: string | null) => string
  request: (actor: TestActor | null, method: string, path: string, body?: unknown) => Promise<Response>
}

export function createActorRouteHarness(
  mount: (app: Hono<AppEnv>) => void,
): ActorRouteHarness {
  const d1 = createSqliteD1()
  const env = { DB: d1, ENVIRONMENT: 'local' } as unknown as Env
  const actors = new Map<string, TestActor>()
  const app = new Hono<AppEnv>()
  app.onError(apiErrorHandler as never)
  app.use('*', async (c, next) => {
    const actor = actors.get(c.req.header('X-Test-Actor') ?? '')
    if (actor)
      c.set('authUser', actor)
    await next()
  })
  mount(app)

  return {
    d1,
    env,
    app,
    addUser(username, role = 'user', status = 'active') {
      const actor: TestActor = { sub: crypto.randomUUID(), username, role }
      const now = new Date().toISOString()
      d1.raw.prepare(
        `INSERT INTO users (id, username, password_hash, role, permissions, status, created_at, updated_at)
         VALUES (?, ?, 'x', ?, '[]', ?, ?, ?)`,
      ).run(actor.sub, username, role, status, now, now)
      actors.set(actor.sub, actor)
      return actor
    },
    addBrowser(name, ownerUserId) {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      d1.raw.prepare(
        `INSERT INTO browsers (id, name, r2_prefix, owner_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, name, `browsers/${id}`, ownerUserId, now, now)
      return id
    },
    request(actor, method, path, body) {
      const headers = new Headers()
      if (actor)
        headers.set('X-Test-Actor', actor.sub)
      if (body !== undefined)
        headers.set('Content-Type', 'application/json')
      return Promise.resolve(app.request(`http://test${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }, env))
    },
  }
}
