import { describe, expect, it, vi } from 'vitest'
import type { GeoLookupTemplate } from '@mb-browser/shared'
import { resolveAutoGeoForProxy, resolveLaunchConfig } from '../browser/resolve-launch-config.js'
import { GeoLookupError } from './geo-errors.js'
import { GeoResolver } from './geo-resolver.js'
import { sampleBrowserConfig, template } from './geo-resolver.test.js'

const slow: GeoLookupTemplate = { ...template, id: 'tpl-slow', name: 'slow', url: 'https://geo-slow.example.test/json' }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

// auto_lookup 以「拿到合法 IANA 时区」为胜出条件
describe('GeoResolver.lookupMany — timezone decides the winner', () => {
  it('a faster provider with only a country does not beat a slower one with a timezone', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('geo-slow')) {
        await sleep(30)
        return json({ ip: '203.0.113.5', country: 'JP', timezone: 'Asia/Tokyo' })
      }
      return json({ ip: '203.0.113.5', country: 'JP' })
    })
    const result = await new GeoResolver().lookupMany([template, slow], { fetchImpl, retries: 0 })
    expect(result.timezone).toBe('Asia/Tokyo')
  })

  it('a UTC-offset timezone string does not win and is never returned', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('geo-slow')) {
        await sleep(30)
        return json({ ip: '203.0.113.5', country: 'JP', timezone: 'Asia/Tokyo' })
      }
      return json({ ip: '203.0.113.5', country: 'JP', timezone: 'UTC+09:00' })
    })
    const result = await new GeoResolver().lookupMany([template, slow], { fetchImpl, retries: 0 })
    expect(result.timezone).toBe('Asia/Tokyo')
  })

  it('falls back to a country-only result (without timezone) when no provider has a valid timezone', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('geo-slow'))
        return new Response('fail', { status: 502 })
      return json({ ip: '203.0.113.5', country: 'JP', timezone: 'UTC+09:00' })
    })
    const result = await new GeoResolver().lookupMany([template, slow], { fetchImpl, retries: 0 })
    expect(result.timezone).toBeUndefined()
    expect(result.countryCode).toBe('JP')
  })

  it('throws GeoLookupError(geo_lookup_failed) when every provider fails', async () => {
    const fetchImpl = vi.fn(async () => new Response('fail', { status: 502 }))
    const err = await new GeoResolver().lookupMany([template, slow], { fetchImpl, retries: 0 }).catch(e => e)
    expect(err).toBeInstanceOf(GeoLookupError)
    expect(err.code).toBe('geo_lookup_failed')
  })
})

describe('resolveLaunchConfig auto_lookup — timezone is mandatory', () => {
  it('aborts when neither the lookup nor the config has a timezone', async () => {
    const err = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup', timezone: null, locale: null }),
      geoLookup: { ip: '203.0.113.5', countryCode: 'JP', locale: 'ja-JP' },
    }).catch(e => e)
    expect(err).toBeInstanceOf(GeoLookupError)
    expect(err.code).toBe('geo_timezone_unavailable')
  })

  it('ignores an invalid lookup timezone and uses the configured one', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup', timezone: 'Asia/Tokyo', locale: null }),
      geoLookup: { ip: '203.0.113.5', countryCode: 'JP', locale: 'ja-JP', timezone: 'UTC+09:00' },
    })
    expect(config.timezone).toBe('Asia/Tokyo')
    expect(config.locale).toBe('ja-JP')
  })

  it('aborts when the only timezone available is an invalid configured value', async () => {
    await expect(resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup', timezone: 'GMT+9', locale: null }),
      geoLookup: { ip: '203.0.113.5', countryCode: 'JP' },
    })).rejects.toMatchObject({ code: 'geo_timezone_unavailable' })
  })

  it('wraps a single-template lookup failure as geo_lookup_failed', async () => {
    await expect(resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup' }),
      template,
      fetchImpl: vi.fn(async () => new Response('fail', { status: 502 })),
    })).rejects.toMatchObject({ code: 'geo_lookup_failed' })
  })

  it('resolveAutoGeoForProxy aborts when providers only return a country and the config has no timezone', async () => {
    const api = {
      getBrowserConfig: async () => sampleBrowserConfig({ geoMode: 'auto_lookup', timezone: null, locale: null, geoLookupTemplateId: null }),
      resolveGeoLookupTemplate: async () => template,
    }
    await expect(resolveAutoGeoForProxy({
      api: api as never,
      browserId: 'b1',
      proxy: { server: 'http://127.0.0.1:1' },
      fallbackTemplates: [],
      fetchImpl: vi.fn(async () => json({ ip: '203.0.113.5', country: 'JP' })),
    })).rejects.toMatchObject({ code: 'geo_timezone_unavailable' })
  })
})
