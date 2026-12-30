import { describe, expect, it } from 'vitest'
import { createSqliteD1, createTestD1, type SqliteD1, type TestD1 } from '../test/sqlite-d1.js'
import { verifyPassword } from './password.js'
import {
  findUserByUsernameSql,
  hashPassword,
  passwordResetStatements,
  PasswordResetError,
  renderSqlScript,
  resetUserPassword,
} from '../admin-kit.js'
import { accountLockoutKey, changePasswordLockoutKey } from './rate-limit.js'
import { createSession } from './session.js'

const NEW_PASSWORD = 'correct-horse-battery'

async function seed(d1: TestD1 | SqliteD1) {
  const now = new Date().toISOString()
  for (const [id, username] of [['u-admin', 'admin'], ['u-other', 'other']]) {
    d1.raw.prepare(`INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, 'old:hash', 'admin', ?, ?)`)
      .run(id, username, now, now)
  }
  for (const userId of ['u-admin', 'u-other']) {
    const session = await createSession(d1, { userId, clientType: 'admin', machineId: 'm1', audience: 'admin', ttlSeconds: 3600 })
    d1.raw.prepare(`INSERT INTO refresh_tokens (id, session_id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .run(`rt-${userId}`, session.id, userId, `h-${userId}`, '2099-01-01 00:00:00')
  }
  const lockouts = [
    accountLockoutKey('admin'),
    'admin|203.0.113.7',
    changePasswordLockoutKey('u-admin'),
    'other|203.0.113.7',
    // 用户名含 LIKE 通配符的其它账号不能被 admin 的清理误删
    'adminx|203.0.113.7',
  ]
  for (const key of lockouts)
    d1.raw.prepare('INSERT INTO login_lockouts (username, fail_count, locked_until, window_started_at) VALUES (?, 10, NULL, 0)').run(key)
}

function count(d1: TestD1 | SqliteD1, sql: string, ...params: string[]): number {
  return Number((d1.raw.prepare(sql).get(...params) as { n: number }).n)
}

async function expectResetApplied(d1: TestD1 | SqliteD1) {
  const row = d1.raw.prepare('SELECT password_hash FROM users WHERE id = ?').get('u-admin') as { password_hash: string }
  expect(await verifyPassword(NEW_PASSWORD, row.password_hash)).toBe(true)
  expect(count(d1, 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', 'u-admin')).toBe(0)
  expect(count(d1, 'SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?', 'u-admin')).toBe(0)
  const keys = (d1.raw.prepare('SELECT username FROM login_lockouts ORDER BY username').all() as { username: string }[]).map(r => r.username)
  expect(keys).toEqual(['adminx|203.0.113.7', 'other|203.0.113.7'])
  // 其他用户不受影响
  expect(count(d1, 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', 'u-other')).toBe(1)
  expect(count(d1, 'SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?', 'u-other')).toBe(1)
  const other = d1.raw.prepare('SELECT password_hash FROM users WHERE id = ?').get('u-other') as { password_hash: string }
  expect(other.password_hash).toBe('old:hash')
}

describe('resetUserPassword', () => {
  it('replaces the hash, revokes sessions and clears lockouts for that user only', async () => {
    const d1 = createTestD1()
    await seed(d1)
    const result = await resetUserPassword(d1, 'admin', NEW_PASSWORD)
    expect(result).toMatchObject({ id: 'u-admin', username: 'admin', status: 'active' })
    await expectResetApplied(d1)
  })

  it('rejects an unknown user', async () => {
    const d1 = createTestD1()
    await expect(resetUserPassword(d1, 'nobody', NEW_PASSWORD)).rejects.toMatchObject({ code: 'user_not_found' })
  })

  it('rejects a password that breaks the policy before touching the database', async () => {
    const d1 = createTestD1()
    await seed(d1)
    await expect(resetUserPassword(d1, 'admin', 'short')).rejects.toBeInstanceOf(PasswordResetError)
    await expect(resetUserPassword(d1, 'admin', ` ${NEW_PASSWORD}`)).rejects.toMatchObject({ code: 'password_policy' })
    expect(count(d1, 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', 'u-admin')).toBe(1)
  })
})

describe('renderSqlScript (wrangler d1 execute --file)', () => {
  it('applies the same effect as the D1 path when run as a script', async () => {
    const d1 = createSqliteD1()
    await seed(d1)
    const script = renderSqlScript(passwordResetStatements({ id: 'u-admin', username: 'admin' }, await hashPassword(NEW_PASSWORD), '2026-12-30T00:00:00.000Z'))
    d1.raw.exec(script)
    await expectResetApplied(d1)
  })

  it('quotes values so a username cannot break out of the literal', () => {
    expect(findUserByUsernameSql(`a'; DROP TABLE users; --`))
      .toBe(`SELECT id, username, status FROM users WHERE username = 'a''; DROP TABLE users; --'`)
    const d1 = createSqliteD1()
    expect(d1.raw.prepare(findUserByUsernameSql(`a'; DROP TABLE users; --`)).all()).toEqual([])
  })
})
