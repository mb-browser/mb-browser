import { describe, expect, it } from 'vitest'
import type { PackageLaunchTokenClaims } from '@mb-browser/shared'
import {
  canonicalJson,
  fromBase64,
  generateDek,
  generateLicenseKey,
  hashLicenseKey,
  signLaunchToken,
  toBase64,
  unwrapDekForMachine,
  unwrapDekWithKek,
  verifyLaunchToken,
  wrapDekForMachine,
  wrapDekWithKek,
  type LicenseEnv,
} from './package-license-crypto.js'

async function createEnv(): Promise<{ env: LicenseEnv, publicKey: string }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey) as ArrayBuffer
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey) as ArrayBuffer
  const kek = crypto.getRandomValues(new Uint8Array(32))
  return {
    env: {
      LICENSE_KEK: toBase64(kek),
      LICENSE_SIGNING_PRIVATE_KEY: toBase64(new Uint8Array(pkcs8)),
      LICENSE_KEY_PEPPER: 'test-pepper',
    },
    publicKey: toBase64(new Uint8Array(spki)),
  }
}

function claims(): PackageLaunchTokenClaims {
  return {
    v: 1,
    jti: 'launch-1',
    licenseId: 'lic-1',
    packageId: 'pkg-1',
    nonce: 'nonce-1',
    activationId: 'act-1',
    machineHash: 'machine-1',
    launchesGranted: 1,
    launchCountAfter: 3,
    maxLaunches: 10,
    licenseExpiresAt: '2027-01-01T00:00:00.000Z',
    leaseExpiresAt: '2026-12-09T00:05:00.000Z',
    serverTime: '2026-12-09T00:00:00.000Z',
  }
}

describe('package license crypto', () => {
  it('canonicalizes JSON with sorted object keys', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }))
      .toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}')
  })

  it('generates prefixed license keys and stable HMAC digests', async () => {
    const key = generateLicenseKey()
    expect(key.startsWith('mbl_')).toBe(true)
    expect(key.length).toBeGreaterThan(30)

    const first = await hashLicenseKey(key, 'pepper')
    const second = await hashLicenseKey(key, 'pepper')
    const other = await hashLicenseKey(key, 'other-pepper')
    expect(first).toBe(second)
    expect(first).not.toBe(other)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
  })

  it('wraps and unwraps a DEK with the server KEK', async () => {
    const { env } = await createEnv()
    const dek = generateDek()
    const wrapped = await wrapDekWithKek(env, dek)
    expect(wrapped.wrapped).not.toContain(dek)
    await expect(unwrapDekWithKek(env, wrapped.wrapped)).resolves.toBe(dek)
  })

  it('wraps a DEK for one machine and rejects a different machine', async () => {
    const dek = generateDek()
    const wrapped = await wrapDekForMachine({
      dek,
      licenseKey: 'mbl_test',
      machineHash: 'machine-a',
    })
    await expect(unwrapDekForMachine({
      wrapped: wrapped.wrapped,
      licenseKey: 'mbl_test',
      machineHash: 'machine-a',
    })).resolves.toBe(dek)
    await expect(unwrapDekForMachine({
      wrapped: wrapped.wrapped,
      licenseKey: 'mbl_test',
      machineHash: 'machine-b',
    })).rejects.toThrow()
  })

  it('signs launch claims and rejects tampering', async () => {
    const { env, publicKey } = await createEnv()
    const original = claims()
    const signature = await signLaunchToken(env, original)
    await expect(verifyLaunchToken(publicKey, original, signature)).resolves.toBe(true)

    const tampered = { ...original, launchCountAfter: 0 }
    await expect(verifyLaunchToken(publicKey, tampered, signature)).resolves.toBe(false)
  })

  it('round-trips base64 bytes', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255])
    expect([...fromBase64(toBase64(bytes))]).toEqual([...bytes])
  })
})