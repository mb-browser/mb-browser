import type { GeoLookupTemplate } from '@mb-browser/shared'
import { DEFAULT_GEO_LOCALE_MAP } from '@mb-browser/shared'

/**
 * geo 查询的内置兜底 provider（ADR-021）：
 * - 与配置模板并发执行，谁先返回合法的 IANA 时区就用谁；
 * - 多 provider 会看到节点出口 IP，属于明确的数据外发；
 * - 可用 MB_GEO_FALLBACK=off 关闭（此时只查配置模板）。
 */
const FALLBACK_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36'

function fallbackTemplate(input: {
  id: string
  name: string
  url: string
  fieldMap: GeoLookupTemplate['fieldMap']
  headers?: Record<string, string>
  successCodePath?: string | null
  successCodeValue?: string | null
}): GeoLookupTemplate {
  return {
    id: input.id,
    name: input.name,
    isDefault: false,
    url: input.url,
    method: 'GET',
    headers: input.headers ?? {},
    fieldMap: input.fieldMap,
    localeMap: DEFAULT_GEO_LOCALE_MAP,
    responseDataPath: null,
    successCodePath: input.successCodePath ?? null,
    successCodeValue: input.successCodeValue ?? null,
  }
}

export const DEFAULT_GEO_FALLBACK_TEMPLATES: GeoLookupTemplate[] = [
  fallbackTemplate({
    id: 'geo-fallback-ipinfo',
    name: 'ipinfo.io',
    url: 'https://ipinfo.io/json',
    fieldMap: { ip: 'ip', timezone: 'timezone', countryCode: 'country', city: 'city' },
  }),
  fallbackTemplate({
    id: 'geo-fallback-ipwho',
    name: 'ipwho.is',
    url: 'https://ipwho.is/',
    fieldMap: { ip: 'ip', timezone: 'timezone.id', countryCode: 'country_code', city: 'city' },
    successCodePath: 'success',
    successCodeValue: 'true',
  }),
  fallbackTemplate({
    id: 'geo-fallback-ipapi',
    name: 'ipapi.co',
    url: 'https://ipapi.co/json/',
    fieldMap: { ip: 'ip', timezone: 'timezone', countryCode: 'country_code', city: 'city' },
    headers: { 'User-Agent': FALLBACK_USER_AGENT },
  }),
  fallbackTemplate({
    id: 'geo-fallback-freeipapi',
    name: 'freeipapi.com',
    url: 'https://freeipapi.com/api/json',
    fieldMap: { ip: 'ipAddress', timezone: 'timeZone', countryCode: 'countryCode', city: 'cityName' },
    headers: { 'User-Agent': FALLBACK_USER_AGENT },
  }),
]

export function resolveGeoFallbackTemplates(env: NodeJS.ProcessEnv = process.env): GeoLookupTemplate[] {
  if (env.MB_GEO_FALLBACK === '0' || env.MB_GEO_FALLBACK?.toLowerCase() === 'off')
    return []
  return DEFAULT_GEO_FALLBACK_TEMPLATES
}