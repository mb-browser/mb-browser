import { describe, expect, it } from 'vitest'
import {
  cloneFromTagSlug,
  collectCloneTagIds,
  isBrowserPlatform,
  isCloneManagedTagSlug,
  PLATFORM_TAG_SLUGS,
  resolveNodePlatform,
} from '@mb-browser/shared'

describe('platform helpers', () => {
  it('maps node platform to browser platform', () => {
    expect(resolveNodePlatform('darwin')).toBe('darwin')
    expect(resolveNodePlatform('win32')).toBe('win32')
    expect(resolveNodePlatform('linux')).toBe('linux')
    expect(resolveNodePlatform('freebsd')).toBe('darwin')
  })

  it('validates browser platforms', () => {
    expect(isBrowserPlatform('darwin')).toBe(true)
    expect(isBrowserPlatform('win32')).toBe(true)
    expect(isBrowserPlatform('linux')).toBe(true)
    expect(isBrowserPlatform('android')).toBe(false)
  })

  it('builds platform and clone tag slugs', () => {
    expect(PLATFORM_TAG_SLUGS.darwin).toBe('platform:mac')
    expect(cloneFromTagSlug('a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toBe('clone:from-a1b2c3d4')
    expect(isCloneManagedTagSlug('platform:win')).toBe(true)
    expect(isCloneManagedTagSlug('clone:from-a1b2c3d4')).toBe(true)
    expect(isCloneManagedTagSlug('customer-a')).toBe(false)
  })

  it('collects inherited user tags plus clone-managed tags', () => {
    const ids = collectCloneTagIds(
      [
        { id: 'user-1', slug: 'prod' },
        { id: 'plat-old', slug: 'platform:linux' },
        { id: 'clone-old', slug: 'clone:from-deadbeef' },
        { id: 'user-2', slug: 'team-a' },
      ],
      'plat-new',
      'clone-new',
    )
    expect(ids).toEqual(['user-1', 'user-2', 'plat-new', 'clone-new'])
  })
})
