import { describe, expect, it } from 'vitest'
import { ServerMisconfiguredError } from './env.js'
import { decryptSecret, encryptSecret, isEncryptedSecret } from './secret-crypto.js'

describe('secret-crypto', () => {
  const key = 'test-encryption-key-32chars-min!!'

  it('encrypts and decrypts round-trip', async () => {
    const plain = 'r2-secret-access-key-value'
    const encrypted = await encryptSecret(plain, key)
    expect(isEncryptedSecret(encrypted)).toBe(true)
    expect(encrypted).not.toContain(plain)
    const decrypted = await decryptSecret(encrypted, key)
    expect(decrypted).toBe(plain)
  })

  it('refuses to store plaintext when encryption key is empty (fail-closed)', async () => {
    await expect(encryptSecret('dev-plaintext', '')).rejects.toThrow(ServerMisconfiguredError)
  })

  it('still reads legacy plaintext values without a key', async () => {
    expect(await decryptSecret('dev-plaintext', '')).toBe('dev-plaintext')
  })

  it('decrypts legacy plaintext values', async () => {
    expect(await decryptSecret('plain-old-value', key)).toBe('plain-old-value')
  })

  it('encrypts proxy passwords for D1 storage (ADR-007)', async () => {
    const proxyPassword = 's3cret-pr0xy-p@ss'
    const encrypted = await encryptSecret(proxyPassword, key)
    expect(isEncryptedSecret(encrypted)).toBe(true)
    expect(encrypted).not.toContain(proxyPassword)
    expect(await decryptSecret(encrypted, key)).toBe(proxyPassword)
  })
})
