import { describe, expect, it } from 'vitest'
import { isSafeSyncRelPath, SYNC_REL_PATH_MAX_LENGTH } from './sync-path.js'

describe('isSafeSyncRelPath', () => {
  it.each([
    'Default/Preferences',
    'Local State',
    'Default/IndexedDB/https_x.y_0.indexeddb.leveldb/000003.log',
    'a..b/c',
    '.hidden/file',
  ])('accepts %s', (p) => {
    expect(isSafeSyncRelPath(p)).toBe(true)
  })

  it.each([
    '',
    '../evil',
    '../../etc/passwd',
    'a/../b',
    'a/./b',
    '.',
    '..',
    '/etc/passwd',
    '//server/share/x',
    '\\\\server\\share\\x',
    'Default\\Preferences',
    'C:/Windows/x',
    'c:evil',
    'a//b',
    'a/b/',
    'a\0b',
    'x'.repeat(SYNC_REL_PATH_MAX_LENGTH + 1),
  ])('rejects %j', (p) => {
    expect(isSafeSyncRelPath(p)).toBe(false)
  })

  it('rejects non-strings', () => {
    for (const v of [null, undefined, 1, {}, ['a']])
      expect(isSafeSyncRelPath(v)).toBe(false)
  })
})

describe('bundle staging object names', () => {
  it('accepts only bundle-staging/<uuid>.tar.gz', async () => {
    const { bundleStagingObjectName, isBundleStagingObjectName, isUploadableObjectName } = await import('./types.js')
    const ok = bundleStagingObjectName('22222222-2222-4222-8222-222222222222')
    expect(isBundleStagingObjectName(ok)).toBe(true)
    expect(isUploadableObjectName(ok)).toBe(true)
    expect(isUploadableObjectName('bundle.tar.gz')).toBe(true)
    for (const bad of ['bundle-staging/x.tar.gz', 'bundle-staging/../bundle.tar.gz', `${ok}?a`, `/${ok}`, 'bundle-staging/22222222-2222-4222-8222-22222222222Z.tar.gz'])
      expect(isUploadableObjectName(bad)).toBe(false)
  })
})
