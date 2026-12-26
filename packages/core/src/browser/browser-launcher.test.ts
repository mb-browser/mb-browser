import { describe, expect, it } from 'vitest'
import { buildCloakBrowserLaunchFields, buildLaunchArgs, resolveLaunchProxy } from './browser-launcher.js'

describe('browser-launcher helpers', () => {
  it('injects extension flags only when dirs are provided', () => {
    expect(buildLaunchArgs({})).not.toContainEqual(expect.stringMatching(/extensions-except|load-extension/))
    expect(buildLaunchArgs({ extensionDirs: [] })).not.toContainEqual(expect.stringMatching(/load-extension/))

    const args = buildLaunchArgs({ extensionDirs: ['/cache/aaa', '/cache/bbb'] })
    expect(args).toContain('--disable-extensions-except=/cache/aaa,/cache/bbb')
    expect(args).toContain('--load-extension=/cache/aaa,/cache/bbb')
  })

  it('applies locale to Chromium language flags', () => {
    expect(buildLaunchArgs({})).not.toContainEqual(expect.stringMatching(/--(?:accept-)?lang=/))

    const args = buildLaunchArgs({ locale: 'en-US' })
    expect(args).toContain('--lang=en-US')
    expect(args).toContain('--accept-lang=en-US')
  })

  it('blocks non-proxied WebRTC only when a proxy is configured', () => {
    expect(buildLaunchArgs({})).not.toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
    expect(buildLaunchArgs({ proxy: { server: 'http://127.0.0.1:1234' } }))
      .toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
  })
  it('prefers structured proxy over legacy proxyConfig', () => {
    const proxy = resolveLaunchProxy({
      proxy: {
        server: 'http://proxy.example:8080',
        username: 'alice',
        password: 'secret',
        bypass: '.local',
      },
      proxyConfig: 'http://legacy.example:9090',
    })

    expect(proxy).toEqual({
      server: 'http://proxy.example:8080',
      username: 'alice',
      password: 'secret',
      bypass: '.local',
    })
  })

  it('falls back to legacy proxyConfig string', () => {
    expect(resolveLaunchProxy({
      proxyConfig: 'socks5://127.0.0.1:1080',
    })).toBe('socks5://127.0.0.1:1080')
  })

  it('adds http scheme when proxy server omits protocol', () => {
    expect(resolveLaunchProxy({
      proxy: { server: 'proxy.example:8080' },
    })).toEqual({ server: 'http://proxy.example:8080' })
  })

  it('maps launch config fields for CloakBrowser', () => {
    const fields = buildCloakBrowserLaunchFields({
      userAgent: 'Mozilla/5.0',
      fingerprintSeed: 'seed',
      proxy: { server: 'http://proxy.example:8080', username: 'user' },
      timezone: 'America/New_York',
      locale: 'en-US',
      geoip: true,
      humanize: true,
      viewport: { width: 1440, height: 900 },
    })

    expect(fields).toEqual({
      userAgent: 'Mozilla/5.0',
      proxy: { server: 'http://proxy.example:8080', username: 'user' },
      timezone: 'America/New_York',
      locale: 'en-US',
      geoip: true,
      humanize: true,
      viewport: { width: 1440, height: 900 },
    })
  })
})
