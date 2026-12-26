/** geo 查询用的 ISO 国家码 → BCP 47 locale（模板共用）。 */
export const DEFAULT_GEO_LOCALE_MAP: Record<string, string> = {
  US: 'en-US',
  GB: 'en-GB',
  DE: 'de-DE',
  FR: 'fr-FR',
  JP: 'ja-JP',
  CN: 'zh-CN',
  KR: 'ko-KR',
  TW: 'zh-TW',
  HK: 'zh-HK',
  SG: 'en-SG',
  AU: 'en-AU',
  CA: 'en-CA',
  IN: 'en-IN',
  BR: 'pt-BR',
  MX: 'es-MX',
  NL: 'nl-NL',
  SE: 'sv-SE',
  NO: 'nb-NO',
  DK: 'da-DK',
  FI: 'fi-FI',
  IT: 'it-IT',
  ES: 'es-ES',
  RU: 'ru-RU',
  PL: 'pl-PL',
  TR: 'tr-TR',
  TH: 'th-TH',
  VN: 'vi-VN',
  ID: 'id-ID',
  MY: 'ms-MY',
  PH: 'en-PH',
}

export interface GeoLookupFieldMap {
  ip?: string
  timezone?: string
  countryCode?: string
  city?: string
  latitude?: string
  longitude?: string
  locale?: string
}

export interface ParsedGeoLookup {
  ip?: string
  timezone?: string
  locale?: string
  countryCode?: string
  city?: string
  latitude?: string
  longitude?: string
}

function readPath(value: unknown, path: string): unknown {
  if (!path)
    return undefined
  const parts = path.split('.')
  let current: unknown = value
  for (const part of parts) {
    if (current == null || typeof current !== 'object')
      return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function readString(value: unknown, path: string | undefined): string | undefined {
  if (!path)
    return undefined
  const raw = readPath(value, path)
  if (raw == null)
    return undefined
  if (typeof raw === 'string')
    return raw.trim() || undefined
  if (typeof raw === 'number' && Number.isFinite(raw))
    return String(raw)
  return undefined
}

export function parseFieldMapJson(raw: string): GeoLookupFieldMap {
  return JSON.parse(raw) as GeoLookupFieldMap
}

export function parseLocaleMapJson(raw: string | null | undefined): Record<string, string> {
  if (!raw)
    return {}
  return JSON.parse(raw) as Record<string, string>
}

/** 去掉 dot path 中可选的 HTTP 客户端前缀（`response.data.ip` → `data.ip`）。 */
export function normalizeGeoLookupFieldPath(path: string | undefined): string | undefined {
  if (!path)
    return undefined
  const trimmed = path.trim()
  if (!trimmed)
    return undefined
  return trimmed.replace(/^response\./i, '')
}

function normalizeFieldMap(fieldMap: GeoLookupFieldMap): GeoLookupFieldMap {
  return {
    ip: normalizeGeoLookupFieldPath(fieldMap.ip),
    timezone: normalizeGeoLookupFieldPath(fieldMap.timezone),
    countryCode: normalizeGeoLookupFieldPath(fieldMap.countryCode),
    city: normalizeGeoLookupFieldPath(fieldMap.city),
    latitude: normalizeGeoLookupFieldPath(fieldMap.latitude),
    longitude: normalizeGeoLookupFieldPath(fieldMap.longitude),
    locale: normalizeGeoLookupFieldPath(fieldMap.locale),
  }
}

export function assertGeoLookupSuccessCode(
  payload: unknown,
  successCodePath: string | null | undefined,
  successCodeValue: string | null | undefined,
): void {
  if (!successCodePath?.trim() || successCodeValue == null || successCodeValue === '')
    return

  const actual = readPath(payload, normalizeGeoLookupFieldPath(successCodePath.trim())!)
  const expected = String(successCodeValue).trim()
  const actualText = actual == null ? '' : String(actual).trim()
  if (actualText !== expected) {
    const message = readString(payload, 'message')
    throw new Error(
      `Geo lookup failed: ${message ?? `expected ${successCodePath}=${expected}, got ${actualText || 'empty'}`}`,
    )
  }
}

export function unwrapGeoLookupPayload(
  payload: unknown,
  responseDataPath: string | null | undefined,
): unknown {
  const path = normalizeGeoLookupFieldPath(responseDataPath?.trim())
  if (!path)
    return payload
  const unwrapped = readPath(payload, path)
  if (unwrapped == null)
    throw new Error(`Geo lookup failed: missing response node at ${path}`)
  return unwrapped
}

export function parseGeoLookupResponse(
  payload: unknown,
  fieldMap: GeoLookupFieldMap,
  localeMap: Record<string, string> = {},
  options: {
    responseDataPath?: string | null
    successCodePath?: string | null
    successCodeValue?: string | null
  } = {},
): ParsedGeoLookup {
  assertGeoLookupSuccessCode(payload, options.successCodePath, options.successCodeValue)
  const root = unwrapGeoLookupPayload(payload, options.responseDataPath)
  const paths = normalizeFieldMap(fieldMap)

  const countryCode = readString(root, paths.countryCode)
  const explicitLocale = readString(root, paths.locale)
  const mappedLocale = countryCode ? localeMap[countryCode.toUpperCase()] : undefined

  return {
    ip: readString(root, paths.ip),
    timezone: readString(root, paths.timezone),
    countryCode,
    city: readString(root, paths.city),
    latitude: readString(root, paths.latitude),
    longitude: readString(root, paths.longitude),
    locale: explicitLocale ?? mappedLocale,
  }
}
