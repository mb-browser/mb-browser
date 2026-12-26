import { describe, expect, it, vi } from 'vitest'
import type { GeoLookupTemplate, BrowserConfigPublic } from '@mb-browser/shared'
import { DEFAULT_GEO_FALLBACK_TEMPLATES } from './fallback-templates.js'
import { GeoResolver } from './geo-resolver.js'

const template: GeoLookupTemplate = {
  id: 'tpl-test',
  name: 'test',
  isDefault: true,
  url: 'https://ipinfo.io/json',
  method: 'GET',
  headers: {},
  fieldMap: {
    ip: 'ip',
    timezone: 'timezone',
    countryCode: 'country',
  },
  localeMap: { US: 'en-US' },
  responseDataPath: null,
  successCodePath: null,
  successCodeValue: null,
}

const nestedTemplate: GeoLookupTemplate = {
  id: 'tpl-nested',
  name: 'nested',
  isDefault: false,
  url: 'https://geo.example.test/api',
  method: 'GET',
  headers: {},
  fieldMap: {
    ip: 'ip',
    timezone: 'timezone',
    countryCode: 'country',
  },
  localeMap: { ...template.localeMap, HK: 'zh-HK' },
  responseDataPath: 'data',
  successCodePath: 'code',
  successCodeValue: '200',
}

function sampleBrowserConfig(
  overrides: Partial<BrowserConfigPublic> = {},
): BrowserConfigPublic {
  return {
    browserId: 'browser-1',
    userAgent: 'Mozilla/5.0',
    fingerprintSeed: 'seed',
    proxy: {
      server: 'http://proxy.example:8080',
      username: 'user',
      bypass: null,
      hasPassword: true,
    },
    proxyProfile: null,
    geoMode: 'auto_lookup',
    timezone: null,
    locale: null,
    geoLookupTemplateId: 'tpl-test',
    geoResolvedAt: null,
    geoResolvedIp: null,
    humanize: true,
    viewport: { width: 1280, height: 720 },
    configVersion: 1,
    updatedAt: '2026-06-05T00:00:00.000Z',
    ...overrides,
  }
}

describe('GeoResolver', () => {
  it('fetches lookup URL through proxy and parses response', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ip: '203.0.113.10',
      timezone: 'America/New_York',
      country: 'US',
    }), { status: 200 }))

    const resolver = new GeoResolver()
    const result = await resolver.lookup(template, {
      proxy: { server: 'http://proxy.example:8080', username: 'user', password: 'pass' },
      fetchImpl,
    })

    expect(result.timezone).toBe('America/New_York')
    expect(result.locale).toBe('en-US')
    expect(result.ip).toBe('203.0.113.10')
  })

  it('uses direct fetch when proxy is not configured', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      timezone: 'Europe/Berlin',
      country: 'DE',
    }), { status: 200 }))

    const resolver = new GeoResolver()
    const result = await resolver.lookup(template, { fetchImpl })

    expect(result.timezone).toBe('Europe/Berlin')
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('throws on non-OK HTTP response', async () => {
    const fetchImpl = vi.fn(async () => new Response('fail', { status: 502 }))
    const resolver = new GeoResolver()
    await expect(resolver.lookup(template, { fetchImpl }))
      .rejects.toThrow('Geo lookup failed: HTTP 502')
  })

  it('throws when a nested response returns a non-success code', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      code: 500,
      message: 'internal error',
      data: null,
    }), { status: 200 }))

    const resolver = new GeoResolver()
    await expect(resolver.lookup(nestedTemplate, { fetchImpl }))
      .rejects.toThrow('Geo lookup failed: internal error')
  })

  it('parses a nested response through proxy', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      code: 200,
      message: 'success',
      data: {
        ip: '203.0.113.12',
        country: 'HK',
        timezone: 'Asia/Hong_Kong',
      },
    }), { status: 200 }))

    const resolver = new GeoResolver()
    const result = await resolver.lookup(nestedTemplate, {
      proxy: { server: 'http://proxy.example:8080', username: 'user', password: 'pass' },
      fetchImpl,
    })

    expect(result.timezone).toBe('Asia/Hong_Kong')
    expect(result.locale).toBe('zh-HK')
    expect(result.ip).toBe('203.0.113.12')
  })
})

describe('GeoResolver.lookupMany', () => {
  const fallback: GeoLookupTemplate = {
    ...template,
    id: 'tpl-fallback',
    name: 'fallback',
    url: 'https://geo-fallback.example.test/json',
    localeMap: { ...template.localeMap, DE: 'de-DE' },
  }

  it('returns the first usable provider while the primary fails', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('ipinfo.io'))
        return new Response('fail', { status: 502 })
      return new Response(JSON.stringify({
        ip: '203.0.113.20',
        timezone: 'Europe/Berlin',
        country: 'DE',
      }), { status: 200 })
    })

    const result = await new GeoResolver().lookupMany([template, fallback], { fetchImpl })

    expect(result.timezone).toBe('Europe/Berlin')
    expect(result.locale).toBe('de-DE')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('rejects when all providers fail', async () => {
    const fetchImpl = vi.fn(async () => new Response('fail', { status: 502 }))

    await expect(new GeoResolver().lookupMany([template, fallback], { fetchImpl }))
      .rejects.toThrow(/Geo lookup failed for all providers/)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('rejects providers that return no timezone/country/locale', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ip: '203.0.113.10',
    }), { status: 200 }))

    await expect(new GeoResolver().lookupMany([template], { fetchImpl }))
      .rejects.toThrow(/no timezone\/country\/locale|Geo lookup failed for all providers/)
  })

  it('ships multiple built-in fallback providers', () => {
    const urls = DEFAULT_GEO_FALLBACK_TEMPLATES.map(item => item.url)
    expect(urls).toContain('https://ipinfo.io/json')
    expect(urls).toContain('https://ipwho.is/')
    expect(new Set(urls).size).toBe(urls.length)
  })
})

export { sampleBrowserConfig, template, nestedTemplate }
