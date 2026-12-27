import type {
  GeoLookupTemplate,
  ParsedGeoLookup,
  BrowserConfigPublic,
  BrowserLaunchConfig,
  BrowserLaunchSecrets,
  ProxyEndpointProfileConfig,
  ResolvedLaunchProxy,
} from '@mb-browser/shared'
import { isValidIanaTimezone } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import { GeoLookupError } from '../geo/geo-errors.js'
import { resolveGeoLookup, resolveGeoLookupWithFallback } from '../geo/geo-resolver.js'
import { resolveGeoFallbackTemplates } from '../geo/fallback-templates.js'

export interface ResolveLaunchConfigInput {
  browserConfig: BrowserConfigPublic
  proxyPassword?: string | null
  template?: GeoLookupTemplate | null
  /** 跳过网络查询并直接使用该结果（测试 / 缓存）。 */
  geoLookup?: ParsedGeoLookup | null
  /** ADR-021：配置模板之外的内置兜底 provider；不传则单模板。 */
  fallbackTemplates?: GeoLookupTemplate[]
  /** ADR-021：core 档案的 local 端口尚未就绪，先跳过 geo（由 controller 在内核启动后补）。 */
  skipGeoLookup?: boolean
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}

function buildProxy(
  browserConfig: BrowserConfigPublic,
  proxyPassword?: string | null,
): ResolvedLaunchProxy | null {
  const server = browserConfig.proxy.server
  if (!server)
    return null

  const proxy: ResolvedLaunchProxy = { server }
  if (browserConfig.proxy.username)
    proxy.username = browserConfig.proxy.username
  if (proxyPassword)
    proxy.password = proxyPassword
  if (browserConfig.proxy.bypass)
    proxy.bypass = browserConfig.proxy.bypass
  return proxy
}

function legacyProxyConfig(proxy: ResolvedLaunchProxy | null): string | null {
  if (!proxy)
    return null
  try {
    const url = new URL(proxy.server.includes('://') ? proxy.server : `http://${proxy.server}`)
    if (proxy.username)
      url.username = proxy.username
    if (proxy.password)
      url.password = proxy.password
    return url.toString()
  }
  catch {
    return proxy.server
  }
}

/**
 * auto_lookup 必须落到一个合法的 IANA 时区（查询结果优先，其次 Browser 配置）。
 * 两边都没有就中止启动——否则浏览器会用宿主机时区配代理出口 IP。
 */
function requireAutoLookupTimezone(
  lookup: ParsedGeoLookup,
  browserConfig: Pick<BrowserConfigPublic, 'timezone'>,
): string {
  const timezone = [lookup.timezone, browserConfig.timezone].find(isValidIanaTimezone)
  if (!timezone) {
    throw new GeoLookupError(
      'Geo lookup returned no valid IANA timezone and the browser config has none',
      'geo_timezone_unavailable',
    )
  }
  return timezone
}

export async function resolveLaunchConfig(
  input: ResolveLaunchConfigInput,
): Promise<BrowserLaunchConfig> {
  const { browserConfig } = input
  const proxy = buildProxy(browserConfig, input.proxyPassword)

  const base: BrowserLaunchConfig = {
    userAgent: browserConfig.userAgent,
    fingerprintSeed: browserConfig.fingerprintSeed,
    humanize: browserConfig.humanize,
    viewport: browserConfig.viewport,
    proxy,
    proxyConfig: legacyProxyConfig(proxy),
  }

  switch (browserConfig.geoMode) {
    case 'manual':
      return {
        ...base,
        timezone: browserConfig.timezone,
        locale: browserConfig.locale,
      }

    case 'cloakbrowser_geoip':
      return {
        ...base,
        geoip: true,
        timezone: browserConfig.timezone ?? undefined,
        locale: browserConfig.locale ?? undefined,
      }

    case 'auto_lookup': {
      if (input.skipGeoLookup) {
        return {
          ...base,
          timezone: browserConfig.timezone,
          locale: browserConfig.locale,
          geoLookupPending: true,
        }
      }
      let lookup = input.geoLookup ?? null
      if (!lookup) {
        const template = input.template
        if (!template)
          throw new Error('Geo lookup template required for auto_lookup mode')
        lookup = input.fallbackTemplates
          ? await resolveGeoLookupWithFallback(template, proxy, {
              fetchImpl: input.fetchImpl,
              timeoutMs: input.timeoutMs,
              fallbackTemplates: input.fallbackTemplates,
            })
          : await resolveGeoLookup(template, proxy, {
              fetchImpl: input.fetchImpl,
              timeoutMs: input.timeoutMs,
            })
      }

      return {
        ...base,
        timezone: requireAutoLookupTimezone(lookup, browserConfig),
        locale: lookup.locale ?? browserConfig.locale,
        countryCode: lookup.countryCode ?? null,
      }
    }

    default:
      return base
  }
}

