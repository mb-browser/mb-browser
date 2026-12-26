import { describe, expect, it } from 'vitest'
import { createSqliteD1 } from '../test/sqlite-d1.js'
import {
  bumpLoginCounter,
  clientIpFromHeaders,
  constantTimeEqual,
  consumeD1Bucket,
  rateLimitIpKey,
} from './rate-limit.js'

const headers = (map: Record<string, string>) => ({
  get: (name: string) => Object.entries(map).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1],
})

describe('consumeD1Bucket', () => {
  it('allows up to limit then denies with a retry hint', async () => {
    const d1 = createSqliteD1()
    const now = 1_000_000
    for (let i = 0; i < 5; i++)
      expect((await consumeD1Bucket(d1, 'k', now, 60_000, 5)).allowed).toBe(true)
    const denied = await consumeD1Bucket(d1, 'k', now + 1_000, 60_000, 5)
    expect(denied).toEqual({ allowed: false, retryAfterSeconds: 59, code: 'rate_limited' })
  })

  it('resets after the window', async () => {
    const d1 = createSqliteD1()
    for (let i = 0; i < 6; i++)
      await consumeD1Bucket(d1, 'k', 0, 60_000, 5)
    expect((await consumeD1Bucket(d1, 'k', 60_000, 60_000, 5)).allowed).toBe(true)
  })

  it('denied requests do not grow the counter without bound', async () => {
    const d1 = createSqliteD1()
    for (let i = 0; i < 50; i++)
      await consumeD1Bucket(d1, 'k', 0, 60_000, 5)
    expect(d1.raw.prepare('SELECT count FROM rate_limit_buckets').get()).toEqual({ count: 6 })
  })
})

describe('bumpLoginCounter', () => {
  const opts = { threshold: 3, lockMs: 1_000, windowMs: 10_000 }
  const now = 1_000_000

  it('counts toward the threshold and locks exactly when it is reached', async () => {
    const d1 = createSqliteD1()
    expect(await bumpLoginCounter(d1, 'k', now, opts)).toEqual({ failCount: 1, lockedUntil: null, reachedThresholdNow: false })
    expect(await bumpLoginCounter(d1, 'k', now + 1, opts)).toEqual({ failCount: 2, lockedUntil: null, reachedThresholdNow: false })
    expect(await bumpLoginCounter(d1, 'k', now + 2, opts)).toEqual({ failCount: 3, lockedUntil: now + 1_002, reachedThresholdNow: true })
  })

  it('while locked it keeps counting but neither extends the lock nor reports the threshold again', async () => {
    const d1 = createSqliteD1()
    for (let i = 0; i < 3; i++)
      await bumpLoginCounter(d1, 'k', now, opts)
    expect(await bumpLoginCounter(d1, 'k', now + 500, opts)).toEqual({ failCount: 4, lockedUntil: now + 1_000, reachedThresholdNow: false })
  })

  it('starts over after the lock expires, so one failure does not re-lock', async () => {
    const d1 = createSqliteD1()
    for (let i = 0; i < 3; i++)
      await bumpLoginCounter(d1, 'k', now, opts)
    expect(await bumpLoginCounter(d1, 'k', now + 1_000, opts)).toEqual({ failCount: 1, lockedUntil: null, reachedThresholdNow: false })
  })

  it('failures older than the window do not count', async () => {
    const d1 = createSqliteD1()
    await bumpLoginCounter(d1, 'k', now, opts)
    await bumpLoginCounter(d1, 'k', now + 9_999, opts)
    expect((await bumpLoginCounter(d1, 'k', now + 10_000, opts)).failCount).toBe(1)
  })

  it('a lower threshold applies to an existing count immediately', async () => {
    const d1 = createSqliteD1()
    const loose = { ...opts, threshold: 10 }
    for (let i = 0; i < 5; i++)
      await bumpLoginCounter(d1, 'k', now, loose)
    const next = await bumpLoginCounter(d1, 'k', now + 1, opts)
    expect(next).toEqual({ failCount: 6, lockedUntil: now + 1_001, reachedThresholdNow: false })
  })

  it('pre-0017 rows: an unlocked row restarts, a still-locked row stays locked', async () => {
    const d1 = createSqliteD1()
    d1.raw.prepare(`INSERT INTO login_lockouts (username, fail_count, locked_until) VALUES ('old', 7, NULL), ('locked', 10, ?)`).run(now + 500)
    expect((await bumpLoginCounter(d1, 'old', now, opts)).failCount).toBe(1)
    expect(await bumpLoginCounter(d1, 'locked', now, opts)).toEqual({ failCount: 11, lockedUntil: now + 500, reachedThresholdNow: false })
  })

  it('40 concurrent bumps: none is lost and exactly one reports reaching the threshold', async () => {
    const d1 = createSqliteD1()
    const big = { threshold: 20, lockMs: 1_000, windowMs: 10_000 }
    const results = await Promise.all(Array.from({ length: 40 }, () => bumpLoginCounter(d1, 'k', now, big)))
    expect(results.map(r => r.failCount).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
    expect(results.filter(r => r.reachedThresholdNow)).toHaveLength(1)
  })
})

describe('clientIpFromHeaders', () => {
  const SECRET = 'proxy-shared-secret-0123456789'

  it('uses the forwarded client IP when the proxy secret matches', () => {
    const h = headers({ 'CF-Connecting-IP': '10.0.0.1', 'X-MB-Client-IP': '198.51.100.7', 'X-MB-Proxy-Secret': SECRET })
    expect(clientIpFromHeaders(h, SECRET)).toBe('198.51.100.7')
  })

  it.each([
    ['wrong secret', { 'X-MB-Proxy-Secret': 'nope' }],
    ['missing secret', {}],
    ['prefix of the secret', { 'X-MB-Proxy-Secret': SECRET.slice(0, -1) }],
  ])('ignores the forwarded IP with a %s', (_name, extra) => {
    const h = headers({ 'CF-Connecting-IP': '10.0.0.1', 'X-MB-Client-IP': '198.51.100.7', ...extra })
    expect(clientIpFromHeaders(h, SECRET)).toBe('10.0.0.1')
  })

  it('a forged X-MB-Client-IP is ignored when the Worker has no secret configured', () => {
    const h = headers({ 'CF-Connecting-IP': '10.0.0.1', 'X-MB-Client-IP': '198.51.100.7', 'X-MB-Proxy-Secret': '' })
    expect(clientIpFromHeaders(h)).toBe('10.0.0.1')
    expect(clientIpFromHeaders(h, '')).toBe('10.0.0.1')
  })

  it('falls back to X-Forwarded-For, then "local"', () => {
    expect(clientIpFromHeaders(headers({ 'X-Forwarded-For': '1.2.3.4, 5.6.7.8' }))).toBe('1.2.3.4')
    expect(clientIpFromHeaders(headers({}))).toBe('local')
  })
})

describe('constantTimeEqual', () => {
  it('matches only identical strings', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true)
    expect(constantTimeEqual('abc', 'abd')).toBe(false)
    expect(constantTimeEqual('abc', 'abcd')).toBe(false)
    expect(constantTimeEqual('', '')).toBe(true)
  })
})

