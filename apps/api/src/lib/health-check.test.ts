import { describe, expect, it } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'
import { buildPublicHealth, buildSetupStatus, checkAdminUser, checkJwtSecret, checkLicenseSecrets } from './health-check.js'

const asEnv = (vars: Record<string, unknown>) => vars as unknown as Env

function countDb(n: number): D1Database {
  return { prepare: () => ({ first: async () => ({ n }) }) } as unknown as D1Database
}

describe('checkJwtSecret', () => {
  it('fails in production when missing', () => {
    expect(checkJwtSecret(asEnv({}))).toMatchObject({ id: 'jwt_secret', ok: false, messageCode: 'jwt_secret_missing' })
  })
  it('passes in local dev when missing (dev default)', () => {
    expect(checkJwtSecret(asEnv({ ENVIRONMENT: 'local' }))).toMatchObject({ ok: true, messageCode: 'jwt_secret_dev_default' })
  })
  it('flags the placeholder outside local dev', () => {
    expect(checkJwtSecret(asEnv({ JWT_SECRET: 'dev-jwt-secret-change-me' }))).toMatchObject({ ok: false, messageCode: 'jwt_secret_placeholder' })
  })
  it('passes with a real secret', () => {
    expect(checkJwtSecret(asEnv({ JWT_SECRET: 'x'.repeat(40) }))).toMatchObject({ ok: true, messageCode: 'jwt_secret_ok' })
  })
})

describe('checkLicenseSecrets', () => {
  it('lists missing license secrets', () => {
    const item = checkLicenseSecrets(asEnv({ LICENSE_KEK: 'k' }))
    expect(item).toMatchObject({ id: 'license_secrets', ok: false, messageCode: 'license_secrets_missing' })
    expect(String(item.messageParams?.names)).toContain('LICENSE_SIGNING_PRIVATE_KEY')
    expect(String(item.messageParams?.names)).toContain('LICENSE_KEY_PEPPER')
  })
  it('passes when all are present', () => {
    expect(checkLicenseSecrets(asEnv({ LICENSE_KEK: 'a', LICENSE_SIGNING_PRIVATE_KEY: 'b', LICENSE_KEY_PEPPER: 'c' })))
      .toMatchObject({ ok: true })
  })
})

describe('checkAdminUser', () => {
  it('is not ready when no users and no INITIAL_ADMIN_PASSWORD in production', async () => {
    expect(await checkAdminUser(countDb(0), asEnv({}))).toMatchObject({ ok: false, messageCode: 'admin_user_no_initial_password' })
  })
  it('asks to sign in once when the seed can run', async () => {
    expect(await checkAdminUser(countDb(0), asEnv({ INITIAL_ADMIN_PASSWORD: 'Init-Pass-123' }))).toMatchObject({ ok: false, messageCode: 'admin_user_missing' })
    expect(await checkAdminUser(countDb(0), asEnv({ ENVIRONMENT: 'local' }))).toMatchObject({ ok: false, messageCode: 'admin_user_missing' })
  })
  it('is ok when users exist', async () => {
    expect(await checkAdminUser(countDb(2), asEnv({}))).toMatchObject({ ok: true })
    expect(await checkAdminUser(countDb(2), asEnv({ INITIAL_ADMIN_PASSWORD: 'short' }))).toMatchObject({ ok: true })
  })
  it('reports an INITIAL_ADMIN_PASSWORD shorter than 12 characters, also in local dev', async () => {
    const weak = { ok: false, messageCode: 'admin_user_initial_password_too_short', messageParams: { min: 12 } }
    expect(await checkAdminUser(countDb(0), asEnv({ INITIAL_ADMIN_PASSWORD: 'Short-Pw-11' }))).toMatchObject(weak)
    expect(await checkAdminUser(countDb(0), asEnv({ INITIAL_ADMIN_PASSWORD: 'Short-Pw-11', ENVIRONMENT: 'local' }))).toMatchObject(weak)
  })
})

/** 真实 SQLite（全部迁移）+ 可读写的假 R2；空库没有用户，种子的默认 Cloudflare 账号走 Worker proxy。 */
function healthEnv(vars: Record<string, unknown> = {}) {
  const d1 = createTestD1()
  const store = new Map<string, string>()
  const bucket = {
    put: async (key: string, value: string) => { store.set(key, value) },
    get: async (key: string) => {
      const value = store.get(key)
      return value === undefined ? null : { key, arrayBuffer: async () => new TextEncoder().encode(value).buffer }
    },
    delete: async (key: string) => { store.delete(key) },
  }
  const env = asEnv({ DB: d1, STORAGE: bucket, JWT_SECRET: 'x'.repeat(40), CONFIG_ENCRYPTION_KEY: 'y'.repeat(40), ...vars })
  return { d1, env, bucket, store }
}

