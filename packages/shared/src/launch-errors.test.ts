import { describe, expect, it } from 'vitest'
import { describeErrorChain, isLaunchErrorCode, isValidIanaTimezone, LAUNCH_ERROR_CODES, summarizeErrorDetail } from './launch-errors.js'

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

describe('describeErrorChain', () => {
  it('unrolls the cause chain so `fetch failed` carries the real reason', () => {
    const err = new TypeError('fetch failed', { cause: new Error('Proxy response (502) !== 200 when HTTP Tunneling') })
    expect(describeErrorChain(err)).toBe('fetch failed: Proxy response (502) !== 200 when HTTP Tunneling')
  })

  it('appends errno codes missing from the message and drops repeated text', () => {
    const inner = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    const outer = new Error('socket hang up', { cause: inner })
    expect(describeErrorChain(outer)).toBe('socket hang up: socket hang up (ECONNRESET)')
    expect(describeErrorChain(new Error('x', { cause: new Error('x') }))).toBe('x')
  })

  it('handles non-errors and stops at the depth limit', () => {
    expect(describeErrorChain('plain')).toBe('plain')
    let err: Error = new Error('e0')
    for (let i = 1; i < 10; i++)
      err = new Error(`e${i}`, { cause: err })
    expect(describeErrorChain(err, 2)).toBe('e9: e8')
  })
})
