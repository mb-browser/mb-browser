import { describe, expect, it } from 'vitest'
import { createTestD1 } from '../test/sqlite-d1.js'
import { activatePackageLicense, createPackageLicense } from './package-license.js'
import { toBase64, type LicenseEnv } from './package-license-crypto.js'

async function createEnv(): Promise<LicenseEnv> {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey) as ArrayBuffer
  return {
    LICENSE_KEK: toBase64(crypto.getRandomValues(new Uint8Array(32))),
    LICENSE_SIGNING_PRIVATE_KEY: toBase64(new Uint8Array(pkcs8)),
    LICENSE_KEY_PEPPER: 'test-pepper',
  }
}

async function setup() {
  const db = createTestD1()
  db.raw.prepare(`INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES ('u1', 'admin', 'x', 'admin', '', '')`).run()
  db.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES ('b1','b1','browsers/b1','','')`).run()
  const env = await createEnv()
  const created = await createPackageLicense({
    db,
    env,
    actorUserId: 'u1',
    create: { browserId: 'b1', packageId: 'pkg-1', maxLaunches: 5 },
  })
  const activate = (machineHash: string, legacyMachineHashes?: string[]) => activatePackageLicense({
    db,
    env,
    body: { licenseKey: created.licenseKey, packageId: 'pkg-1', nonce: crypto.randomUUID(), machineHash, legacyMachineHashes },
  })
  const license = () => db.raw.prepare('SELECT bound_machine_hash AS bound, launch_count AS launches FROM package_licenses').get() as { bound: string | null, launches: number }
  const activations = () => db.raw.prepare('SELECT machine_hash AS hash, status FROM package_license_activations ORDER BY machine_hash').all() as Array<{ hash: string, status: string }>
  return { activate, license, activations }
}

describe('legacy machine fingerprint rebind (fingerprint algorithm migration)', () => {
  it('a new fingerprint without the legacy hash is still rejected and consumes nothing', async () => {
    const { activate, license } = await setup()
    await activate('old-smbios')
    await expect(activate('new-guid')).rejects.toMatchObject({ code: 'package_license_machine_mismatch' })
    expect(license()).toEqual({ bound: 'old-smbios', launches: 1 })
  })

  it('rebinds when the bound value is one of the legacy hashes, and retires the old activation', async () => {
    const { activate, license, activations } = await setup()
    await activate('old-smbios')
    const res = await activate('new-guid', ['unrelated', 'old-smbios'])
    expect(res.launch.claims.machineHash).toBe('new-guid')
    expect(license()).toEqual({ bound: 'new-guid', launches: 2 })
    expect(activations()).toEqual([
      { hash: 'new-guid', status: 'active' },
      { hash: 'old-smbios', status: 'revoked' },
    ])
    // 改绑后旧指纹不再可用，新指纹不带 legacy 也能继续启动
    await expect(activate('old-smbios')).rejects.toMatchObject({ code: 'package_license_machine_mismatch' })
    await activate('new-guid')
    expect(license().launches).toBe(3)
  })

  it('legacy hashes that do not match the bound value do not rebind', async () => {
    const { activate, license } = await setup()
    await activate('machine-a')
    await expect(activate('machine-b', ['something-else'])).rejects.toMatchObject({ code: 'package_license_machine_mismatch' })
    expect(license().bound).toBe('machine-a')
  })

  it('ignores malformed legacy input', async () => {
    const { activate } = await setup()
    await activate('machine-a')
    await expect(activate('machine-b', [42, null, '', 'x'.repeat(201)] as unknown as string[]))
      .rejects.toMatchObject({ code: 'package_license_machine_mismatch' })
  })
})
