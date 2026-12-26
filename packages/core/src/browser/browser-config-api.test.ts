import { describe, expect, it, vi } from 'vitest'
import { createApiClient } from '../api/client.js'
import { resolveLaunchConfigFromApi } from './resolve-launch-config.js'
import type { BrowserConfigPublic } from '@mb-browser/shared'

describe('browser config API pipeline', () => {
  it('resolveLaunchConfigFromApi merges browser config and launch secrets', async () => {
    const browserConfig: BrowserConfigPublic = {
      browserId: 'browser-cli-1',
      userAgent: 'CLI Test UA',
      fingerprintSeed: 'seed-99',
      proxy: {
        server: 'http://proxy.example:8080',
        username: 'alice',
        bypass: null,
        hasPassword: true,
      },
      proxyProfile: null,
      geoMode: 'manual',
      timezone: 'Europe/Berlin',
      locale: 'de-DE',
      geoLookupTemplateId: null,
      geoResolvedAt: null,
      geoResolvedIp: null,
      humanize: true,
      viewport: { width: 1366, height: 768 },
      configVersion: 3,
      updatedAt: '2026-06-05T00:00:00.000Z',
    }

    const api = createApiClient({ baseUrl: 'http://test', token: 'token' })
    vi.spyOn(api, 'getBrowserConfig').mockResolvedValue(browserConfig)
    vi.spyOn(api, 'getBrowserLaunchSecrets').mockResolvedValue({
      browserId: 'browser-cli-1',
      proxyPassword: 'secret',
    })
    vi.spyOn(api, 'getBrowserProxyProfile').mockResolvedValue(null)
    vi.spyOn(api, 'getDefaultGeoLookupTemplate').mockResolvedValue({
      id: 'tpl-test',
      name: 'test',
      isDefault: true,
      url: 'https://ipinfo.io/json',
      method: 'GET',
      headers: {},
      fieldMap: { ip: 'ip' },
      localeMap: {},
    })

    const launchConfig = await resolveLaunchConfigFromApi({
      api,
      browserId: 'browser-cli-1',
    })

    expect(launchConfig.userAgent).toBe('CLI Test UA')
    expect(launchConfig.timezone).toBe('Europe/Berlin')
    expect(launchConfig.locale).toBe('de-DE')
    expect(launchConfig.proxy?.password).toBe('secret')
    expect(launchConfig.humanize).toBe(true)
    expect(launchConfig.viewport).toEqual({ width: 1366, height: 768 })
  })
})
