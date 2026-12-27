import { describe, expect, it } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'
import {
  activatePackageLicense,
  createPackageLicense,
  resetPackageMachine,
  revokePackageLicense,
} from './package-license.js'
import {
  toBase64,
  unwrapDekForMachine,
  verifyLaunchToken,
  type LicenseEnv,
} from './package-license-crypto.js'

/**
 * 恢复专用授权。
 * 边界：只在「许可已耗尽或到期」且「曾经成功启动过至少一次」时发放；不计数、不产生启动记录；
 * 吊销、仍可用、从未启动过、换机器、绑定被管理员重置后的新机器——一律拒绝（恢复路径不做新绑定）。
 */

const T0 = Date.parse('2026-12-26T00:00:00.000Z')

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
    create: { browserId: 'b1', packageId: 'pkg-1', maxLaunches: create.maxLaunches ?? 1, bindMode: create.bindMode },
  })

  const activate = (opts: {
    now?: number
    purpose?: 'launch' | 'recover'
    machineHash?: string
    legacyMachineHashes?: string[]
    packageId?: string
    licenseKey?: string
    nonce?: string
  } = {}) => activatePackageLicense({
    db,
    env,
    now: opts.now ?? T0,
    body: {
      licenseKey: opts.licenseKey ?? created.licenseKey,
      packageId: opts.packageId ?? 'pkg-1',
      nonce: opts.nonce ?? crypto.randomUUID(),
      machineHash: opts.machineHash ?? 'machine-a',
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      ...(opts.legacyMachineHashes ? { legacyMachineHashes: opts.legacyMachineHashes } : {}),
    },
  })

  /** 正常启动一次（签发即计数），把默认 maxLaunches=1 的许可直接打到 exhausted。 */
  const useUp = (now = T0) => activate({ now })

  const license = () => db.raw.prepare(
    'SELECT launch_count AS launches, status, bound_machine_hash AS bound, expires_at AS expiresAt FROM package_licenses',
  ).get() as { launches: number, status: string, bound: string | null, expiresAt: string | null }

  const launchRows = () => db.raw.prepare(
    'SELECT id, launches_granted AS granted FROM package_license_launches ORDER BY issued_at',
  ).all() as Array<{ id: string, granted: number }>

  return { db, env, created, activate, useUp, license, launchRows }
}

