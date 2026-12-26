import { describe, expect, it } from 'vitest'
import { normalizeTagSlug } from './browser-tags.js'
import { metadataToAuditSnapshot } from './browser-metadata.js'
import { computeChangedFields } from './browser-config.js'

describe('browser-tags helpers', () => {
  it('normalizes slug to lowercase hyphenated form', () => {
    expect(normalizeTagSlug('  Prod Team  ')).toBe('prod-team')
    expect(normalizeTagSlug('client_a')).toBe('clienta')
  })

  it('rejects empty slug', () => {
    expect(() => normalizeTagSlug('   ')).toThrow('Invalid tag slug')
  })
})

describe('browser metadata audit snapshot', () => {
  it('tracks notes, tags, and group', () => {
    const before = metadataToAuditSnapshot('hello', [
      { id: '1', slug: 'b', label: 'B', color: null },
      { id: '2', slug: 'a', label: 'A', color: null },
    ], 'g1', 'Team A')
    const after = metadataToAuditSnapshot('hello world', [
      { id: '2', slug: 'a', label: 'A', color: null },
    ], null, null)
    const changed = computeChangedFields(before, after)
    expect(changed).toContain('notes')
    expect(changed).toContain('tags')
  })
})
