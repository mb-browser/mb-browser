import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  markChromiumExitNormal,
  prepareChromiumSessionPrefs,
  resolveSearchRegion,
} from './session-boot.js'

describe('session-boot prefs', () => {
  it('resolves mainland CN to baidu region', () => {
    expect(resolveSearchRegion({ countryCode: 'CN' })).toBe('cn')
    expect(resolveSearchRegion({ timezone: 'Asia/Shanghai' })).toBe('cn')
    expect(resolveSearchRegion({ locale: 'zh-CN' })).toBe('cn')
    expect(resolveSearchRegion({ countryCode: 'HK' })).toBe('global')
    expect(resolveSearchRegion({ timezone: 'Asia/Hong_Kong' })).toBe('global')
    expect(resolveSearchRegion({ countryCode: 'US' })).toBe('global')
  })

  it('marks Chromium Preferences exit_type Normal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-exit-normal-'))
    const prefsPath = join(dir, 'Default', 'Preferences')
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(prefsPath, JSON.stringify({
      profile: { exit_type: 'Crashed' },
    }), 'utf8')

    await markChromiumExitNormal(dir)

    const prefs = JSON.parse(await readFile(prefsPath, 'utf8')) as {
      profile: { exit_type: string, exited_cleanly: boolean }
    }
    expect(prefs.profile.exit_type).toBe('Normal')
    expect(prefs.profile.exited_cleanly).toBe(true)
    await rm(dir, { recursive: true, force: true })
  })

  it('prepares restore prefs and Google search for global region', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-boot-'))
    await prepareChromiumSessionPrefs(dir, {
      countryCode: 'US',
      detectEgressCountry: false,
    })

    const prefs = JSON.parse(
      await readFile(join(dir, 'Default', 'Preferences'), 'utf8'),
    ) as {
      profile: { exit_type: string, exited_cleanly: boolean }
      session: { restore_on_startup: number }
      default_search_provider: { enabled: boolean }
      default_search_provider_data: {
        template_url_data: { short_name: string, keyword: string, url: string }
      }
    }

    expect(prefs.profile.exit_type).toBe('Normal')
    expect(prefs.session.restore_on_startup).toBe(1)
    expect(prefs.default_search_provider.enabled).toBe(true)
    expect(prefs.default_search_provider_data.template_url_data.keyword).toBe('mb-google')
    expect(prefs.default_search_provider_data.template_url_data.url).toContain('{searchTerms}')
    await rm(dir, { recursive: true, force: true })
  })

  it('uses Baidu when country is CN and can switch managed engines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-boot-cn-'))
    await prepareChromiumSessionPrefs(dir, {
      countryCode: 'US',
      detectEgressCountry: false,
    })
    await prepareChromiumSessionPrefs(dir, {
      countryCode: 'CN',
      detectEgressCountry: false,
    })

    const prefs = JSON.parse(
      await readFile(join(dir, 'Default', 'Preferences'), 'utf8'),
    ) as {
      default_search_provider_data: {
        template_url_data: { short_name: string, keyword: string, url: string }
      }
    }
    expect(prefs.default_search_provider_data.template_url_data.keyword).toBe('mb-baidu')
    expect(prefs.default_search_provider_data.template_url_data.short_name).toBe('百度')
    expect(prefs.default_search_provider_data.template_url_data.url).toContain('baidu.com')
    await rm(dir, { recursive: true, force: true })
  })

  it('does not overwrite a user custom search provider', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-session-boot-keep-'))
    await prepareChromiumSessionPrefs(dir, {
      countryCode: 'US',
      detectEgressCountry: false,
    })
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), JSON.stringify({
      default_search_provider_data: {
        template_url_data: {
          short_name: 'DuckDuckGo',
          keyword: 'duckduckgo.com',
          url: 'https://duckduckgo.com/?q={searchTerms}',
        },
      },
    }), 'utf8')

    await prepareChromiumSessionPrefs(dir, {
      countryCode: 'CN',
      detectEgressCountry: false,
    })

    const prefs = JSON.parse(
      await readFile(join(dir, 'Default', 'Preferences'), 'utf8'),
    ) as {
      default_search_provider_data: {
        template_url_data: { short_name: string }
      }
    }
    expect(prefs.default_search_provider_data.template_url_data.short_name).toBe('DuckDuckGo')
    await rm(dir, { recursive: true, force: true })
  })
})
