import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAuthRouteHarness, type AuthRouteHarness } from '../test/auth-route-harness.js'
import { parseSqlDateTime, sqlDateTime } from '../lib/sql-time.js'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** 相对现在的 SQL 时间文本（与 sessions / refresh_tokens 列的格式一致）。 */
const at = (offsetMs: number) => sqlDateTime(Date.now() + offsetMs)
const setSessionTimes = (createdOffset: number, expiresOffset: number) =>
  h.d1.raw.prepare('UPDATE sessions SET created_at = ?, expires_at = ?').run(at(createdOffset), at(expiresOffset))
const sessionTimes = () => {
  const row = h.d1.raw.prepare('SELECT created_at AS createdAt, expires_at AS expiresAt FROM sessions').get() as { createdAt: string, expiresAt: string }
  return { created: parseSqlDateTime(row.createdAt), expires: parseSqlDateTime(row.expiresAt) }
}

// 失败延迟 400ms 会拖慢限流用例；验密函数包一层 spy 以断言「用户不存在也跑 PBKDF2」
vi.mock('../lib/rate-limit.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/rate-limit.js')>()
  return { ...mod, sleep: async () => {} }
})
vi.mock('../lib/password.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/password.js')>()
  return { ...mod, verifyPassword: vi.fn(mod.verifyPassword) }
})

vi.mock('../lib/alerts.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/alerts.js')>()
  return { ...mod, notifyAlert: vi.fn(async () => ({ sent: true, skipped: false })) }
})
vi.mock('../lib/jwt.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/jwt.js')>()
  return { ...mod, issueAccessToken: vi.fn(mod.issueAccessToken) }
})

type TokenData = { accessToken: string, refreshToken: string }

async function tokens(res: Response): Promise<TokenData> {
  expect(res.status).toBe(200)
  const body = await res.json() as { data: TokenData }
  return body.data
}

let h: AuthRouteHarness
beforeEach(async () => {
  h = createAuthRouteHarness()
  await h.addUser('alice', 'Correct-Horse-1')
  vi.clearAllMocks()
})

const me = (token: string) => h.request('/api/auth/me', { token })

