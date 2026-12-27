import type { ClientConfig, StorageCredentialsResponse } from '@mb-browser/shared'
import { describe, expect, it } from 'vitest'
import { isLegacyHealthResponse, normalizeClientConfig, normalizeUploadMode } from './legacy-compat.js'

describe('legacy server compatibility (pre-ADR-025)', () => {
  it.each([
    ['presigned', 'direct'],
    ['worker_proxy', 'proxy'],
    ['direct', 'direct'],
    ['proxy', 'proxy'],
  ])('upload mode %s → %s', (from, to) => {
    const creds = { mode: from, bucket: 'b', prefix: 'p', objects: {} } as unknown as StorageCredentialsResponse
    expect(normalizeUploadMode(creds).mode).toBe(to)
  })

  it('maps the old defaultAccount to storage', () => {
    const old = { version: 3, defaultAccount: { name: 'main', accountId: 'x', r2Bucket: 'bkt', r2Prefix: 'mb/', useWorkerProxy: true } } as unknown as ClientConfig
    expect(normalizeClientConfig(old)).toEqual({ version: 3, storage: { name: 'main', bucket: 'bkt', prefix: 'mb/', uploadMode: 'proxy' } })
    expect(normalizeClientConfig({ version: 1, defaultAccount: null } as unknown as ClientConfig)).toEqual({ version: 1, storage: null })
  })

  it('leaves a new client config untouched', () => {
    const config: ClientConfig = { version: 2, storage: { name: 'n', bucket: 'b', prefix: '', uploadMode: 'direct' } }
    expect(normalizeClientConfig(config)).toBe(config)
  })

  it('recognizes only the old health shape', () => {
    expect(isLegacyHealthResponse({ status: 'healthy', version: '0.2.2', checks: {} })).toBe(true)
    expect(isLegacyHealthResponse({ status: 'ok' })).toBe(false)
    expect(isLegacyHealthResponse({ product: 'other', status: 'healthy', version: '1', checks: {} })).toBe(false)
  })
})
