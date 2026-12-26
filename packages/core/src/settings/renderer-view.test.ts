import { describe, expect, it } from 'vitest'
import { pickRendererSettingsUpdate, toRendererSettings } from './renderer-view.js'

describe('renderer settings view', () => {
  it('never exposes tokens to the renderer', () => {
    const view = toRendererSettings({
      apiBaseUrl: 'https://api.example',
      machineId: 'm',
      accessToken: 'secret-access',
      refreshToken: 'secret-refresh',
      accessTokenExpiresAt: 123,
      username: 'alice',
      locale: 'en',
    })
    expect(JSON.stringify(view)).not.toContain('secret')
    expect(view).not.toHaveProperty('accessToken')
    expect(view).not.toHaveProperty('refreshToken')
    expect(view).not.toHaveProperty('accessTokenExpiresAt')
    expect(view).toMatchObject({ apiBaseUrl: 'https://api.example', username: 'alice', locale: 'en', loggedIn: true })
  })

  it('loggedIn is false without a refresh token', () => {
    expect(toRendererSettings({ apiBaseUrl: 'x', machineId: 'm' }).loggedIn).toBe(false)
  })

  it('update whitelist drops tokens, apiBaseUrl, machineId and unknown keys', () => {
    expect(pickRendererSettingsUpdate({
      locale: 'zh',
      localeSource: 'user',
      launchAtLogin: true,
      diagnosticsUpload: false,
      accessToken: 'x',
      refreshToken: 'y',
      apiBaseUrl: 'https://evil',
      machineId: 'z',
      evil: 1,
    } as Record<string, unknown>)).toEqual({
      locale: 'zh',
      localeSource: 'user',
      launchAtLogin: true,
      diagnosticsUpload: false,
    })
  })

  it('update whitelist validates value types', () => {
    expect(pickRendererSettingsUpdate({ locale: 'fr', launchAtLogin: 'yes', localeSource: 'hacker' } as Record<string, unknown>)).toEqual({})
    expect(pickRendererSettingsUpdate(null as unknown as Record<string, unknown>)).toEqual({})
  })
})
