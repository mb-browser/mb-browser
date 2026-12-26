import { describe, expect, it } from 'vitest'
import { isBundleManifestVersion } from './sync-version.js'

const files = { a: { hash: 'h', size: 1 } }

describe('isBundleManifestVersion', () => {
  it('honours explicit manifestSource', () => {
    expect(isBundleManifestVersion({ type: 'full', files, manifestSource: 'bundle' })).toBe(true)
    expect(isBundleManifestVersion({ type: 'full', files: {}, manifestSource: 'client' })).toBe(false)
  })
  it('treats legacy full + empty files as bundle-sourced', () => {
    expect(isBundleManifestVersion({ type: 'full', files: {} })).toBe(true)
    expect(isBundleManifestVersion({ type: 'full', files })).toBe(false)
    expect(isBundleManifestVersion({ type: 'delta', files: {} })).toBe(false)
  })
})
