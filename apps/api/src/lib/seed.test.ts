import { describe, expect, it } from 'vitest'
import { verifyPassword } from './password.js'
import { createSqliteD1 } from '../test/sqlite-d1.js'
import { checkPasswordPolicy, PASSWORD_MIN_LENGTH } from '@mb-browser/shared'
import { DEFAULT_DEV_ADMIN_PASSWORD, ensureDefaultAdmin, INITIAL_ADMIN_PASSWORD_MIN_LENGTH, initialAdminPasswordState } from './seed.js'

interface Inserted { username: string, passwordHash: string }

/** 只模拟 seed 用到的两类语句：存在性查询与 INSERT。 */
function fakeDb(existingUsers: string[]) {
  const inserted: Inserted[] = []
  const db = {
    prepare(sql: string) {
      const exec = (args: unknown[]) => ({
        first: async () => {
          if (/FROM users LIMIT 1/i.test(sql))
            return existingUsers.length > 0 ? { 1: 1 } : null
          if (/WHERE username = \?/i.test(sql))
            return existingUsers.includes(String(args[0])) ? { id: 'x' } : null
          return null
        },
        run: async () => {
          if (/INSERT INTO users/i.test(sql))
            inserted.push({ username: String(args[1]), passwordHash: String(args[2]) })
          return { meta: { changes: 1 } }
        },
      })
      return { ...exec([]), bind: (...args: unknown[]) => exec(args) }
    },
  } as unknown as D1Database
  return { db, inserted }
}

const asEnv = (vars: Record<string, string>) => vars as unknown as Env

describe('ensureDefaultAdmin', () => {
  it('creates admin with INITIAL_ADMIN_PASSWORD when the users table is empty', async () => {
    const { db, inserted } = fakeDb([])
    await ensureDefaultAdmin(db, asEnv({ INITIAL_ADMIN_PASSWORD: 'Init-Pass-123' }))
    expect(inserted).toHaveLength(1)
    expect(inserted[0]!.username).toBe('admin')
    expect(await verifyPassword('Init-Pass-123', inserted[0]!.passwordHash)).toBe(true)
    expect(await verifyPassword(DEFAULT_DEV_ADMIN_PASSWORD, inserted[0]!.passwordHash)).toBe(false)
  })

  it('does not resurrect admin when other users exist but admin was deleted/renamed', async () => {
    const { db, inserted } = fakeDb(['alice'])
    await ensureDefaultAdmin(db, asEnv({ ENVIRONMENT: 'local' }))
    await ensureDefaultAdmin(db, asEnv({ INITIAL_ADMIN_PASSWORD: 'Init-Pass-123' }))
    expect(inserted).toHaveLength(0)
  })

  it('does not create anything in production without INITIAL_ADMIN_PASSWORD', async () => {
    const { db, inserted } = fakeDb([])
    await ensureDefaultAdmin(db, asEnv({}))
    expect(inserted).toHaveLength(0)
  })

  it('falls back to the dev default password only in local dev', async () => {
    const { db, inserted } = fakeDb([])
    await ensureDefaultAdmin(db, asEnv({ ENVIRONMENT: 'local' }))
    expect(inserted).toHaveLength(1)
    expect(await verifyPassword(DEFAULT_DEV_ADMIN_PASSWORD, inserted[0]!.passwordHash)).toBe(true)
  })
})

describe('ensureDefaultAdmin password handling and races', () => {
  it('trims INITIAL_ADMIN_PASSWORD before hashing', async () => {
    const { db, inserted } = fakeDb([])
    await ensureDefaultAdmin(db, asEnv({ INITIAL_ADMIN_PASSWORD: '  Init-Pass-123\n' }))
    expect(await verifyPassword('Init-Pass-123', inserted[0]!.passwordHash)).toBe(true)
  })

  it.each([
    ['shorter than 12 characters', 'Short-Pw-11'],
    ['12 characters only with padding', ' Short-Pw-1 '],
  ])('does not create the admin when the password is %s, even in local dev', async (_name, password) => {
    const { db, inserted } = fakeDb([])
    await ensureDefaultAdmin(db, asEnv({ INITIAL_ADMIN_PASSWORD: password }))
    await ensureDefaultAdmin(db, asEnv({ INITIAL_ADMIN_PASSWORD: password, ENVIRONMENT: 'local' }))
    expect(inserted).toHaveLength(0)
  })

  it('the local dev fallback password satisfies the shared password rule', () => {
    expect(checkPasswordPolicy(DEFAULT_DEV_ADMIN_PASSWORD)).toBeNull()
    expect(INITIAL_ADMIN_PASSWORD_MIN_LENGTH).toBe(PASSWORD_MIN_LENGTH)
  })

  it('reports the state of the configured password', () => {
    expect(initialAdminPasswordState(asEnv({}))).toBe('missing')
    expect(initialAdminPasswordState(asEnv({ INITIAL_ADMIN_PASSWORD: '   ' }))).toBe('missing')
    expect(initialAdminPasswordState(asEnv({ INITIAL_ADMIN_PASSWORD: 'Short-Pw-11' }))).toBe('too_short')
    expect(initialAdminPasswordState(asEnv({ INITIAL_ADMIN_PASSWORD: 'Init-Pass-123' }))).toBe('ok')
  })

  it('two concurrent first sign-ins: the loser of the INSERT race does not throw', async () => {
    const d1 = createSqliteD1()
    const env = asEnv({ INITIAL_ADMIN_PASSWORD: 'Init-Pass-123' })
    await expect(Promise.all([ensureDefaultAdmin(d1, env), ensureDefaultAdmin(d1, env)])).resolves.toBeDefined()
    expect(d1.raw.prepare(`SELECT COUNT(*) AS n FROM users WHERE username = 'admin'`).get()).toEqual({ n: 1 })
  })

  it('an INSERT failure that is not the unique-username race still surfaces', async () => {
    const db = {
      prepare: (sql: string) => {
        const stmt = {
          bind: () => stmt,
          first: async () => null,
          run: async () => {
            if (/INSERT INTO users/i.test(sql))
              throw new Error('D1_ERROR: disk I/O error')
            return { meta: { changes: 0 } }
          },
        }
        return stmt
      },
    } as unknown as D1Database
    await expect(ensureDefaultAdmin(db, asEnv({ INITIAL_ADMIN_PASSWORD: 'Init-Pass-123' }))).rejects.toThrow(/disk I\/O/)
  })
})