describe('recovery-only activation', () => {
  it('issues a signed recovery token for an exhausted license without touching the count or launch rows', async () => {
    const { env, created, activate, useUp, license, launchRows } = await setup()
    await useUp()
    const before = license()
    const rowsBefore = launchRows()
    expect(before).toMatchObject({ launches: 1, status: 'exhausted' })

    const res = await activate({ purpose: 'recover', nonce: 'n-recover' })

    expect(res.launch.claims.purpose).toBe('recover')
    expect(res.launch.claims.launchesGranted).toBe(0)
    expect(res.launch.claims.launchCountAfter).toBe(1)
    expect(res.launch.claims.maxLaunches).toBe(1)
    expect(res.launch.claims.jti).not.toBe('')
    expect(await verifyLaunchToken(env.publicKey, res.launch.claims, res.launch.signature)).toBe(true)
    // 恢复授权拿到的 DEK 必须能把包解开
    expect(await unwrapDekForMachine({ wrapped: res.wrappedDek, licenseKey: created.licenseKey, machineHash: 'machine-a' }))
      .toBe(created.dek)

    // 零副作用：计数、状态、启动记录都不变
    expect(license()).toEqual(before)
    expect(launchRows()).toEqual(rowsBefore)
  })

  it('issues a recovery token for an expired license that was launched before', async () => {
    // maxLaunches=5 且只用掉 1 次：不靠耗尽，只靠「到期」触发
    const s = await setup({ maxLaunches: 5 })
    await s.useUp()
    s.db.raw.prepare(`UPDATE package_licenses SET expires_at = ?`).run('2026-12-25T00:00:00.000Z')

    const res = await s.activate({ purpose: 'recover', nonce: 'n-expired' })
    expect(res.launch.claims.purpose).toBe('recover')
    expect(res.launch.claims.launchesGranted).toBe(0)
    expect(res.launch.claims.licenseExpiresAt).toBe('2026-12-25T00:00:00.000Z')
    expect(s.license().launches).toBe(1)
  })

  it('does not need the license to still be usable, and can be repeated without side effects', async () => {
    const { activate, useUp, license, launchRows } = await setup()
    await useUp()
    const first = await activate({ purpose: 'recover' })
    const second = await activate({ purpose: 'recover' })
    expect(first.launch.claims.jti).not.toBe(second.launch.claims.jti)
    expect(license().launches).toBe(1)
    expect(launchRows()).toHaveLength(1)
  })

  it('refuses a revoked license — revocation pulls data access as well', async () => {
    const { db, created, activate, useUp } = await setup()
    await useUp()
    await revokePackageLicense({ db, id: created.license.id, actorUserId: 'u1', now: T0 + 1_000 })
    await expect(activate({ purpose: 'recover', now: T0 + 2_000 }))
      .rejects.toMatchObject({ code: 'package_license_revoked', status: 403 })
  })

  it('refuses a license that is still usable — no recovery shortcut around counting', async () => {
    const { activate, license } = await setup({ maxLaunches: 5 })
    await activate()
    expect(license()).toMatchObject({ launches: 1, status: 'active' })
    await expect(activate({ purpose: 'recover' }))
      .rejects.toMatchObject({ code: 'package_license_recover_denied', status: 403 })
  })

  it('refuses a license that was never launched, even when expired', async () => {
    const s = await setup()
    s.db.raw.prepare(`UPDATE package_licenses SET expires_at = ?`).run('2026-12-25T00:00:00.000Z')
    await expect(s.activate({ purpose: 'recover' }))
      .rejects.toMatchObject({ code: 'package_license_recover_denied', status: 403 })
    expect(s.license().launches).toBe(0)
  })

  it('refuses a package mismatch and a different machine', async () => {
    const { activate, useUp } = await setup()
    await useUp()
    await expect(activate({ purpose: 'recover', packageId: 'pkg-2' }))
      .rejects.toMatchObject({ code: 'package_license_package_mismatch', status: 403 })
    // single 模式绑定在别的指纹上：报 machine_mismatch，客户端据此带旧指纹重试
    await expect(activate({ purpose: 'recover', machineHash: 'machine-b' }))
      .rejects.toMatchObject({ code: 'package_license_machine_mismatch', status: 403 })
    await expect(activate({ purpose: 'recover', licenseKey: 'mbl_wrong' }))
      .rejects.toMatchObject({ code: 'package_license_invalid', status: 403 })
  })

  it('follows the same legacy fingerprint rebinding as a normal activation', async () => {
    const { activate, useUp, license } = await setup()
    await useUp() // 绑定到 machine-a（旧算法指纹）
    const res = await activate({
      purpose: 'recover',
      machineHash: 'machine-b',
      legacyMachineHashes: ['machine-a'],
    })
    expect(res.launch.claims.purpose).toBe('recover')
    expect(res.launch.claims.machineHash).toBe('machine-b')
    expect(license().bound).toBe('machine-b')
  })

  it('still validates the activation body', async () => {
    const { activate } = await setup()
    await expect(activate({ purpose: 'recover', nonce: '' }))
      .rejects.toMatchObject({ code: 'invalid_body', status: 400 })
  })

  it('rejects an unknown purpose instead of silently treating it as a launch', async () => {
    const { db, env, created } = await setup()
    await expect(activatePackageLicense({
      db,
      env,
      now: T0,
      body: {
        licenseKey: created.licenseKey,
        packageId: 'pkg-1',
        nonce: 'n',
        machineHash: 'machine-a',
        purpose: 'admin',
      } as unknown as Parameters<typeof activatePackageLicense>[0]['body'],
    })).rejects.toMatchObject({ code: 'invalid_body', status: 400 })
  })

  it('a normal launch request on an exhausted license is still refused after a recovery grant', async () => {
    const { activate, useUp } = await setup()
    await useUp()
    await activate({ purpose: 'recover' })
    await expect(activate()).rejects.toMatchObject({ code: 'package_license_exhausted', status: 409 })
  })

  it('does not bind a new machine after an admin reset', async () => {
    const { db, created, activate, useUp, license } = await setup()
    await useUp()
    await resetPackageMachine({ db, id: created.license.id, now: T0 + 1_000 })
    expect(license().bound).toBeNull()

    // 被重置的原机器与任意新机器都拿不到 DEK，许可也不会被重新绑定
    await expect(activate({ purpose: 'recover', machineHash: 'machine-b' }))
      .rejects.toMatchObject({ code: 'package_license_recover_denied', status: 403 })
    await expect(activate({ purpose: 'recover' }))
      .rejects.toMatchObject({ code: 'package_license_recover_denied', status: 403 })
    expect(license().bound).toBeNull()
  })

  it('bind_mode none: only machines that launched the license can recover', async () => {
    const { activate, useUp } = await setup({ bindMode: 'none' })
    await useUp()
    const res = await activate({ purpose: 'recover' })
    expect(res.launch.claims.purpose).toBe('recover')
    await expect(activate({ purpose: 'recover', machineHash: 'machine-b' }))
      .rejects.toMatchObject({ code: 'package_license_recover_denied', status: 403 })
  })
})