export interface ResolveLaunchConfigFromApiOptions {
  api: ApiClient
  browserId: string
  /** 覆盖内置 geo 兜底 provider；传 [] 可关闭并发兜底。 */
  fallbackTemplates?: GeoLookupTemplate[]
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}

export async function resolveLaunchConfigFromApi(
  options: ResolveLaunchConfigFromApiOptions,
): Promise<BrowserLaunchConfig> {
  const [browserConfigRaw, secrets, template, boundProfile] = await Promise.all([
    options.api.getBrowserConfig(options.browserId),
    options.api.getBrowserLaunchSecrets(options.browserId),
    options.api.resolveGeoLookupTemplate(null),
    // ADR-021：绑定档案优先；旧服务端 404 → null（兼容）
    options.api.getBrowserProxyProfile(options.browserId),
  ])

  // endpoint 档案：代理与 geo 查询都必须走它（否则会用 legacy/直连，泄漏真实 IP）
  let browserConfig = browserConfigRaw
  let proxyPassword = secrets.proxyPassword
  let skipGeoLookup = false
  if (boundProfile?.kind === 'endpoint') {
    const endpoint = boundProfile.config as ProxyEndpointProfileConfig
    browserConfig = {
      ...browserConfigRaw,
      proxy: {
        server: endpoint.server,
        username: endpoint.username ?? null,
        bypass: endpoint.bypass ?? null,
        hasPassword: Boolean(endpoint.password),
      },
    }
    proxyPassword = endpoint.password ?? null
  }
  else if (boundProfile?.kind === 'core') {
    // core 档案：legacy proxy 必须完全忽略；geo 等本地内核端口就绪后再查
    browserConfig = {
      ...browserConfigRaw,
      proxy: { server: null, username: null, bypass: null, hasPassword: false },
    }
    proxyPassword = null
    skipGeoLookup = true
  }

  const resolvedTemplate = browserConfig.geoLookupTemplateId
    ? await options.api.getGeoLookupTemplate(browserConfig.geoLookupTemplateId)
    : template

  return resolveLaunchConfig({
    browserConfig,
    proxyPassword,
    template: resolvedTemplate,
    skipGeoLookup,
    fallbackTemplates: options.fallbackTemplates ?? resolveGeoFallbackTemplates(),
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  })
}

export interface ResolveAutoGeoForProxyOptions {
  api: ApiClient
  browserId: string
  /** 必须是最终生效的代理（core 档案 = 本地内核端口）。 */
  proxy: ResolvedLaunchProxy | null
  /** 覆盖内置 geo 兜底 provider；传 [] 可关闭并发兜底。 */
  fallbackTemplates?: GeoLookupTemplate[]
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}

/** Browser 配置里指定的 geo 模板；没指定时用服务端默认模板。 */
export async function resolveBrowserGeoTemplate(
  api: ApiClient,
  browserId: string,
): Promise<{ browserConfig: Awaited<ReturnType<ApiClient['getBrowserConfig']>>, template: GeoLookupTemplate }> {
  const browserConfig = await api.getBrowserConfig(browserId)
  const template = browserConfig.geoLookupTemplateId
    ? await api.getGeoLookupTemplate(browserConfig.geoLookupTemplateId)
    : await api.resolveGeoLookupTemplate(null)
  return { browserConfig, template }
}

/**
 * ADR-021：用最终生效的代理重新解析 auto_lookup 的时区/locale。
 * 失败即抛错（调用方据此中止启动，避免用错误地理指纹直连）。
 */
export async function resolveAutoGeoForProxy(
  options: ResolveAutoGeoForProxyOptions,
): Promise<{ timezone?: string, locale?: string, countryCode: string | null }> {
  const { browserConfig, template } = await resolveBrowserGeoTemplate(options.api, options.browserId)
  const lookup = await resolveGeoLookupWithFallback(template, options.proxy, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    fallbackTemplates: options.fallbackTemplates ?? resolveGeoFallbackTemplates(),
  })
  return {
    timezone: requireAutoLookupTimezone(lookup, browserConfig),
    locale: lookup.locale ?? browserConfig.locale ?? undefined,
    countryCode: lookup.countryCode ?? null,
  }
}

export type { BrowserLaunchSecrets }
