import { describe, expect, it } from 'vitest'
import { isLaunchErrorCode, isValidIanaTimezone, LAUNCH_ERROR_CODES, summarizeErrorDetail } from './launch-errors.js'

describe('isValidIanaTimezone', () => {
  it('accepts IANA names', () => {
    for (const tz of ['Asia/Shanghai', 'America/Argentina/Buenos_Aires', 'Europe/London', 'UTC'])
      expect(isValidIanaTimezone(tz), tz).toBe(true)
  })

  it('rejects offsets, abbreviations with offsets, blanks and non-strings', () => {
    for (const tz of ['UTC+09:00', '+09:00', '-0800', 'GMT+8', '', ' ', ' Asia/Tokyo', 'Not/AZone', 'Asia/Shanghai; rm', null, undefined, 8])
      expect(isValidIanaTimezone(tz), String(tz)).toBe(false)
  })
})

describe('launch error codes', () => {
  it('recognises only listed codes', () => {
    for (const code of LAUNCH_ERROR_CODES)
      expect(isLaunchErrorCode(code)).toBe(true)
    expect(isLaunchErrorCode('unknown')).toBe(false)
    expect(isLaunchErrorCode(undefined)).toBe(false)
  })
})

describe('summarizeErrorDetail', () => {
  it('collapses whitespace and truncates', () => {
    expect(summarizeErrorDetail('a\n  b\tc')).toBe('a b c')
    const long = summarizeErrorDetail('x'.repeat(500), 50)
    expect(long).toHaveLength(50)
    expect(long.endsWith('…')).toBe(true)
  })

  it('removes credentials embedded in URLs', () => {
    expect(summarizeErrorDetail('connect to socks5://alice:s3cret@10.0.0.1:1080 failed'))
      .toBe('connect to socks5://***@10.0.0.1:1080 failed')
    expect(summarizeErrorDetail('http://token@host/path and https://u:p@h2')).toBe('http://***@host/path and https://***@h2')
  })

  it('handles non-string input', () => {
    expect(summarizeErrorDetail(undefined)).toBe('')
    expect(summarizeErrorDetail(42)).toBe('42')
  })
})
