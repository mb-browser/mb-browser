import { beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeD1Bucket, LOGIN_MAX_ATTEMPTS } from '../lib/rate-limit.js'
import { createAuthRouteHarness, type AuthRouteHarness } from '../test/auth-route-harness.js'
import type { SqliteD1 } from '../test/sqlite-d1.js'

vi.mock('../lib/rate-limit.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/rate-limit.js')>()
  return { ...mod, sleep: async () => {} }
})
vi.mock('../lib/password.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/password.js')>()
  return { ...mod, verifyPassword: vi.fn(mod.verifyPassword) }
})

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * 给每次 D1 调用加几毫秒延迟：并发请求的「读」全部先于任何一次「写」完成，
 * 先读后写的计数因此互相覆盖；单条原子语句不受影响。
 */
function slowD1(d1: SqliteD1, ms = 3): D1Database {
  const wrap = (stmt: any): any => ({
    bind: (...values: unknown[]) => wrap(stmt.bind(...values)),
    first: async (column?: string) => { await delay(ms); return stmt.first(column) },
    all: async () => { await delay(ms); return stmt.all() },
    run: async () => { await delay(ms); return stmt.run() },
    raw: async () => { await delay(ms); return stmt.raw() },
    __exec: stmt.__exec,
  })
  return {
    prepare: (sql: string) => wrap(d1.prepare(sql)),
    batch: async (stmts: any[]) => { await delay(ms); return d1.batch(stmts) },
    exec: async (sql: string) => { await delay(ms); return d1.exec(sql) },
  } as unknown as D1Database
}

let h: AuthRouteHarness
beforeEach(async () => {
  h = createAuthRouteHarness()
  await h.addUser('alice', 'Correct-Horse-1')
  ;(h.env as unknown as { DB: D1Database }).DB = slowD1(h.d1)
  vi.clearAllMocks()
})

describe('atomic rate-limit bucket and failure counters', () => {
  it('consumeD1Bucket: 40 concurrent calls admit exactly the limit', async () => {
    const db = slowD1(h.d1)
    const now = Date.now()
    const decisions = await Promise.all(
      Array.from({ length: 40 }, () => consumeD1Bucket(db, 'k', now, 60_000, 5)),
    )
    expect(decisions.filter(d => d.allowed)).toHaveLength(5)
    const denied = decisions.find(d => !d.allowed)
    expect(denied).toMatchObject({ allowed: false, code: 'rate_limited' })
  })

  it('consumeD1Bucket: the window resets inside the same statement', async () => {
    const db = slowD1(h.d1)
    for (let i = 0; i < 6; i++)
      await consumeD1Bucket(db, 'k', 1_000_000, 60_000, 5)
    expect((await consumeD1Bucket(db, 'k', 1_000_000 + 59_999, 60_000, 5)).allowed).toBe(false)
    expect((await consumeD1Bucket(db, 'k', 1_000_000 + 60_000, 60_000, 5)).allowed).toBe(true)
    const row = h.d1.raw.prepare(`SELECT count, window_started_at AS w FROM rate_limit_buckets WHERE bucket_key = 'k'`).get()
    expect(row).toEqual({ count: 1, w: 1_060_000 })
  })

  it('40 concurrent wrong passwords from one IP: at most LOGIN_MAX_ATTEMPTS reach password verification', async () => {
    const { verifyPassword } = await import('../lib/password.js')
    const results = await Promise.all(
      Array.from({ length: 40 }, () => h.login('alice', 'wrong', { ip: '198.51.100.7' })),
    )
    const verified = vi.mocked(verifyPassword).mock.calls.length
    expect(verified).toBeLessThanOrEqual(LOGIN_MAX_ATTEMPTS)
    expect(results.filter(r => r.status === 401)).toHaveLength(verified)
    expect(results.filter(r => r.status === 429)).toHaveLength(40 - verified)
    // 计数没有被并发覆盖：(用户名, IP) 行记下了每一次放行的尝试
    const pair = h.d1.raw.prepare(`SELECT fail_count AS n FROM login_lockouts WHERE username = 'alice|198.51.100.7'`).get() as { n: number }
    expect(pair.n).toBe(verified)
    const account = h.d1.raw.prepare(`SELECT fail_count AS n FROM login_lockouts WHERE username = 'alice|*'`).get() as { n: number }
    expect(account.n).toBe(verified)
  })

  it('concurrent wrong passwords cannot exceed the (username, ip) lock threshold', async () => {
    const { verifyPassword } = await import('../lib/password.js')
    // 已有 8 次失败（阈值 10）；IP 桶清空后并发 5 次，只应再放行 2 次
    for (let i = 0; i < 8; i++) {
      h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
      await h.login('alice', 'wrong', { ip: '198.51.100.8' })
    }
    h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
    vi.mocked(verifyPassword).mockClear()
    const results = await Promise.all(
      Array.from({ length: 5 }, () => h.login('alice', 'wrong', { ip: '198.51.100.8' })),
    )
    expect(vi.mocked(verifyPassword).mock.calls.length).toBe(2)
    expect(results.filter(r => r.status === 429)).toHaveLength(3)
  })
})
