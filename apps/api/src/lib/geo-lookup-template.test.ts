import { describe, expect, it } from 'vitest'
import {
  normalizeGeoLookupFieldPath,
  parseGeoLookupResponse,
  parseFieldMapJson,
  parseLocaleMapJson,
} from './geo-lookup-template.js'

describe('geo-lookup-template', () => {
  const fieldMap = parseFieldMapJson(
    '{"ip":"ip","timezone":"timezone","countryCode":"country","city":"city"}',
  )
  const localeMap = parseLocaleMapJson('{"US":"en-US","JP":"ja-JP"}')

  it('parses ipinfo-shaped JSON with locale from country map', () => {
    const result = parseGeoLookupResponse(
      {
        ip: '203.0.113.10',
        timezone: 'America/New_York',
        country: 'US',
        city: 'New York',
      },
      fieldMap,
      localeMap,
    )
    expect(result.timezone).toBe('America/New_York')
    expect(result.locale).toBe('en-US')
    expect(result.countryCode).toBe('US')
  })

  it('supports a response data path', () => {
    const nested = parseGeoLookupResponse(
      {
        code: 200,
        message: 'success',
        data: {
          ip: '203.0.113.12',
          timezone: 'Asia/Hong_Kong',
          country: 'HK',
          city: 'Tung Chung',
          latitude: '22.28783',
          longitude: '113.94243',
        },
      },
      parseFieldMapJson(
        '{"ip":"ip","timezone":"timezone","countryCode":"country","latitude":"latitude","longitude":"longitude"}',
      ),
      localeMap,
      {
        responseDataPath: 'data',
        successCodePath: 'code',
        successCodeValue: '200',
      },
    )
    expect(nested.timezone).toBe('Asia/Hong_Kong')
    expect(nested.latitude).toBe('22.28783')
    expect(nested.longitude).toBe('113.94243')
  })

  it('strips response. prefix from field paths', () => {
    expect(normalizeGeoLookupFieldPath('response.data.latitude')).toBe('data.latitude')
  })

  it('supports nested dot paths without a response data path', () => {
    const nested = parseGeoLookupResponse(
      {
        code: 200,
        message: 'success',
        data: {
          ip: '203.0.113.12',
          timezone: 'Asia/Hong_Kong',
          country: 'HK',
          city: 'Tung Chung',
        },
      },
      parseFieldMapJson(
        '{"ip":"data.ip","timezone":"data.timezone","countryCode":"data.country","city":"data.city"}',
      ),
      { ...localeMap, HK: 'zh-HK' },
    )
    expect(nested.timezone).toBe('Asia/Hong_Kong')
    expect(nested.locale).toBe('zh-HK')
    expect(nested.countryCode).toBe('HK')
  })

  it('supports nested dot paths', () => {
    const nested = parseGeoLookupResponse(
      { loc: { lat: '40.7', lon: '-74.0' } },
      parseFieldMapJson('{"latitude":"loc.lat","longitude":"loc.lon"}'),
    )
    expect(nested.latitude).toBe('40.7')
    expect(nested.longitude).toBe('-74.0')
  })

  it('prefers explicit locale field over country map', () => {
    const result = parseGeoLookupResponse(
      { country: 'US', locale: 'en-CA' },
      parseFieldMapJson('{"countryCode":"country","locale":"locale"}'),
      localeMap,
    )
    expect(result.locale).toBe('en-CA')
  })
})
