import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'
import {
  activatePackageLicense,
  createPackageLicense,
  PackageLicenseError,
  resetPackageMachine,
} from './package-license.js'
import { toBase64, unwrapDekForMachine, verifyLaunchToken, type LicenseEnv } from './package-license-crypto.js'
import { adminPackageLicensesRouter } from '../routes/admin-package-licenses.js'
import { packageLicensesRouter } from '../routes/package-licenses.js'

async function createEnv(): Promise<LicenseEnv & { publicKey: string }> {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey) as ArrayBuffer
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey) as ArrayBuffer
  return {
    LICENSE_KEK: toBase64(crypto.getRandomValues(new Uint8Array(32))),
    LICENSE_SIGNING_PRIVATE_KEY: toBase64(new Uint8Array(pkcs8)),
    LICENSE_KEY_PEPPER: 'test-pepper',
    publicKey: toBase64(new Uint8Array(spki)),
  }
}

async function setup(create: { maxLaunches?: number, bindMode?: 'single' | 'none' } = {}) {
  const db = createTestD1()
  db.raw.prepare(`INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES ('u1', 'admin', 'x', 'admin', '', '')`).run()
  db.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES ('b1','b1','browsers/b1','','')`).run()
  const env = await createEnv()
  const created = await createPackageLicense({
    db,
    env,
    actorUserId: 'u1',
    create: { browserId: 'b1', packageId: 'pkg-1', maxLaunches: create.maxLaunches ?? 3, bindMode: create.bindMode },
  })
  const activate = (useEnv: LicenseEnv = env, machineHash = 'machine-a') => activatePackageLicense({
    db,
    env: useEnv,
    body: { licenseKey: created.licenseKey, packageId: 'pkg-1', nonce: crypto.randomUUID(), machineHash },
  })
  const license = () => db.raw.prepare(
    'SELECT launch_count AS launches, status, bound_machine_hash AS bound FROM package_licenses',
  ).get() as { launches: number, status: string, bound: string | null }
  const launches = () => db.raw.prepare(
    'SELECT launch_count_after AS after FROM package_license_launches ORDER BY launch_count_after',
  ).all() as Array<{ after: number }>
  const activations = () => db.raw.prepare(
    'SELECT id, machine_hash AS hash, status FROM package_license_activations ORDER BY machine_hash',
  ).all() as Array<{ id: string, hash: string, status: string }>
  return { db, env, created, activate, license, launches, activations }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('activation does not consume a launch when the server itself fails', () => {
  it('invalid signing key: repeated activations leave the count, status and binding untouched', async () => {
    const { env, activate, license, launches, activations } = await setup()
    const broken = { ...env, LICENSE_SIGNING_PRIVATE_KEY: toBase64(new Uint8Array(40)) }
    for (let i = 0; i < 3; i += 1)
      await expect(activate(broken)).rejects.toMatchObject({ code: 'server_misconfigured', status: 503 })
    expect(license()).toEqual({ launches: 0, status: 'active', bound: null })
    expect(launches()).toEqual([])
    expect(activations()).toEqual([])

    // 换回正确密钥后照常可用，三次额度一次没少
    for (let i = 1; i <= 3; i += 1)
      expect((await activate()).launch.claims.launchCountAfter).toBe(i)
    expect(license()).toMatchObject({ launches: 3, status: 'exhausted' })
  })

  it('invalid KEK / undecryptable DEK: nothing is consumed', async () => {
    const { env, activate, license } = await setup()
    const otherKek = { ...env, LICENSE_KEK: toBase64(crypto.getRandomValues(new Uint8Array(32))) }
    await expect(activate(otherKek)).rejects.toMatchObject({ code: 'server_misconfigured', status: 503 })
    const shortKek = { ...env, LICENSE_KEK: toBase64(new Uint8Array(8)) }
    await expect(activate(shortKek)).rejects.toMatchObject({ code: 'server_misconfigured', status: 503 })
    expect(license()).toEqual({ launches: 0, status: 'active', bound: null })
  })

  it('a step failing after the deduction rolls the count, status and launch row back', async () => {
    const { activate, license, launches } = await setup({ maxLaunches: 1 })
    const realSign = crypto.subtle.sign.bind(crypto.subtle)
    const sign = vi.spyOn(crypto.subtle, 'sign').mockImplementation((algorithm, key, data) => {
      // 只让令牌签名失败；license key 的 HMAC 不受影响
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'ECDSA')
        return Promise.reject(new Error('signing backend unavailable'))
      return realSign(algorithm, key, data)
    })
    await expect(activate()).rejects.toThrow('signing backend unavailable')
    // 唯一的一次额度被扣到 exhausted 后必须退回
    expect(license()).toMatchObject({ launches: 0, status: 'active' })
    expect(launches()).toEqual([])

    sign.mockRestore()
    expect((await activate()).launch.claims.launchCountAfter).toBe(1)
    expect(license()).toMatchObject({ launches: 1, status: 'exhausted' })
    expect(launches()).toEqual([{ after: 1 }])
  })

  it('rollback never reactivates a license revoked in the meantime', async () => {
    const { db, activate, license } = await setup({ maxLaunches: 1 })
    const realSign = crypto.subtle.sign.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'ECDSA') {
        db.raw.prepare(`UPDATE package_licenses SET status = 'revoked'`).run()
        throw new Error('signing backend unavailable')
      }
      return realSign(algorithm, key, data)
    })
    await expect(activate()).rejects.toThrow('signing backend unavailable')
    expect(license()).toMatchObject({ launches: 0, status: 'revoked' })
  })

  it('a successful activation still returns a verifiable token and an unwrappable DEK, with one launch row', async () => {
    const { env, created, activate, license, launches } = await setup()
    const res = await activate()
    expect(await verifyLaunchToken(env.publicKey, res.launch.claims, res.launch.signature)).toBe(true)
    expect(await unwrapDekForMachine({ wrapped: res.wrappedDek, licenseKey: created.licenseKey, machineHash: 'machine-a' }))
      .toBe(created.dek)
    expect(license()).toEqual({ launches: 1, status: 'active', bound: 'machine-a' })
    expect(launches()).toEqual([{ after: 1 }])
  })

  it('exhausted license is still refused without a launch row', async () => {
    const { activate, license, launches } = await setup({ maxLaunches: 1 })
    await activate()
    await expect(activate()).rejects.toMatchObject({ code: 'package_license_exhausted' })
    expect(license()).toMatchObject({ launches: 1, status: 'exhausted' })
    expect(launches()).toHaveLength(1)
  })
})

describe('license secrets not configured', () => {
  it.each(['LICENSE_KEY_PEPPER', 'LICENSE_KEK', 'LICENSE_SIGNING_PRIVATE_KEY'] as const)('missing %s → 503 server_misconfigured from the domain layer', async (name) => {
    const { env, activate } = await setup()
    const error = await activate({ ...env, [name]: '' }).catch(e => e)
    expect(error).toBeInstanceOf(PackageLicenseError)
    expect(error).toMatchObject({ code: 'server_misconfigured', status: 503 })
  })

  it('public activate route answers 503 with a stable code instead of 500', async () => {
    const db = createTestD1()
    const app = new Hono<{ Bindings: Env }>()
    app.route('/api/package-licenses', packageLicensesRouter)
    const res = await app.request('/api/package-licenses/activate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'mbl_x', packageId: 'pkg-1', nonce: 'n', machineHash: 'm' }),
    }, { DB: db } as unknown as Env)
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'server_misconfigured' })
  })
})

describe('reset-machine with a target that matches nothing', () => {
  it('unknown activationId → reports not found and keeps the binding', async () => {
    const { db, created, activate, license, activations } = await setup()
    await activate()
    expect(await resetPackageMachine({ db, id: created.license.id, activationId: 'no-such-activation' })).toBeNull()
    expect(license().bound).toBe('machine-a')
    expect(activations()).toMatchObject([{ hash: 'machine-a', status: 'active' }])
    // 别的机器仍然拿不走绑定
    await expect(activate(undefined, 'machine-b')).rejects.toMatchObject({ code: 'package_license_machine_mismatch' })
  })

  it('unknown machineHash → reports not found and keeps the binding', async () => {
    const { db, created, activate, license } = await setup()
    await activate()
    expect(await resetPackageMachine({ db, id: created.license.id, machineHash: 'machine-zzz' })).toBeNull()
    expect(license().bound).toBe('machine-a')
  })

  it('targeting the bound machine revokes it and clears the binding', async () => {
    const { db, created, activate, license, activations } = await setup()
    await activate()
    const [activation] = activations()
    expect(await resetPackageMachine({ db, id: created.license.id, activationId: activation!.id })).toBe(1)
    expect(license().bound).toBeNull()
    expect(activations()).toMatchObject([{ hash: 'machine-a', status: 'revoked' }])
    await activate(undefined, 'machine-b')
    expect(license().bound).toBe('machine-b')
  })

  it('targeting a machine other than the bound one leaves the binding alone', async () => {
    const { db, created, activate, license, activations } = await setup()
    await activate()
    // 历史上的另一条激活记录（例如指纹迁移前的那条）
    db.raw.prepare(
      `INSERT INTO package_license_activations (id, license_id, machine_hash, status, first_seen_at, last_seen_at)
       VALUES ('act-old', ?, 'machine-old', 'active', '', '')`,
    ).run(created.license.id)
    expect(await resetPackageMachine({ db, id: created.license.id, machineHash: 'machine-old' })).toBe(1)
    expect(license().bound).toBe('machine-a')
    expect(activations().find(a => a.hash === 'machine-old')!.status).toBe('revoked')
  })

  it('no target → resets the whole license as before', async () => {
    const { db, created, activate, license } = await setup()
    await activate()
    expect(await resetPackageMachine({ db, id: created.license.id })).toBe(1)
    expect(license().bound).toBeNull()
  })

  it('admin route: unmatched target → 404, binding kept; matched target → 200', async () => {
    const { db, created, activate, license, activations } = await setup()
    await activate()
    const app = new Hono<{ Bindings: Env, Variables: { authUser: { sub: string, username: string, role: string } } }>()
    app.use('*', async (c, next) => {
      c.set('authUser', { sub: 'u1', username: 'admin', role: 'admin' })
      await next()
    })
    app.route('/api/admin/package-licenses', adminPackageLicensesRouter)
    const reset = (body: unknown) => app.request(`/api/admin/package-licenses/${created.license.id}/reset-machine`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, { DB: db } as unknown as Env)

    const missing = await reset({ machineHash: 'machine-zzz' })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ code: 'package_license_not_found' })
    expect(license().bound).toBe('machine-a')

    const hit = await reset({ activationId: activations()[0]!.id })
    expect(hit.status).toBe(200)
    expect(await hit.json()).toEqual({ ok: true, revoked: 1 })
    expect(license().bound).toBeNull()
  })
})

describe('lease grants under concurrency', () => {
  it('another request consumed part of the remaining launches first: grant what is left instead of reporting exhausted', async () => {
    const db = createTestD1()
    db.raw.prepare(`INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES ('u1', 'admin', 'x', 'admin', '', '')`).run()
    db.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES ('b1','b1','browsers/b1','','')`).run()
    const env = await createEnv()
    const created = await createPackageLicense({
      db,
      env,
      actorUserId: 'u1',
      create: { browserId: 'b1', packageId: 'pkg-1', maxLaunches: 3, mode: 'lease', leaseLaunches: 3, bindMode: 'none' },
    })
    // 读到「剩 3 次」之后、扣次之前，另一个请求扣掉了 2 次
    const original = db.batch.bind(db)
    let raced = false
    db.batch = (async (stmts: Parameters<typeof original>[0]) => {
      if (!raced) {
        raced = true
        db.raw.prepare('UPDATE package_licenses SET launch_count = 2').run()
      }
      return original(stmts)
    }) as typeof db.batch

    const activated = await activatePackageLicense({
      db,
      env,
      body: { licenseKey: created.licenseKey, packageId: 'pkg-1', nonce: 'n', machineHash: 'machine-a' },
    })
    expect(activated.launch.claims).toMatchObject({ launchesGranted: 1, launchCountAfter: 3, maxLaunches: 3 })
    expect(db.raw.prepare('SELECT launch_count AS n, status FROM package_licenses').get()).toEqual({ n: 3, status: 'exhausted' })
    // 不超发：唯一一条启动记录只记了 1 次
    expect(db.raw.prepare('SELECT launches_granted AS g FROM package_license_launches').all()).toEqual([{ g: 1 }])
  })
})