function makeProductionReady(d1: ReturnType<typeof createTestD1>) {
  const now = new Date().toISOString()
  d1.raw.prepare(`INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES ('u1', 'admin', 'x', 'admin', ?, ?)`).run(now, now)
  d1.raw.prepare(`UPDATE storage_targets SET upload_mode = 'direct', endpoint = 'https://abc.r2.cloudflarestorage.com', access_key_id = 'ak', secret_access_key = 'sk', status = 'active' WHERE is_default = 1`).run()
}

describe('buildPublicHealth', () => {
  it('does not disclose which secrets are configured', async () => {
    const { env } = healthEnv({ JWT_SECRET: undefined, CONFIG_ENCRYPTION_KEY: undefined })
    const health = await buildPublicHealth(env)
    expect(health.status).toBe('degraded')
    expect(Object.keys(health.checks).sort()).toEqual(['database', 'migrations', 'storage'])
    const text = JSON.stringify(health)
    for (const id of ['jwt_secret', 'encryption_key', 'license_secrets', 'admin_user', 'storage_upload', 'storage_default'])
      expect(text).not.toContain(id)
  })

  it('a deployment that never used package export is healthy without license secrets', async () => {
    const { d1, env } = healthEnv()
    makeProductionReady(d1)
    expect((await buildPublicHealth(env)).status).toBe('healthy')
  })

  it('license secrets still degrade health once the feature is in use or half configured', async () => {
    const half = healthEnv({ LICENSE_KEK: 'k' })
    makeProductionReady(half.d1)
    expect((await buildPublicHealth(half.env)).status).toBe('degraded')

    const used = healthEnv()
    makeProductionReady(used.d1)
    // 只关心「表里有没有行」：关掉外键约束，按表结构填满必填列（新增必填列时不用改这里）
    const columns = (used.d1.dialect === 'pg'
      ? (used.d1.raw.exec('SET session_replication_role = replica'), used.d1.raw.prepare(
          `SELECT column_name AS name, data_type AS type, CASE WHEN is_nullable = 'NO' THEN 1 ELSE 0 END AS nn, column_default AS d
           FROM information_schema.columns WHERE table_name = 'package_licenses'`,
        ).all())
      : (used.d1.raw.exec('PRAGMA foreign_keys = OFF'), used.d1.raw.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info('package_licenses')`).all())
    ) as Array<{ name: string, type: string, nn: number, d: unknown }>
    const required = columns.filter(c => c.nn && c.d == null)
    used.d1.raw.prepare(
      `INSERT INTO package_licenses (${required.map(c => c.name).join(', ')}) VALUES (${required.map(() => '?').join(', ')})`,
    ).run(...required.map(c => (/INT|REAL|NUM|DOUBLE/i.test(c.type) ? 1 : 'x')))
    expect((await buildPublicHealth(used.env)).status).toBe('degraded')
  })

  it('concurrent health checks share one storage probe and leave nothing behind', async () => {
    const { env, bucket, store } = healthEnv()
    let puts = 0
    const put = bucket.put
    bucket.put = async (key: string, value: string) => {
      puts++
      // 让探测在 await 处停住，第二个请求必然与第一个重叠
      await new Promise(resolve => setTimeout(resolve, 5))
      await put(key, value)
    }
    const [a, b] = await Promise.all([buildPublicHealth(env), buildPublicHealth(env)])
    expect(a.checks.storage).toBe(true)
    expect(b.checks.storage).toBe(true)
    expect(puts).toBe(1)
    expect(store.size).toBe(0)
    // 探测结束后不缓存：下一次调用重新探测
    await buildPublicHealth(env)
    expect(puts).toBe(2)
  })

  it('a direct default target on local-directory storage is reported, not shown as healthy', async () => {
    const { d1, env } = healthEnv({ RUNTIME: 'node', STORAGE_LOCAL: true })
    makeProductionReady(d1)
    const setup = await buildSetupStatus(env)
    expect(setup.checks.find(c => c.id === 'storage_upload')).toMatchObject({ ok: false, messageCode: 'storage_upload_direct_unsupported' })
    expect((await buildPublicHealth(env)).status).toBe('degraded')
  })

  it('the setup status keeps the per-secret detail for administrators', async () => {
    const { env } = healthEnv()
    const setup = await buildSetupStatus(env)
    expect(setup.checks.map(c => c.id)).toEqual(expect.arrayContaining(['jwt_secret', 'encryption_key', 'license_secrets', 'admin_user']))
    expect(setup.checks.find(c => c.id === 'license_secrets')).toMatchObject({ ok: false, messageCode: 'license_secrets_missing' })
  })
})
