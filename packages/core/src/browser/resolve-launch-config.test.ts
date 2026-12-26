import { describe, expect, it, vi } from 'vitest'
import type { BrowserConfigPublic } from '@mb-browser/shared'
import { resolveAutoGeoForProxy, resolveLaunchConfig, resolveLaunchConfigFromApi } from './resolve-launch-config.js'
import { nestedTemplate, sampleBrowserConfig, template } from '../geo/geo-resolver.test.js'

describe('resolveLaunchConfig', () => {
  it('uses manual timezone and locale', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({
        geoMode: 'manual',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
      }),
    })

    expect(config.timezone).toBe('Asia/Tokyo')
    expect(config.locale).toBe('ja-JP')
    expect(config.geoip).toBeUndefined()
    expect(config.proxy?.server).toBe('http://proxy.example:8080')
    expect(config.proxyConfig).toContain('proxy.example')
  })

  it('enables CloakBrowser geoip mode', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({
        geoMode: 'cloakbrowser_geoip',
        timezone: 'UTC',
      }),
    })

    expect(config.geoip).toBe(true)
    expect(config.timezone).toBe('UTC')
  })

  it('resolves auto_lookup via injected geoLookup without network', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup' }),
      geoLookup: {
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        ip: '198.51.100.1',
      },
    })

    expect(config.timezone).toBe('America/Los_Angeles')
    expect(config.locale).toBe('en-US')
  })

  it('requires template when auto_lookup has no proxy and no cached geoLookup', async () => {
    await expect(resolveLaunchConfig({
      browserConfig: {
        ...sampleBrowserConfig({ geoMode: 'auto_lookup' }),
        proxy: { server: null, username: null, bypass: null, hasPassword: false },
      },
    })).rejects.toThrow('Geo lookup template required')
  })

  it('uses configured geo template when proxy is configured', async () => {
    const fetchImpl: typeof fetch = async (input, _init?) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      expect(url).toBe('https://geo.example.test/api')
      return new Response(JSON.stringify({
        code: 200,
        message: 'success',
        data: {
          ip: '203.0.113.12',
          country: 'HK',
          city: 'Tung Chung',
          timezone: 'Asia/Hong_Kong',
        },
      }), { status: 200 })
    }

    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup' }),
      template: nestedTemplate,
      proxyPassword: 'secret',
      fetchImpl,
    })

    expect(config.timezone).toBe('Asia/Hong_Kong')
    expect(config.locale).toBe('zh-HK')
  })

  it('includes proxy password in structured and legacy proxy fields', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'manual' }),
      proxyPassword: 'secret',
    })

    expect(config.proxy?.password).toBe('secret')
    expect(config.proxyConfig).toContain('secret')
    expect(config.humanize).toBe(true)
    expect(config.viewport).toEqual({ width: 1280, height: 720 })
  })

  it('returns null proxy when server is unset', async () => {
    const browserConfig: BrowserConfigPublic = {
      ...sampleBrowserConfig({ geoMode: 'manual' }),
      proxy: { server: null, username: null, bypass: null, hasPassword: false },
    }
    const config = await resolveLaunchConfig({ browserConfig })
    expect(config.proxy).toBeNull()
    expect(config.proxyConfig).toBeNull()
  })

  it('writes the looked-up countryCode onto the launch config', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup' }),
      geoLookup: {
        timezone: 'Asia/Hong_Kong',
        locale: 'zh-HK',
        countryCode: 'HK',
        ip: '203.0.113.12',
      },
    })

    expect(config.countryCode).toBe('HK')
    expect(config.geoLookupPending).toBeUndefined()
  })

  it('rejects auto_lookup when neither the lookup nor the config has a valid timezone', async () => {
    // 否则浏览器会用宿主机时区配代理出口 IP，指纹自相矛盾。
    await expect(resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup', timezone: null }),
      geoLookup: { ip: '203.0.113.12', locale: 'en-US' },
    })).rejects.toMatchObject({ code: 'geo_timezone_unavailable' })
  })

  it('falls back to the configured timezone when the lookup timezone is not IANA', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup', timezone: 'Asia/Tokyo' }),
      geoLookup: { timezone: 'Mars/Olympus', ip: '203.0.113.12' },
    })

    expect(config.timezone).toBe('Asia/Tokyo')
  })

  it('skips the geo request entirely when skipGeoLookup is set', async () => {
    const fetchImpl = vi.fn(() => {
      throw new Error('skipGeoLookup must not touch the network')
    }) as unknown as typeof fetch

    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup' }),
      template,
      skipGeoLookup: true,
      fetchImpl,
    })

    expect(config.geoLookupPending).toBe(true)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('manual mode never queries geo', async () => {
    // 离线节点唯一可用的 geo 模式，必须与任何网络调用无关。
    const fetchImpl = vi.fn(() => {
      throw new Error('manual mode must not query geo')
    }) as unknown as typeof fetch

    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'manual', timezone: 'Etc/UTC', locale: 'en-US' }),
      template,
      fetchImpl,
    })

    expect(config.timezone).toBe('Etc/UTC')
    expect(config.locale).toBe('en-US')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('cloakbrowser_geoip leaves timezone and locale to the kernel when unset', async () => {
    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'cloakbrowser_geoip', timezone: null, locale: null }),
    })

    expect(config.geoip).toBe(true)
    expect(config.timezone).toBeUndefined()
    expect(config.locale).toBeUndefined()
  })
})

