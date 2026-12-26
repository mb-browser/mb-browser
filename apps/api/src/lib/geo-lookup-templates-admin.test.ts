import { describe, expect, it } from 'vitest'
import { parseFieldMapJson } from '@mb-browser/shared'

describe('geo-lookup-templates-admin helpers', () => {
  it('validates field map JSON shape used on create', () => {
    const fieldMap = parseFieldMapJson('{"ip":"ip","timezone":"timezone","countryCode":"country"}')
    expect(fieldMap.timezone).toBe('timezone')
    expect(fieldMap.countryCode).toBe('country')
  })
})
