import { Hono } from 'hono'
import { createMockR2Bucket, type MockR2Bucket } from './mock-r2-bucket.js'
import { createSqliteD1, seedUserAndBrowser, type SqliteD1 } from './sqlite-d1.js'

type AuthUser = { sub: string, username: string, role: string }
type AppEnv = { Bindings: Env, Variables: { authUser?: AuthUser } }

/**
 * sync.ts / browser-sync.ts / browser-data.ts 的路由级测试夹具。
 * - D1：内存 SQLite + 全部迁移（锁的原子语句按真实 SQL 执行）
 * - R2：假桶，支持 onlyIf 条件写与 gatePut 交错
 * - 认证：请求头 `X-Test-User` 指定调用者（省略则为 u1），绕过 JWT
 * 调用方需在测试文件里 vi.mock('../lib/browser-access.js')，或依赖真实访问控制。
 */
export interface SyncRouteHarness {
  d1: SqliteD1
  bucket: MockR2Bucket
  env: Env
  browserId: string
  request: (path: string, init?: RequestInit & { instanceId?: string, user?: string }) => Promise<Response>
  /** 直接写入一把锁（绕过 acquire 路由）。 */
  holdLock: (instanceId: string, opts?: { userId?: string | null, ttlMs?: number }) => void
  /** 等待 waitUntil 提交的后台任务全部结束。 */
  settle: () => Promise<PromiseSettledResult<unknown>[]>
}

export function createSyncRouteHarness(
  mount: (app: Hono<AppEnv>) => void,
  opts: { browserId?: string, users?: Array<{ id: string, role?: string }> } = {},
): SyncRouteHarness {
  const browserId = opts.browserId ?? 'b1'
  const d1 = createSqliteD1()
  seedUserAndBrowser(d1, { userId: 'u1', browserId })
  for (const u of opts.users ?? [])
    seedUserAndBrowser(d1, { userId: u.id, browserId, role: u.role })
  const bucket = createMockR2Bucket()
  const env = { DB: d1, BROWSERS_BUCKET: bucket } as unknown as Env
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { pending.push(p) },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    const sub = c.req.header('X-Test-User') ?? 'u1'
    const row = d1.raw.prepare('SELECT role FROM users WHERE id = ?').get(sub) as { role?: string } | undefined
    c.set('authUser', { sub, username: sub, role: row?.role ?? 'user' })
    await next()
  })
  mount(app)

  return {
    d1,
    bucket,
    env,
    browserId,
    request: (path, init = {}) => {
      const { instanceId, user, ...rest } = init
      const headers = new Headers(rest.headers)
      if (instanceId)
        headers.set('X-Instance-Id', instanceId)
      if (user)
        headers.set('X-Test-User', user)
      if (typeof rest.body === 'string' && !headers.has('Content-Type'))
        headers.set('Content-Type', 'application/json')
      return app.request(path, { ...rest, headers }, env, ctx) as Promise<Response>
    },
    holdLock: (instanceId, lockOpts = {}) => {
      const now = Date.now()
      const cols = (d1.raw.prepare('PRAGMA table_info(sync_locks)').all() as Array<{ name: string }>).map(c => c.name)
      const hasUser = cols.includes('holder_user_id')
      const sql = hasUser
        ? 'INSERT OR REPLACE INTO sync_locks (browser_id, holder_instance_id, acquired_at, expires_at, holder_user_id) VALUES (?, ?, ?, ?, ?)'
        : 'INSERT OR REPLACE INTO sync_locks (browser_id, holder_instance_id, acquired_at, expires_at) VALUES (?, ?, ?, ?)'
      const args: Array<string | null> = [browserId, instanceId, new Date(now).toISOString(), new Date(now + (lockOpts.ttlMs ?? 600_000)).toISOString()]
      if (hasUser)
        args.push(lockOpts.userId === undefined ? 'u1' : lockOpts.userId)
      d1.raw.prepare(sql).run(...args)
    },
    settle: () => Promise.allSettled(pending.splice(0)),
  }
}
