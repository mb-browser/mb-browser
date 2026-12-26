import { describe, expect, it } from 'vitest'
import { normalizeTagSlug, rowToTagDefinition, type BrowserTagDefinitionRow } from './browser-tags.js'

function sampleRow(overrides: Partial<BrowserTagDefinitionRow> = {}): BrowserTagDefinitionRow {
  return {
    id: 'tag-1',
    slug: 'prod',
    label: 'Production',
    color: '#336699',
    sort_order: 10,
    is_active: 1,
    created_at: '2026-06-05T00:00:00.000Z',
    updated_at: '2026-06-05T00:00:00.000Z',
    ...overrides,
  }
}

describe('browser-tags admin helpers', () => {
  it('maps row to definition with isActive boolean', () => {
    const active = rowToTagDefinition(sampleRow())
    expect(active.isActive).toBe(true)
    expect(active.sortOrder).toBe(10)

    const inactive = rowToTagDefinition(sampleRow({ is_active: 0 }))
    expect(inactive.isActive).toBe(false)
  })

  it('normalizes slug variants that would collide on create', () => {
    expect(normalizeTagSlug('Prod')).toBe('prod')
    expect(normalizeTagSlug('PROD')).toBe('prod')
    expect(normalizeTagSlug(' prod ')).toBe('prod')
  })

  it('treats soft-deleted tags as inactive in row mapping', () => {
    const deleted = rowToTagDefinition(sampleRow({ is_active: 0 }))
    expect(deleted.isActive).toBe(false)
    expect(deleted.slug).toBe('prod')
  })
})
