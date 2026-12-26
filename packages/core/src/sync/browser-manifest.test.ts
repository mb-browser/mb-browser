import { describe, expect, it } from 'vitest'
import { diffManifests } from './browser-manifest.js'

describe('diffManifests', () => {
  it('treats all files as added when no previous manifest', () => {
    const diff = diffManifests(null, {
      'Default/Cookies': { hash: 'abc', size: 100 },
    })
    expect(diff.deleted).toEqual([])
    expect(Object.keys(diff.added)).toHaveLength(1)
    expect(diff.uploadBytes).toBe(100)
  })

  it('detects changed and deleted files', () => {
    const diff = diffManifests(
      {
        'Default/Cookies': { hash: 'old', size: 10 },
        'Default/Preferences': { hash: 'keep', size: 20 },
      },
      {
        'Default/Cookies': { hash: 'new', size: 15 },
      },
    )
    expect(diff.changed['Default/Cookies']?.hash).toBe('new')
    expect(diff.deleted).toContain('Default/Preferences')
    expect(diff.uploadBytes).toBe(15)
  })
})
