import { describe, expect, it } from 'vitest'
import {
  chromiumMajorVersion,
  isChromiumProfileNewerThanBinary,
} from './chromium-version-guard.js'

describe('chromium-version-guard', () => {
  it('parses major version', () => {
    expect(chromiumMajorVersion('146.0.7680.177')).toBe(146)
    expect(chromiumMajorVersion('145.0.7632.109.2')).toBe(145)
  })

  it('detects newer profile than binary', () => {
    expect(isChromiumProfileNewerThanBinary('146.0.7680.177', '145.0.7632.109.2')).toBe(true)
    expect(isChromiumProfileNewerThanBinary('145.0.7632.109', '145.0.7632.109.2')).toBe(false)
    expect(isChromiumProfileNewerThanBinary('145.0.7632.109', '146.0.7680.177')).toBe(false)
  })
})