describe('resolveLaunchConfig auto_lookup with mock fetch', () => {
  it('calls configured geo template through browser proxy', async () => {
    const fetchImpl: typeof fetch = async (input, _init?) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      expect(url).toBe('https://geo.example.test/api')
      return new Response(JSON.stringify({
        code: 200,
        message: 'success',
        data: {
          timezone: 'Europe/London',
          country: 'GB',
        },
      }), { status: 200 })
    }

    const lookupTemplate = {
      ...nestedTemplate,
      localeMap: { ...nestedTemplate.localeMap, GB: 'en-GB' },
    }

    const config = await resolveLaunchConfig({
      browserConfig: sampleBrowserConfig({ geoMode: 'auto_lookup' }),
      template: lookupTemplate,
      proxyPassword: 'secret',
      fetchImpl,
    })

    expect(config.timezone).toBe('Europe/London')
    expect(config.locale).toBe('en-GB')
  })

  it('calls configured template when proxy is not set', async () => {
    const fetchImpl: typeof fetch = async (input, _init?) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      expect(url).toBe('https://ipinfo.io/json')
      return new Response(JSON.stringify({
        timezone: 'Europe/London',
        country: 'GB',
      }), { status: 200 })
    }

    const lookupTemplate = {
      ...template,
      localeMap: { ...template.localeMap, GB: 'en-GB' },
    }

    const config = await resolveLaunchConfig({
      browserConfig: {
        ...sampleBrowserConfig({ geoMode: 'auto_lookup' }),
        proxy: { server: null, username: null, bypass: null, hasPassword: false },
      },
      template: lookupTemplate,
      fetchImpl,
    })

    expect(config.timezone).toBe('Europe/London')
    expect(config.locale).toBe('en-GB')
  })
})

describe('resolveLaunchConfigFromApi — ADR-021 代理档案', () => {
  function fakeApi(overrides: {
    browserConfig?: Partial<BrowserConfigPublic>
    proxyPassword?: string | null
    profile?: unknown
  } = {}) {
    return {
      getBrowserConfig: async () => sampleBrowserConfig(overrides.browserConfig),
      getBrowserLaunchSecrets: async () => ({
        browserId: 'browser-1',
        proxyPassword: overrides.proxyPassword ?? null,
      }),
      resolveGeoLookupTemplate: async () => template,
      getGeoLookupTemplate: async () => template,
      getBrowserProxyProfile: async () => overrides.profile ?? null,
    } as unknown as Parameters<typeof resolveLaunchConfigFromApi>[0]['api']
  }

  it('endpoint 档案覆盖 legacy 代理（含密码）', async () => {
    const config = await resolveLaunchConfigFromApi({
      api: fakeApi({
        browserConfig: { geoMode: 'manual' },
        profile: {
          id: 'p1',
          name: 'endpoint',
          kind: 'endpoint',
          config: {
            server: 'socks5://profile.example:1080',
            username: 'profile-user',
            password: 'profile-pass',
            bypass: '.local',
          },
        },
      }),
      browserId: 'browser-1',
    })

    expect(config.proxy).toEqual({
      server: 'socks5://profile.example:1080',
      username: 'profile-user',
      password: 'profile-pass',
      bypass: '.local',
    })
    expect(config.proxyConfig).toContain('profile.example')
    expect(config.proxyConfig).not.toContain('proxy.example')
  })

  it('core 档案跳过 geo 探测并标记 pending，忽略 legacy 代理', async () => {
    const fetchImpl = (() => {
      throw new Error('geo lookup must not run before the local core is ready')
    }) as unknown as typeof fetch

    const config = await resolveLaunchConfigFromApi({
      api: fakeApi({
        browserConfig: { geoMode: 'auto_lookup' },
        profile: {
          id: 'p2',
          name: 'core',
          kind: 'core',
          config: { protocol: 'vless', link: 'vless://uuid@example.com:443' },
        },
      }),
      browserId: 'browser-1',
      fetchImpl,
    })

    expect(config.geoLookupPending).toBe(true)
    expect(config.proxy).toBeNull()
    expect(config.proxyConfig).toBeNull()
  })

  it('resolveAutoGeoForProxy 用传入代理解析时区/locale', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({
      ip: '203.0.113.10',
      timezone: 'America/New_York',
      country: 'US',
    }), { status: 200 })

    const geo = await resolveAutoGeoForProxy({
      api: fakeApi(),
      browserId: 'browser-1',
      proxy: { server: 'http://127.0.0.1:54321' },
      fetchImpl,
      fallbackTemplates: [],
    })

    expect(geo.timezone).toBe('America/New_York')
    expect(geo.locale).toBe('en-US')
    expect(geo.countryCode).toBe('US')
  })

  it('resolveAutoGeoForProxy 在主模板失败时使用兜底 provider', async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('ipinfo.io'))
        return new Response('fail', { status: 502 })
      return new Response(JSON.stringify({
        ip: '203.0.113.20',
        timezone: 'Europe/Berlin',
        country: 'DE',
      }), { status: 200 })
    }

    const geo = await resolveAutoGeoForProxy({
      api: fakeApi(),
      browserId: 'browser-1',
      proxy: { server: 'http://127.0.0.1:54321' },
      fetchImpl,
      fallbackTemplates: [{
        ...template,
        id: 'tpl-fallback',
        name: 'fallback',
        url: 'https://geo-fallback.example.test/json',
        localeMap: { ...template.localeMap, DE: 'de-DE' },
      }],
    })

    expect(geo.timezone).toBe('Europe/Berlin')
    expect(geo.locale).toBe('de-DE')
  })
})