describe('activate is idempotent per nonce', () => {
  async function fixture(maxLaunches = 3) {
    const s = await setup({ maxLaunches })
    const call = (nonce: string, opts: { machineHash?: string, now?: number } = {}) => activatePackageLicense({
      db: s.db,
      env: s.env,
      now: opts.now,
      body: { licenseKey: s.created.licenseKey, packageId: 'pkg-1', nonce, machineHash: opts.machineHash ?? 'machine-a' },
    })
    return { ...s, call }
  }

  it('a retry with the same nonce re-issues the same token and does not count again', async () => {
    const { env, call, license, launches } = await fixture()
    const first = await call('nonce-1')
    const retry = await call('nonce-1')
    expect(retry.launch.claims).toEqual(first.launch.claims)
    expect(await verifyLaunchToken(env.publicKey, retry.launch.claims, retry.launch.signature)).toBe(true)
    expect(license().launches).toBe(1)
    expect(launches()).toHaveLength(1)
    // 新 nonce 才是新的一次启动
    expect((await call('nonce-2')).launch.claims.launchCountAfter).toBe(2)
  })

  it('replays even when the first request used up the last launch', async () => {
    const { call, license } = await fixture(1)
    const first = await call('nonce-last')
    expect(license()).toMatchObject({ launches: 1, status: 'exhausted' })
    expect((await call('nonce-last')).launch.claims.jti).toBe(first.launch.claims.jti)
    await expect(call('nonce-other')).rejects.toMatchObject({ code: 'package_license_exhausted' })
  })

  it('concurrent requests with the same nonce count once and get the same token', async () => {
    const { call, license, launches } = await fixture()
    const [a, b] = await Promise.all([call('nonce-race'), call('nonce-race')])
    expect(a.launch.claims.jti).toBe(b.launch.claims.jti)
    expect(license().launches).toBe(1)
    expect(launches()).toHaveLength(1)
  })

  it('no replay after an admin reset the machine', async () => {
    const { db, call } = await fixture()
    const first = await call('nonce-reset')
    await resetPackageMachine({ db, id: first.launch.claims.licenseId })
    await expect(call('nonce-reset')).rejects.toMatchObject({ code: 'package_license_nonce_reused' })
  })

  it('replay rebuilds the original token even after an admin changed the limit or expiry', async () => {
    const { db, call } = await fixture(5)
    await call('nonce-a')
    const first = await call('nonce-snap')
    db.raw.prepare(`UPDATE package_licenses SET max_launches = 1, expires_at = '2000-01-01T00:00:00.000Z'`).run()
    const retry = await call('nonce-snap')
    expect(retry.launch.claims).toEqual(first.launch.claims)
    expect(retry.launch.claims.maxLaunches).toBe(5)
  })

  it('a retry whose replay lost the row to a refund is judged on the fresh license state', async () => {
    const { db, call, license, launches } = await fixture(1)
    const realSign = crypto.subtle.sign.bind(crypto.subtle)
    let ecdsa = 0
    let retried: Awaited<ReturnType<typeof call>> | undefined
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'ECDSA') {
        ecdsa += 1
        if (ecdsa === 1) {
          // 首个请求扣完唯一一次（exhausted）、签名前，同 nonce 的重试进来（读到的许可行是 exhausted）……
          retried = await call('nonce-stale')
          throw new Error('signing backend unavailable')
        }
        if (ecdsa === 2) {
          // ……重试重放签名时，首个请求恰好退次：记录删除、次数退回
          db.raw.prepare(`DELETE FROM package_license_launches`).run()
          db.raw.prepare(`UPDATE package_licenses SET launch_count = 0, status = 'active'`).run()
        }
      }
      return realSign(algorithm, key, data)
    })
    await expect(call('nonce-stale')).rejects.toThrow('signing backend unavailable')
    // 重试没有误报「次数已用完」，而是按最新状态重新扣次拿到令牌
    expect(retried?.launch.claims.launchCountAfter).toBe(1)
    expect(license().launches).toBe(1)
    expect(launches()).toHaveLength(1)
  })

  it('a replay that fails to sign does not block the first attempt from refunding', async () => {
    const { call, license, launches } = await fixture()
    const realSign = crypto.subtle.sign.bind(crypto.subtle)
    let ecdsa = 0
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'ECDSA') {
        ecdsa += 1
        if (ecdsa === 1) {
          // 首个请求签名前，同 nonce 的重试进来，重放时自己也签名失败（第 2 次 ECDSA）
          await expect(call('nonce-both')).rejects.toThrow('signing backend unavailable')
          throw new Error('signing backend unavailable')
        }
        throw new Error('signing backend unavailable')
      }
      return realSign(algorithm, key, data)
    })
    await expect(call('nonce-both')).rejects.toThrow('signing backend unavailable')
    // 谁都没交付令牌 → 首个请求的退次必须生效
    expect(license().launches).toBe(0)
    expect(launches()).toHaveLength(0)
  })

  it('a launch that was already replayed to a retry is not refunded when the first attempt fails afterwards', async () => {
    const { call, license, launches } = await fixture()
    const realSign = crypto.subtle.sign.bind(crypto.subtle)
    let ecdsa = 0
    let replayed: Awaited<ReturnType<typeof call>> | undefined
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'ECDSA') {
        ecdsa += 1
        if (ecdsa === 1) {
          // 首个请求已扣次、签名前，同 nonce 的重试拿到了重放的令牌……
          replayed = await call('nonce-refund')
          // ……然后首个请求签名失败，准备退次
          throw new Error('signing backend unavailable')
        }
      }
      return realSign(algorithm, key, data)
    })
    await expect(call('nonce-refund')).rejects.toThrow('signing backend unavailable')
    expect(replayed?.launch.claims.launchesGranted).toBe(1)
    // 令牌已经交付给重试 → 不退：计数与启动记录都保留
    expect(license().launches).toBe(1)
    expect(launches()).toHaveLength(1)
  })

  it('same-nonce request whose rival was refunded mid-flight still gets a launch instead of "exhausted"', async () => {
    const { db, call, license } = await fixture()
    const original = db.batch.bind(db)
    let step = 0
    db.batch = (async (stmts: Parameters<typeof original>[0]) => {
      step += 1
      if (step === 1) {
        // 对手请求先写入了同 nonce 的启动记录（本请求的插入被跳过）……
        const act = db.raw.prepare('SELECT id FROM package_license_activations LIMIT 1').get() as { id: string }
        db.raw.prepare(`INSERT INTO package_license_launches (id, license_id, activation_id, machine_hash, launches_granted, launch_count_after, issued_at, expires_at, request_nonce)
          SELECT 'rival', id, ?, 'machine-a', 1, 1, '', '2999-01-01T00:00:00.000Z', 'nonce-rival' FROM package_licenses`).run(act.id)
        const out = await original(stmts)
        // ……随后它签名失败退次，记录被删掉
        db.raw.prepare(`DELETE FROM package_license_launches WHERE id = 'rival'`).run()
        return out
      }
      return original(stmts)
    }) as typeof db.batch

    const res = await call('nonce-rival')
    expect(res.launch.claims.launchesGranted).toBe(1)
    expect(license().launches).toBe(1)
  })

  it('a nonce cannot be replayed from another machine, after the lease, or once the license is revoked', async () => {
    const { db, call } = await fixture()
    await call('nonce-x')
    await expect(call('nonce-x', { machineHash: 'machine-b' })).rejects.toMatchObject({ code: 'package_license_nonce_reused', status: 409 })
    await expect(call('nonce-x', { now: Date.now() + 400 * 86_400_000 })).rejects.toMatchObject({ code: 'package_license_nonce_reused' })
    db.raw.prepare(`UPDATE package_licenses SET status = 'revoked'`).run()
    await expect(call('nonce-x')).rejects.toMatchObject({ code: 'package_license_revoked' })
  })
})
