import { describe, expect, it } from 'vitest'
import {
  ExtensionPolicyError,
  isExtensionAllowed,
  resolveExtensionPolicy,
} from './extension-policy.js'

const input = {
  name: 'Probe',
  sha256: 'a'.repeat(64),
  originalSha256: 'b'.repeat(64),
}

describe('extension policy', () => {
  it('defaults to open', () => {
    const policy = resolveExtensionPolicy({})
    expect(policy).toEqual({ mode: 'open', allowlist: [] })
    expect(isExtensionAllowed(policy, input)).toBe(true)
  })

  it('allowlist matches normalized name, normalized sha, or original sha', () => {
    const byName = resolveExtensionPolicy({ EXTENSION_POLICY: 'allowlist', EXTENSION_ALLOWLIST: 'Probe' })
    expect(isExtensionAllowed(byName, input)).toBe(true)
    expect(isExtensionAllowed(byName, { ...input, name: 'Other' })).toBe(false)

    const bySha = resolveExtensionPolicy({ EXTENSION_POLICY: 'allowlist', EXTENSION_ALLOWLIST: 'A'.repeat(64) })
    expect(isExtensionAllowed(bySha, input)).toBe(true)
    expect(isExtensionAllowed(bySha, { ...input, sha256: 'c'.repeat(64) })).toBe(false)

    const byOriginal = resolveExtensionPolicy({ EXTENSION_POLICY: 'allowlist', EXTENSION_ALLOWLIST: 'b'.repeat(64) })
    expect(isExtensionAllowed(byOriginal, input)).toBe(true)
  })

  it('empty allowlist denies by default', () => {
    const policy = resolveExtensionPolicy({ EXTENSION_POLICY: 'allowlist' })
    expect(policy.allowlist).toEqual([])
    expect(isExtensionAllowed(policy, input)).toBe(false)
  })

  it('rejects invalid policy modes', () => {
    expect(() => resolveExtensionPolicy({ EXTENSION_POLICY: 'deny' }))
      .toThrow(ExtensionPolicyError)
  })
})