describe('rateLimitIpKey', () => {
  it('leaves IPv4 and non-address values alone', () => {
    for (const value of ['203.0.113.7', 'local', 'not an ip', '', '1.2.3', 'dead:beef'])
      expect(rateLimitIpKey(value)).toBe(value)
  })

  it('collapses an IPv6 address to its /64', () => {
    const key = '2001:db8:1:2::/64'
    for (const value of [
      '2001:db8:1:2::1',
      '2001:db8:1:2:ffff:ffff:ffff:ffff',
      '2001:0DB8:0001:0002:0000:0000:0000:0001',
      '2001:db8:1:2:a:b:c:d',
      '[2001:db8:1:2::9]',
      '2001:db8:1:2::9%eth0',
    ])
      expect(rateLimitIpKey(value), value).toBe(key)
    expect(rateLimitIpKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64')
  })

  it('expands :: wherever it appears', () => {
    expect(rateLimitIpKey('::1')).toBe('0:0:0:0::/64')
    expect(rateLimitIpKey('2001:db8::')).toBe('2001:db8:0:0::/64')
    expect(rateLimitIpKey('2001:db8::5:6:7:8')).toBe('2001:db8:0:0::/64')
    expect(rateLimitIpKey('fe80::1:2:3:4:5')).toBe('fe80:0:0:1::/64')
  })

  it('IPv4-mapped addresses are keyed by the IPv4 address, not by one shared /64', () => {
    expect(rateLimitIpKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(rateLimitIpKey('::FFFF:cb00:7107')).toBe('203.0.113.7')
    expect(rateLimitIpKey('::ffff:198.51.100.1')).not.toBe(rateLimitIpKey('::ffff:203.0.113.7'))
  })

  it('malformed IPv6-looking input is kept verbatim rather than merged into a shared key', () => {
    for (const value of ['2001:db8:::1', '1:2:3:4:5:6:7:8:9', '2001:db8::zz', '::ffff:999.1.1.1', '1::2::3'])
      expect(rateLimitIpKey(value)).toBe(value)
  })
})
