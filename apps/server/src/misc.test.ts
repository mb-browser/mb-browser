import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createBackgroundTracker } from './background.js'
import { parseTrustedProxies, resolvePeerIp } from './client-ip.js'
import { loadServerConfig, ServerConfigError } from './config.js'
import { nextRunAt } from './scheduler.js'

describe('resolvePeerIp', () => {
  it('uses the socket address unless proxies are trusted', () => {
    expect(resolvePeerIp('::ffff:10.0.0.2', '1.2.3.4', 0)).toBe('10.0.0.2')
    expect(resolvePeerIp('10.0.0.2', '198.51.100.6, 1.2.3.4', 1)).toBe('1.2.3.4')
    expect(resolvePeerIp('10.0.0.2', '198.51.100.6, 1.2.3.4, 10.0.0.9', 2)).toBe('1.2.3.4')
  })

  it('ignores X-Forwarded-For from peers that are not trusted proxies', () => {
    // 端口误暴露在公网：直连的客户端伪造头部无效
    expect(resolvePeerIp('203.0.113.9', '198.51.100.6', 1)).toBe('203.0.113.9')
    expect(resolvePeerIp('::1', '198.51.100.6', 1)).toBe('198.51.100.6')
    const cdn = parseTrustedProxies(['203.0.113.0/24'])
    expect(resolvePeerIp('203.0.113.9', '198.51.100.6', 1, cdn)).toBe('198.51.100.6')
    expect(resolvePeerIp('10.0.0.2', '198.51.100.6', 1, cdn)).toBe('10.0.0.2')
    expect(resolvePeerIp('203.0.113.9', '198.51.100.6', 1, parseTrustedProxies(['any']))).toBe('198.51.100.6')
  })

  it('strips ports that some proxies append', () => {
    expect(resolvePeerIp('10.0.0.2', '198.51.100.6:5678', 1)).toBe('198.51.100.6')
    expect(resolvePeerIp('10.0.0.2', '[2001:db8::1]:443', 1)).toBe('2001:db8::1')
  })

  it('rejects malformed trusted proxy entries', () => {
    for (const entry of ['10.0.0.0/33', 'example.test', '10.0.0.0/8/1', 'fc00::/129'])
      expect(() => parseTrustedProxies([entry])).toThrow(/MB_TRUSTED_PROXIES/)
    expect(() => loadServerConfig({ JWT_SECRET: 'j', CONFIG_ENCRYPTION_KEY: 'k', MB_TRUSTED_PROXIES: 'nope' })).toThrow(ServerConfigError)
  })

  it('falls back to the socket when the chain is short or invalid', () => {
    expect(resolvePeerIp('10.0.0.2', '1.2.3.4', 2)).toBe('10.0.0.2')
    expect(resolvePeerIp('10.0.0.2', 'not-an-ip', 1)).toBe('10.0.0.2')
    expect(resolvePeerIp(undefined, null, 1)).toBeUndefined()
  })
})

describe('nextRunAt', () => {
  it('error_rate runs every quarter hour', () => {
    expect(nextRunAt('error_rate', new Date('2026-01-01T10:07:30Z')).toISOString()).toBe('2026-01-01T10:15:00.000Z')
    expect(nextRunAt('error_rate', new Date('2026-01-01T10:45:00Z')).toISOString()).toBe('2026-01-01T11:00:00.000Z')
  })

  it('daily runs at 03:00 UTC', () => {
    expect(nextRunAt('daily', new Date('2026-01-01T02:59:59Z')).toISOString()).toBe('2026-01-01T03:00:00.000Z')
    expect(nextRunAt('daily', new Date('2026-01-01T03:00:00Z')).toISOString()).toBe('2026-01-02T03:00:00.000Z')
  })
})

describe('background tracker', () => {
  it('drains pending tasks, including tasks added while draining', async () => {
    const errors: unknown[] = []
    const bg = createBackgroundTracker(err => errors.push(err))
    let done = 0
    bg.waitUntil(new Promise<void>(resolve => setTimeout(() => {
      done++
      bg.waitUntil(Promise.resolve().then(() => { done++ }))
      resolve()
    }, 5)))
    bg.waitUntil(Promise.reject(new Error('boom')))
    expect(await bg.drain(1000)).toBe(true)
    expect(done).toBe(2)
    expect(errors).toHaveLength(1)
  })

  it('reports a timeout', async () => {
    const bg = createBackgroundTracker(() => {})
    bg.waitUntil(new Promise(() => {}))
    expect(await bg.drain(10)).toBe(false)
  })
})

describe('loadServerConfig', () => {
  it('requires secrets outside local development', () => {
    expect(() => loadServerConfig({})).toThrow(ServerConfigError)
    expect(loadServerConfig({ ENVIRONMENT: 'local' }).vars.ENVIRONMENT).toBe('local')
  })

  it('keeps local development on loopback', () => {
    expect(loadServerConfig({ ENVIRONMENT: 'local' }).host).toBe('127.0.0.1')
    for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost'])
      expect(loadServerConfig({ ENVIRONMENT: 'local', MB_HOST: host }).host).toBe(host)
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.test'])
      expect(() => loadServerConfig({ ENVIRONMENT: 'local', MB_HOST: host })).toThrow(/loopback/)
    expect(loadServerConfig({ JWT_SECRET: 'j', CONFIG_ENCRYPTION_KEY: 'k' }).host).toBe('0.0.0.0')
  })

  it('reads MB_ settings', () => {
    const config = loadServerConfig({ JWT_SECRET: 'j', CONFIG_ENCRYPTION_KEY: 'k', MB_PORT: '9000', MB_TRUST_PROXY: 'true', MB_DATA_DIR: '/srv/mb', MB_SCHEDULER: 'off' })
    expect(config.port).toBe(9000)
    expect(config.trustProxyHops).toBe(1)
    expect(config.databasePath).toBe(resolve('/srv/mb', 'mb-browser.sqlite'))
    expect(config.storageDir).toBe(resolve('/srv/mb', 'storage'))
    expect(config.scheduler).toBe(false)
    expect(config.vars.ENVIRONMENT).toBe('production')
    expect(() => loadServerConfig({ JWT_SECRET: 'j', CONFIG_ENCRYPTION_KEY: 'k', MB_PORT: 'x' })).toThrow(/MB_PORT/)
  })
})