describe('sliding session expiry', () => {
  it('refresh extends the session past its initial TTL', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    // 登录 3 小时前、会话 30 秒后到期（初始 TTL 7200s 即将用完）
    setSessionTimes(-3 * HOUR, 30_000)
    const next = await tokens(await h.refresh(t.refreshToken))
    expect(sessionTimes().expires).toBeGreaterThan(Date.now() + 7000_000)
    expect((await me(next.accessToken)).status).toBe(200)
  })

  it('never extends beyond created_at + the absolute cap; past it refresh is 401', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    // 绝对上限默认 30 天：创建于 30 天前 + 10 分钟 → 延长后的到期时间不超过 created_at + 30 天
    setSessionTimes(-30 * DAY + 10 * MIN, 30_000)
    const next = await tokens(await h.refresh(t.refreshToken))
    const capped = sessionTimes()
    expect(capped.expires).toBeLessThanOrEqual(capped.created + 30 * DAY)
    expect(capped.expires).toBeLessThan(Date.now() + 11 * MIN)

    setSessionTimes(-31 * DAY, 30_000)
    const res = await h.refresh(next.refreshToken)
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ code: 'session_expired' })
  })

  it('the absolute cap is an app setting', async () => {
    h.d1.raw.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('session_max_age_seconds', '86400', '')`).run()
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    setSessionTimes(-25 * HOUR, 30_000)
    expect((await h.refresh(t.refreshToken)).status).toBe(401)
  })
})

describe('atomic refresh rotation and replay detection', () => {
  it('two concurrent refreshes with the same token: the token is consumed once and both callers stay signed in', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    const results = await Promise.all([h.refresh(t.refreshToken), h.refresh(t.refreshToken)])
    // 输掉竞争的一方落在宽限期内，拿到同一会话的另一对 token，而不是 401
    const pairs = await Promise.all(results.map(tokens))
    const rows = h.d1.raw.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE rotated_at IS NOT NULL').get() as { n: number }
    expect(rows.n).toBe(1)
    for (const pair of pairs)
      expect((await me(pair.accessToken)).status).toBe(200)
    expect((h.d1.raw.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(1)
  })

  it('replaying a rotated refresh token revokes the session immediately', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    const next = await tokens(await h.refresh(t.refreshToken))
    expect((await me(next.accessToken)).status).toBe(200)

    // 宽限期外的重放（宽限期内的重复见下一组用例）
    h.d1.raw.prepare('UPDATE refresh_tokens SET rotated_at = ? WHERE rotated_at IS NOT NULL').run(at(-MIN))
    const replay = await h.refresh(t.refreshToken)
    expect(replay.status).toBe(401)
    expect((await me(next.accessToken)).status).toBe(401)
    expect((await h.refresh(next.refreshToken)).status).toBe(401)
    const row = h.d1.raw.prepare('SELECT revoked_at FROM sessions').get() as { revoked_at: string | null }
    expect(row.revoked_at).not.toBeNull()
  })
})

describe('malformed JWT', () => {
  it.each(['a.b.!!!', 'a.b', 'only-one', '!!!.@@@.###', 'a.b.c.d'])('Bearer %s → 401 (not 500)', async (bad) => {
    expect((await me(bad)).status).toBe(401)
    expect((await h.refresh(bad)).status).toBe(401)
  })
})

describe('login throttling and account lock', () => {
  it('failures from IP-A do not block the correct password from IP-B', async () => {
    for (let i = 0; i < 12; i++)
      await h.login('alice', 'wrong', { ip: '198.51.100.7' })
    // 攻击者自己被限
    expect((await h.login('alice', 'wrong', { ip: '198.51.100.7' })).status).toBe(429)
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '203.0.113.50' })).status).toBe(200)
  })

  it('lockout is keyed by (username, ip): 10 failures lock that pair only', async () => {
    // 分散在多个窗口里：直接写锁定行模拟同一 IP 的 10 次失败
    for (let i = 0; i < 10; i++)
      h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run(), await h.login('alice', 'wrong', { ip: '198.51.100.9' })
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.9' })).status).toBe(429)
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.10' })).status).toBe(200)
  })

  it('20 failures across IPs never reject the correct password; the account is flagged and alerts once', async () => {
    const { notifyAlert } = await import('../lib/alerts.js')
    for (let i = 0; i < 20; i++)
      expect((await h.login('alice', 'wrong', { ip: `198.51.100.${i + 1}` })).status).toBe(401)
    expect(vi.mocked(notifyAlert)).toHaveBeenCalledTimes(1)
    const payload = vi.mocked(notifyAlert).mock.calls[0]![1]
    expect(payload.kind).toBe('login_attack')
    expect(payload.ctx).toMatchObject({ sourceIpCount: 20, failCount: 20 })
    expect(payload.ctx.usernameHash).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(payload)).not.toContain('alice')

    const res = await h.login('alice', 'Correct-Horse-1', { ip: '203.0.113.99' })
    expect(res.status).toBe(200)

    // 攻击仍在继续：不重复告警
    for (let i = 0; i < 5; i++)
      await h.login('alice', 'wrong', { ip: `203.0.113.${i + 1}` })
    expect(vi.mocked(notifyAlert)).toHaveBeenCalledTimes(1)
  })

  it('while the account is under attack, an IP is locked after its 3rd failure instead of the 10th', async () => {
    for (let i = 0; i < 20; i++)
      await h.login('alice', 'wrong', { ip: `198.51.100.${i + 1}` })
    // 198.51.100.1 已失败 1 次；再失败 2 次即到 3
    expect((await h.login('alice', 'wrong', { ip: '198.51.100.1' })).status).toBe(401)
    expect((await h.login('alice', 'wrong', { ip: '198.51.100.1' })).status).toBe(401)
    const locked = await h.login('alice', 'wrong', { ip: '198.51.100.1' })
    expect(locked.status).toBe(429)
    expect((await locked.json() as { code: string }).code).toBe('rate_limited')
    expect(Number(locked.headers.get('Retry-After'))).toBeGreaterThan(0)
    // 被锁的只是这个 (用户名, IP)：同一 IP 输对密码也要等锁过期，别的 IP 不受影响
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.1' })).status).toBe(429)
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '203.0.113.50' })).status).toBe(200)
  })

  it('without the attack flag the per-IP threshold stays at 10', async () => {
    for (let i = 0; i < 9; i++)
      h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run(), await h.login('alice', 'wrong', { ip: '198.51.100.9' })
    h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.9' })).status).toBe(200)
  })

  it('the account counter has a 30 minute window; older failures neither flag nor alert', async () => {
    const { notifyAlert } = await import('../lib/alerts.js')
    for (let i = 0; i < 19; i++)
      await h.login('alice', 'wrong', { ip: `198.51.100.${i + 1}` })
    h.d1.raw.prepare(`UPDATE login_lockouts SET window_started_at = window_started_at - ? WHERE username = 'alice|*'`).run(30 * 60_000)
    await h.login('alice', 'wrong', { ip: '203.0.113.1' })
    expect(vi.mocked(notifyAlert)).not.toHaveBeenCalled()
    expect(h.d1.raw.prepare(`SELECT fail_count AS n, locked_until AS u FROM login_lockouts WHERE username = 'alice|*'`).get()).toEqual({ n: 1, u: null })
  })

  it('an unknown username is counted and alerted the same way (no enumeration)', async () => {
    const { notifyAlert } = await import('../lib/alerts.js')
    for (let i = 0; i < 20; i++)
      expect((await h.login('nobody', 'wrong', { ip: `198.51.100.${i + 1}` })).status).toBe(401)
    expect(vi.mocked(notifyAlert)).toHaveBeenCalledTimes(1)
    expect((await h.login('nobody', 'wrong', { ip: '203.0.113.5' })).status).toBe(401)
  })

  it('an admin password reset clears the attack flag and every per-IP lock', async () => {
    const { updateUser } = await import('../lib/users.js')
    const id = h.d1.raw.prepare('SELECT id FROM users WHERE username = ?').get('alice') as { id: string }
    for (let i = 0; i < 20; i++)
      await h.login('alice', 'wrong', { ip: `198.51.100.${i + 1}` })
    for (let i = 0; i < 3; i++)
      await h.login('alice', 'wrong', { ip: '198.51.100.1' })
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.1' })).status).toBe(429)
    await updateUser(h.d1, id.id, { password: 'New-Horse-Pw-2' })
    // 每 IP 每分钟 5 次的桶与锁定无关，不由重置密码清除
    h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
    expect((await h.login('alice', 'New-Horse-Pw-2', { ip: '198.51.100.1' })).status).toBe(200)
    expect((h.d1.raw.prepare(`SELECT COUNT(*) AS n FROM login_lockouts WHERE username LIKE 'alice|%'`).get() as { n: number }).n).toBe(0)
  })

  it('a correct password for a disabled account does not count toward the lock', async () => {
    h.d1.raw.prepare(`UPDATE users SET status = 'disabled' WHERE username = 'alice'`).run()
    for (let i = 0; i < 12; i++) {
      h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
      expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.9' })).status).toBe(403)
    }
  })

  it('a username longer than 128 characters is rejected without becoming a limiter key', async () => {
    const { verifyPassword } = await import('../lib/password.js')
    const res = await h.login('a'.repeat(129), 'whatever')
    expect(res.status).toBe(401)
    expect((await res.json() as { code: string }).code).toBe('invalid_credentials')
    expect(vi.mocked(verifyPassword)).not.toHaveBeenCalled()
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM login_lockouts').get()).toEqual({ n: 0 })
    // IP 桶在读请求体之前计数，键只含客户端地址
    expect(h.d1.raw.prepare('SELECT bucket_key AS k FROM rate_limit_buckets').all()).toEqual([{ k: 'login:ip:203.0.113.1' }])
  })

  it('an unknown username still runs one PBKDF2 verification (no timing oracle)', async () => {
    const { verifyPassword } = await import('../lib/password.js')
    const res = await h.login('nobody', 'whatever')
    expect(res.status).toBe(401)
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1)
  })

  it('refresh is throttled per session after verification, not per IP', async () => {
    let a = await tokens(await h.login('alice', 'Correct-Horse-1', { machineId: 'ma' }))
    let last: Response | undefined
    for (let i = 0; i < 31; i++) {
      last = await h.refresh(a.refreshToken)
      if (last.status !== 200)
        break
      a = await tokens(last)
    }
    expect(last!.status).toBe(429)
    // 同一 IP 的另一个会话不受影响
    const b = await tokens(await h.login('alice', 'Correct-Horse-1', { machineId: 'mb' }))
    expect((await h.refresh(b.refreshToken)).status).toBe(200)
    // 未通过验签的请求不消耗任何会话的额度
    for (let i = 0; i < 40; i++)
      expect((await h.refresh('a.b.c')).status).toBe(401)
  })
})

describe('logout revokes the server session with just the access token', () => {
  it('POST /logout with only Authorization revokes the session', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    const res = await h.request('/api/auth/logout', { method: 'POST', token: t.accessToken })
    expect(res.status).toBe(200)
    expect((await me(t.accessToken)).status).toBe(401)
    expect((await h.refresh(t.refreshToken)).status).toBe(401)
  })

  it('logout without a token is 401', async () => {
    expect((await h.request('/api/auth/logout', { method: 'POST' })).status).toBe(401)
  })
})

describe('a lost refresh response must not sign the client out', () => {
  const ageRotation = (seconds: number) =>
    h.d1.raw.prepare('UPDATE refresh_tokens SET rotated_at = ? WHERE rotated_at IS NOT NULL').run(at(-seconds * 1000))

  it('retrying the consumed token 5 seconds later returns a fresh pair for the same session', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    // 第一次 refresh 成功消费了 token，但响应在网络上丢了：客户端手里仍是旧 token
    expect((await h.refresh(t.refreshToken)).status).toBe(200)
    ageRotation(5)
    const retry = await tokens(await h.refresh(t.refreshToken))
    expect(retry.refreshToken).not.toBe(t.refreshToken)
    expect((await me(retry.accessToken)).status).toBe(200)
    expect((await h.refresh(retry.refreshToken)).status).toBe(200)
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n, MAX(revoked_at) AS revoked FROM sessions').get()).toEqual({ n: 1, revoked: null })
  })

  it('retrying 11 seconds later is a replay: the session is revoked', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    const next = await tokens(await h.refresh(t.refreshToken))
    ageRotation(11)
    const replay = await h.refresh(t.refreshToken)
    expect(replay.status).toBe(401)
    expect(await replay.json()).toMatchObject({ code: 'session_expired' })
    expect((await me(next.accessToken)).status).toBe(401)
    expect((await h.refresh(next.refreshToken)).status).toBe(401)
  })

  it('if issuing throws after the token was consumed, the old token is still usable', async () => {
    const { issueAccessToken } = await import('../lib/jwt.js')
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    vi.mocked(issueAccessToken).mockRejectedValueOnce(new Error('signing failed'))
    expect((await h.refresh(t.refreshToken)).status).toBe(500)
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE rotated_at IS NOT NULL').get()).toEqual({ n: 0 })
    // 即使过了宽限期再重试，也不是重放
    const next = await tokens(await h.refresh(t.refreshToken))
    expect((await me(next.accessToken)).status).toBe(200)
  })

  it.each([
    ['audience mismatch', 403, () => {}, { audience: 'admin' as const }],
    ['disabled user', 403, () => h.d1.raw.prepare(`UPDATE users SET status = 'disabled'`).run(), {}],
  ])('a refresh rejected for %s does not consume the token', async (_name, status, arrange, opts) => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    arrange()
    expect((await h.refresh(t.refreshToken, opts)).status).toBe(status)
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE rotated_at IS NOT NULL').get()).toEqual({ n: 0 })
  })

  it('a token whose row no longer exists is a replay even though the session is active', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    h.d1.raw.prepare('DELETE FROM refresh_tokens').run()
    expect((await h.refresh(t.refreshToken)).status).toBe(401)
    expect((await me(t.accessToken)).status).toBe(401)
  })
})

describe('malformed login bodies', () => {
  const post = (body: unknown, ip = '203.0.113.50') => h.request('/api/auth/login', { method: 'POST', ip, body: typeof body === 'string' ? body : JSON.stringify(body) })

  it('non-string fields are 400 invalid_body, not 500', async () => {
    const bodies = [
      { username: ['a'], password: 'x' },
      { username: 'alice', password: { a: 1 } },
      { username: 'alice', password: 'x', machineId: 5 },
      { username: 'alice', password: 'x', audience: 7 },
      { username: 'alice', password: 'x', audience: 'root' },
      { username: 7, password: 7 },
    ]
    for (const [i, body] of bodies.entries()) {
      const res = await post(body, `203.0.113.${60 + i}`)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json() as { code: string }).code).toBe('invalid_body')
    }
  })

  it('malformed bodies consume the per-IP bucket: the 6th within a minute is 429', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 8; i++)
      statuses.push((await post({ username: ['a'], password: 'x' })).status)
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429, 429, 429])
    // 坏 JSON 同样计数
    const bad: number[] = []
    for (let i = 0; i < 7; i++)
      bad.push((await post('{not json', '203.0.113.51')).status)
    expect(bad).toEqual([400, 400, 400, 400, 400, 429, 429])
  })
})

describe('IPv6 clients are throttled per /64', () => {
  it('rotating the low 64 bits does not get a fresh IP bucket', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 7; i++)
      statuses.push((await h.login('alice', 'wrong', { ip: `2001:db8:1:2:${i + 1}::${i + 9}` })).status)
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429])
    // 另一个 /64 不受影响
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '2001:db8:1:3::1' })).status).toBe(200)
  })

  it('the (username, ip) lock is keyed by the /64 as well', async () => {
    for (let i = 0; i < 10; i++) {
      h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
      await h.login('alice', 'wrong', { ip: `2001:db8:aa:bb::${i + 1}` })
    }
    h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '2001:db8:aa:bb:ffff::1' })).status).toBe(429)
    expect(h.d1.raw.prepare(`SELECT username FROM login_lockouts WHERE username LIKE 'alice|2%'`).all()).toEqual([{ username: 'alice|2001:db8:aa:bb::/64' }])
  })
})

describe('change-password', () => {
  const NEW = 'Brand-New-Horse-2'
  const change = (token: string, currentPassword: unknown, newPassword: unknown) => h.request('/api/auth/change-password', {
    method: 'POST',
    token,
    body: JSON.stringify({ currentPassword, newPassword }),
  })
  const code = async (res: Response) => (await res.json() as { code: string }).code

  it('wrong current passwords are counted per user: the 11th attempt is 429 even with the right one', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    for (let i = 0; i < 10; i++)
      expect((await change(t.accessToken, `wrong-${i}`, NEW)).status).toBe(401)
    const locked = await change(t.accessToken, 'Correct-Horse-1', NEW)
    expect(locked.status).toBe(429)
    expect(locked.headers.get('Retry-After')).toBeTruthy()
    expect(await code(locked)).toBe('rate_limited')
    // 口令没有被改掉
    h.d1.raw.prepare('DELETE FROM rate_limit_buckets').run()
    expect((await h.login('alice', 'Correct-Horse-1', { ip: '198.51.100.77' })).status).toBe(200)
  })

  it('the lock is per user and expires with its window', async () => {
    await h.addUser('bob', 'Bobs-Password-1')
    const alice = await tokens(await h.login('alice', 'Correct-Horse-1'))
    const bob = await tokens(await h.login('bob', 'Bobs-Password-1', { machineId: 'm2' }))
    for (let i = 0; i < 10; i++)
      await change(alice.accessToken, 'wrong', NEW)
    expect((await change(alice.accessToken, 'Correct-Horse-1', NEW)).status).toBe(429)
    expect((await change(bob.accessToken, 'Bobs-Password-1', NEW)).status).toBe(200)

    h.d1.raw.prepare(`UPDATE login_lockouts SET locked_until = ?`).run(Date.now() - 1)
    expect((await change(alice.accessToken, 'Correct-Horse-1', NEW)).status).toBe(200)
  })

  it('a successful change clears the counter', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    for (let i = 0; i < 9; i++)
      await change(t.accessToken, 'wrong', NEW)
    expect((await change(t.accessToken, 'Correct-Horse-1', NEW)).status).toBe(200)
    expect(h.d1.raw.prepare('SELECT COUNT(*) AS n FROM login_lockouts').get()).toEqual({ n: 0 })
  })

  it('a rejected new password does not count as an attempt', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    for (let i = 0; i < 15; i++)
      expect((await change(t.accessToken, 'Correct-Horse-1', 'short')).status).toBe(400)
    expect((await change(t.accessToken, 'Correct-Horse-1', NEW)).status).toBe(200)
  })

  it('new password: 12 characters minimum, no surrounding whitespace, never trimmed', async () => {
    const t = await tokens(await h.login('alice', 'Correct-Horse-1'))
    expect(await code(await change(t.accessToken, 'Correct-Horse-1', 'a'.repeat(11)))).toBe('password_too_short')
    expect(await code(await change(t.accessToken, 'Correct-Horse-1', ` ${NEW}`))).toBe('password_whitespace')
    expect(await code(await change(t.accessToken, 'Correct-Horse-1', `${NEW}\n`))).toBe('password_whitespace')
    expect(await code(await change(t.accessToken, 'Correct-Horse-1', ''))).toBe('password_required')
    expect(await code(await change(t.accessToken, 'Correct-Horse-1', 123456789012))).toBe('password_required')
    expect(await code(await change(t.accessToken, { a: 1 }, NEW))).toBe('current_password_required')
    // 仍是旧口令
    expect((await change(t.accessToken, 'Correct-Horse-1', NEW)).status).toBe(200)
    expect((await h.login('alice', NEW, { ip: '198.51.100.78' })).status).toBe(200)
  })
})
