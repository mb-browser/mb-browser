import { describe, expect, it } from 'vitest'
import {
  formatSecretsEnvFile,
  parseSecretFlags,
  planCoreSecrets,
  planLicenseSecrets,
  secretsFilePath,
} from './secret-plan.js'

const gen = {
  kek: () => 'GEN-KEK',
  pepper: () => 'GEN-PEPPER',
  signing: () => ({ privateKey: 'GEN-PRIV', publicKey: 'GEN-PUB' }),
}

const actionsOf = (plan: ReturnType<typeof planLicenseSecrets>) =>
  Object.fromEntries(plan.uploads.map(u => [u.name, u.source]).concat(plan.skipped.map(s => [s, 'skip'])))

describe('parseSecretFlags', () => {
  it('parses --rotate (repeatable / comma) and --yes', () => {
    expect(parseSecretFlags(['--rotate', 'LICENSE_KEK', '--rotate=JWT_SECRET,LICENSE_KEY_PEPPER', '--yes'])).toEqual({
      rotate: ['LICENSE_KEK', 'JWT_SECRET', 'LICENSE_KEY_PEPPER'],
      yes: true,
      positional: [],
    })
  })
  it('keeps positional args so callers can reject legacy argv secrets', () => {
    expect(parseSecretFlags(['my-key']).positional).toEqual(['my-key'])
  })
  it('--rotate without a name is an error', () => {
    expect(() => parseSecretFlags(['--rotate'])).toThrow(/--rotate/)
  })
})

describe('planLicenseSecrets', () => {
  it('fresh worker, nothing provided → generate all three and keep values for the secrets file', () => {
    const plan = planLicenseSecrets({ env: {}, existing: [], rotate: [], generate: gen })
    expect(plan.errors).toEqual([])
    expect(actionsOf(plan)).toEqual({
      LICENSE_KEK: 'generated',
      LICENSE_KEY_PEPPER: 'generated',
      LICENSE_SIGNING_PRIVATE_KEY: 'generated',
    })
    expect(plan.generated).toEqual({
      LICENSE_KEK: 'GEN-KEK',
      LICENSE_KEY_PEPPER: 'GEN-PEPPER',
      LICENSE_SIGNING_PRIVATE_KEY: 'GEN-PRIV',
      MB_PACKAGE_LICENSE_PUBLIC_KEY: 'GEN-PUB',
    })
    expect(plan.publicKey).toBe('GEN-PUB')
    expect(plan.needsConfirmation).toEqual([])
  })

  it('re-run without env → every existing secret is skipped (no silent rotation)', () => {
    const plan = planLicenseSecrets({
      env: {},
      existing: ['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY'],
      rotate: [],
      generate: gen,
    })
    expect(plan.errors).toEqual([])
    expect(plan.uploads).toEqual([])
    expect(plan.skipped).toEqual(['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY'])
    expect(plan.generated).toEqual({})
  })

  it('existing secret + provided value but no --rotate → still skipped', () => {
    const plan = planLicenseSecrets({
      env: { LICENSE_KEK: 'k', LICENSE_KEY_PEPPER: 'p', LICENSE_SIGNING_PRIVATE_KEY: 'priv', MB_PACKAGE_LICENSE_PUBLIC_KEY: 'pub' },
      existing: ['LICENSE_KEK'],
      rotate: [],
      generate: gen,
    })
    expect(actionsOf(plan)).toEqual({
      LICENSE_KEK: 'skip',
      LICENSE_KEY_PEPPER: 'provided',
      LICENSE_SIGNING_PRIVATE_KEY: 'provided',
    })
  })

  it('--rotate LICENSE_KEK requires confirmation', () => {
    const plan = planLicenseSecrets({
      env: {},
      existing: ['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY'],
      rotate: ['LICENSE_KEK'],
      generate: gen,
    })
    expect(actionsOf(plan).LICENSE_KEK).toBe('generated')
    expect(actionsOf(plan).LICENSE_KEY_PEPPER).toBe('skip')
    expect(plan.needsConfirmation).toEqual(['LICENSE_KEK'])
  })

  it('all-or-generate applies to KEK and pepper too', () => {
    for (const env of [
      { LICENSE_KEK: 'k' },
      { LICENSE_KEY_PEPPER: 'p' },
      { LICENSE_KEK: 'k', LICENSE_KEY_PEPPER: 'p' },
      { LICENSE_SIGNING_PRIVATE_KEY: 'priv', MB_PACKAGE_LICENSE_PUBLIC_KEY: 'pub' },
      { LICENSE_KEK: 'k', LICENSE_KEY_PEPPER: 'p', LICENSE_SIGNING_PRIVATE_KEY: 'priv' },
    ]) {
      const plan = planLicenseSecrets({ env, existing: [], rotate: [], generate: gen })
      expect(plan.errors.length, JSON.stringify(env)).toBeGreaterThan(0)
      expect(plan.uploads).toEqual([])
    }
  })

  it('all provided → uploads provided values, nothing written to the secrets file', () => {
    const plan = planLicenseSecrets({
      env: { LICENSE_KEK: 'k', LICENSE_KEY_PEPPER: 'p', LICENSE_SIGNING_PRIVATE_KEY: 'priv', MB_PACKAGE_LICENSE_PUBLIC_KEY: 'pub' },
      existing: [],
      rotate: [],
      generate: gen,
    })
    expect(plan.errors).toEqual([])
    expect(plan.uploads.map(u => [u.name, u.value])).toEqual([
      ['LICENSE_KEK', 'k'],
      ['LICENSE_KEY_PEPPER', 'p'],
      ['LICENSE_SIGNING_PRIVATE_KEY', 'priv'],
    ])
    expect(plan.generated).toEqual({})
    expect(plan.publicKey).toBe('pub')
  })

  it('--rotate of an unknown name is an error', () => {
    const plan = planLicenseSecrets({ env: {}, existing: [], rotate: ['JWT_SECRET'], generate: gen })
    expect(plan.errors.join('\n')).toMatch(/JWT_SECRET/)
  })
})

