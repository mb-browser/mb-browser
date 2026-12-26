import { describe, expect, it } from 'vitest'
import { shouldExcludeBrowserSyncPath } from './exclude-paths.js'

describe('shouldExcludeBrowserSyncPath', () => {
  it('excludes Media Cache nested path', () => {
    expect(shouldExcludeBrowserSyncPath('Default/Media Cache/foo')).toBe(true)
  })

  it('excludes cookie quarantine dir', () => {
    expect(shouldExcludeBrowserSyncPath('.mb-cookie-quarantine/123/Default__Cookies')).toBe(true)
  })
})
