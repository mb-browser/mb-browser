import { describe, expect, it } from 'vitest'
import {
  configEncryptionKey,
  DEV_CONFIG_ENCRYPTION_KEY,
  DEV_JWT_SECRET,
  getJwtSecret,
  isLocalDev,
  ServerMisconfiguredError,
} from './env.js'

const asEnv = (vars: Record<string, string | undefined>) => vars as unknown as Env

describe('isLocalDev', () => {
  it('only ENVIRONMENT=local counts as local; unset means production', () => {
    expect(isLocalDev(asEnv({ ENVIRONMENT: 'local' }))).toBe(true)
    expect(isLocalDev(asEnv({ ENVIRONMENT: 'production' }))).toBe(false)
    expect(isLocalDev(asEnv({}))).toBe(false)
  })
})

describe('getJwtSecret', () => {
  it('returns the configured secret', () => {
    expect(getJwtSecret(asEnv({ JWT_SECRET: 's3cret' }))).toBe('s3cret')
  })

  it('falls back to the dev secret only in local dev', () => {
    expect(getJwtSecret(asEnv({ ENVIRONMENT: 'local' }))).toBe(DEV_JWT_SECRET)
  })

  it('throws ServerMisconfiguredError in production without a secret', () => {
    expect(() => getJwtSecret(asEnv({}))).toThrow(ServerMisconfiguredError)
    expect(() => getJwtSecret(asEnv({ ENVIRONMENT: 'production', JWT_SECRET: '' }))).toThrow(ServerMisconfiguredError)
  })
})

describe('configEncryptionKey', () => {
  it('returns configured key, dev key in local, empty string in production', () => {
    expect(configEncryptionKey(asEnv({ CONFIG_ENCRYPTION_KEY: 'k' }))).toBe('k')
    expect(configEncryptionKey(asEnv({ ENVIRONMENT: 'local' }))).toBe(DEV_CONFIG_ENCRYPTION_KEY)
    expect(configEncryptionKey(asEnv({}))).toBe('')
  })
})