describe('planCoreSecrets', () => {
  const genJwt = () => 'GEN-JWT'

  it('fresh worker → JWT generated, CONFIG_ENCRYPTION_KEY required', () => {
    const missing = planCoreSecrets({ existing: [], rotate: [], configEncryptionKey: '', generateJwt: genJwt })
    expect(missing.errors.join('\n')).toMatch(/CONFIG_ENCRYPTION_KEY/)

    const plan = planCoreSecrets({ existing: [], rotate: [], configEncryptionKey: 'cek', generateJwt: genJwt })
    expect(plan.errors).toEqual([])
    expect(plan.uploads.map(u => [u.name, u.source])).toEqual([
      ['JWT_SECRET', 'generated'],
      ['CONFIG_ENCRYPTION_KEY', 'provided'],
    ])
  })

  it('re-run → JWT_SECRET and CONFIG_ENCRYPTION_KEY are skipped (no mass logout)', () => {
    const plan = planCoreSecrets({
      existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'],
      rotate: [],
      configEncryptionKey: '',
      generateJwt: genJwt,
    })
    expect(plan.errors).toEqual([])
    expect(plan.uploads).toEqual([])
    expect(plan.skipped).toEqual(['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'])
  })

  it('--rotate JWT_SECRET regenerates it; --rotate CONFIG_ENCRYPTION_KEY needs a value and confirmation', () => {
    const plan = planCoreSecrets({
      existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'],
      rotate: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'],
      configEncryptionKey: 'new-cek',
      generateJwt: genJwt,
    })
    expect(plan.uploads.map(u => u.name)).toEqual(['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'])
    expect(plan.needsConfirmation).toEqual(['CONFIG_ENCRYPTION_KEY'])

    const noValue = planCoreSecrets({ existing: ['CONFIG_ENCRYPTION_KEY'], rotate: ['CONFIG_ENCRYPTION_KEY'], configEncryptionKey: '', generateJwt: genJwt })
    expect(noValue.errors.join('\n')).toMatch(/CONFIG_ENCRYPTION_KEY/)
  })

  it('INITIAL_ADMIN_PASSWORD: uploaded only when provided and not already set', () => {
    const base = { rotate: [] as string[], configEncryptionKey: '', generateJwt: genJwt }
    expect(planCoreSecrets({ ...base, existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'], initialAdminPassword: 'Init-Pass-123' }).uploads.map(u => u.name))
      .toEqual(['INITIAL_ADMIN_PASSWORD'])
    expect(planCoreSecrets({ ...base, existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY', 'INITIAL_ADMIN_PASSWORD'], initialAdminPassword: 'Init-Pass-123' }).skipped)
      .toContain('INITIAL_ADMIN_PASSWORD')
  })
})

describe('plan additions', () => {
  const genJwt = () => 'GEN-JWT'
  const coreBase = { rotate: [] as string[], configEncryptionKey: '', generateJwt: genJwt, existing: ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'] }

  it('rotating LICENSE_SIGNING_PRIVATE_KEY needs confirmation and explains the consequence', async () => {
    const { ROTATION_CONSEQUENCES } = await import('./secret-plan.js')
    const plan = planLicenseSecrets({
      env: {},
      existing: ['LICENSE_KEK', 'LICENSE_KEY_PEPPER', 'LICENSE_SIGNING_PRIVATE_KEY'],
      rotate: ['LICENSE_SIGNING_PRIVATE_KEY'],
      generate: gen,
    })
    expect(plan.uploads.map(u => u.name)).toEqual(['LICENSE_SIGNING_PRIVATE_KEY'])
    expect(plan.needsConfirmation).toEqual(['LICENSE_SIGNING_PRIVATE_KEY'])
    expect(ROTATION_CONSEQUENCES.LICENSE_SIGNING_PRIVATE_KEY).toMatch(/public key/i)
  })

  it('a first-time LICENSE_SIGNING_PRIVATE_KEY upload needs no confirmation', () => {
    const plan = planLicenseSecrets({ env: {}, existing: [], rotate: [], generate: gen })
    expect(plan.needsConfirmation).toEqual([])
  })

  it('INITIAL_ADMIN_PASSWORD shorter than 12 characters is rejected before anything is uploaded', () => {
    const plan = planCoreSecrets({ ...coreBase, existing: [], configEncryptionKey: 'cek', initialAdminPassword: ' Short-Pw-11 ' })
    expect(plan.errors.join('\n')).toMatch(/INITIAL_ADMIN_PASSWORD.*12/)
    expect(plan.uploads).toEqual([])
  })

  it('a short INITIAL_ADMIN_PASSWORD is not an error when the existing secret is kept', () => {
    const plan = planCoreSecrets({ ...coreBase, existing: [...coreBase.existing, 'INITIAL_ADMIN_PASSWORD'], initialAdminPassword: 'short' })
    expect(plan.errors).toEqual([])
  })

  it('PROXY_SHARED_SECRET: uploaded when provided, skipped when already set, rotatable', () => {
    const value = 'p'.repeat(32)
    expect(planCoreSecrets({ ...coreBase, proxySharedSecret: value }).uploads)
      .toEqual([{ name: 'PROXY_SHARED_SECRET', value, source: 'provided' }])
    const existing = [...coreBase.existing, 'PROXY_SHARED_SECRET']
    expect(planCoreSecrets({ ...coreBase, existing, proxySharedSecret: value }).skipped).toContain('PROXY_SHARED_SECRET')
    const rotated = planCoreSecrets({ ...coreBase, existing, rotate: ['PROXY_SHARED_SECRET'], proxySharedSecret: value })
    expect(rotated.uploads.map(u => u.name)).toEqual(['PROXY_SHARED_SECRET'])
    expect(rotated.notes.join('\n')).toMatch(/deploy:admin/)
    expect(planCoreSecrets({ ...coreBase }).uploads).toEqual([])
  })

  it('PROXY_SHARED_SECRET: a guessable value is rejected; --rotate without a value is an error', () => {
    expect(planCoreSecrets({ ...coreBase, proxySharedSecret: 'short' }).errors.join('\n')).toMatch(/PROXY_SHARED_SECRET/)
    const existing = [...coreBase.existing, 'PROXY_SHARED_SECRET']
    expect(planCoreSecrets({ ...coreBase, existing, rotate: ['PROXY_SHARED_SECRET'] }).errors.join('\n')).toMatch(/PROXY_SHARED_SECRET/)
  })
})

describe('secrets file helpers', () => {
  it('builds a path outside the repo under ~/.mb-browser/secrets', () => {
    const path = secretsFilePath('/home/u', 'mb-browser-api', new Date('2026-12-23T10:20:30.456Z'))
    expect(path.replace(/\\/g, '/')).toBe('/home/u/.mb-browser/secrets/mb-browser-api-20261223T102030Z.env')
  })
  it('formats KEY=value lines', () => {
    expect(formatSecretsEnvFile({ A: '1', B: 'x=y' }, 'header')).toBe('# header\nA=1\nB=x=y\n')
  })
})

describe('parseWranglerSecretList', async () => {
  const { parseWranglerSecretList } = await import('./wrangler.js')
  it('extracts names from JSON output (tolerating a banner)', () => {
    const out = ' ⛅️ wrangler 4.98.0\n[{"name":"JWT_SECRET","type":"secret_text"},{"name":"LICENSE_KEK","type":"secret_text"}]'
    expect(parseWranglerSecretList(out)).toEqual(['JWT_SECRET', 'LICENSE_KEK'])
  })
  it('throws on unexpected output instead of assuming nothing exists', () => {
    expect(() => parseWranglerSecretList('error: not found')).toThrow()
  })
})
