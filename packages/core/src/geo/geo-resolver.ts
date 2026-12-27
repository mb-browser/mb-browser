import type { GeoLookupTemplate, ParsedGeoLookup, ResolvedLaunchProxy } from '@mb-browser/shared'
import { describeErrorChain, isValidIanaTimezone, parseGeoLookupResponse, summarizeErrorDetail } from '@mb-browser/shared'
import { DEFAULT_GEO_FALLBACK_TEMPLATES } from './fallback-templates.js'
import { GeoLookupError } from './geo-errors.js'
import { fetchThroughProxy, type ProxyFetchOptions } from './proxy-fetch.js'

export interface GeoResolverOptions extends ProxyFetchOptions {
  proxy?: ResolvedLaunchProxy | null
}

export interface GeoFallbackOptions extends GeoResolverOptions {
  /** 配置模板之外的兜底 provider；传 [] 可关闭。 */
  fallbackTemplates?: GeoLookupTemplate[]
}

export class GeoResolver {
  async lookup(
    template: GeoLookupTemplate,
    options: GeoResolverOptions = {},
  ): Promise<ParsedGeoLookup> {
    const method = template.method.toUpperCase()
    if (method !== 'GET')
      throw new Error(`Unsupported geo lookup method: ${template.method}`)

    const response = await fetchThroughProxy(template.url, options.proxy ?? null, {
      method,
      headers: template.headers,
      timeoutMs: options.timeoutMs ?? 30_000,
      connectTimeoutMs: options.connectTimeoutMs ?? 20_000,
      retries: options.retries ?? 1,
      retryDelayMs: options.retryDelayMs,
      fetchImpl: options.fetchImpl,
    })

    if (!response.ok)
      throw new Error(`Geo lookup failed: HTTP ${response.status}`)

    const payload = await response.json()
    return parseGeoLookupResponse(payload, template.fieldMap, template.localeMap, {
      responseDataPath: template.responseDataPath,
      successCodePath: template.successCodePath,
      successCodeValue: template.successCodeValue,
    })
  }

  /**
   * 多 provider 并发：先返回**合法 IANA 时区**的结果获胜。
   * 只有国家 / locale 的结果不算赢——否则浏览器会用宿主机时区配代理出口 IP；
   * 全部 provider 都没有合法时区时才退回这种结果（不带 timezone），由调用方决定能否用配置里的时区。
   * 单个 provider 失败不阻断其他 provider。
   */
  async lookupMany(
    templates: GeoLookupTemplate[],
    options: GeoResolverOptions = {},
  ): Promise<ParsedGeoLookup> {
    const unique = templates.filter(
      (template, index) => templates.findIndex(item => item.url === template.url) === index,
    )
    if (unique.length === 0)
      throw new GeoLookupError('Geo lookup failed: no providers', 'geo_lookup_failed')

    const failures: string[] = []
    // 按模板顺序存放「无合法时区但有国家 / locale」的结果，配置模板优先于内置兜底
    const partials: Array<ParsedGeoLookup | undefined> = []
    const attempts = unique.map(async (template, index) => {
      try {
        const result = await this.lookup(template, options)
        if (isValidIanaTimezone(result.timezone))
          return result
        const { timezone, ...rest } = result
        if (rest.countryCode || rest.locale)
          partials[index] = rest
        throw new Error(timezone
          ? `timezone is not an IANA name: ${summarizeErrorDetail(timezone, 40)}`
          : 'response has no timezone')
      }
      catch (error) {
        // 带上 cause：经代理失败时 undici 只说 `fetch failed`，CONNECT 502 / 连接重置等原因在 cause 里
        failures.push(`${template.name}: ${describeErrorChain(error)}`)
        throw error
      }
    })

    try {
      return await Promise.any(attempts)
    }
    catch {
      const partial = partials.find(item => item !== undefined)
      if (partial)
        return partial
      throw new GeoLookupError(`Geo lookup failed for all providers: ${failures.join('; ')}`, 'geo_lookup_failed')
    }
  }
}

export const defaultGeoResolver = new GeoResolver()

export async function resolveGeoLookup(
  template: GeoLookupTemplate,
  proxy: ResolvedLaunchProxy | null | undefined,
  options?: GeoResolverOptions,
): Promise<ParsedGeoLookup> {
  try {
    return await defaultGeoResolver.lookup(template, { ...options, proxy })
  }
  catch (error) {
    if (error instanceof GeoLookupError)
      throw error
    throw new GeoLookupError(describeErrorChain(error), 'geo_lookup_failed', { cause: error })
  }
}

/** 配置模板 + 内置 provider 并发；先到先用，全部失败才抛错。 */
export async function resolveGeoLookupWithFallback(
  template: GeoLookupTemplate,
  proxy: ResolvedLaunchProxy | null | undefined,
  options: GeoFallbackOptions = {},
): Promise<ParsedGeoLookup> {
  const { fallbackTemplates, ...lookupOptions } = options
  return defaultGeoResolver.lookupMany(
    [template, ...(fallbackTemplates ?? DEFAULT_GEO_FALLBACK_TEMPLATES)],
    { ...lookupOptions, proxy },
  )
}
