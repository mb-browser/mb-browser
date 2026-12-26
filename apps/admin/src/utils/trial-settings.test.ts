import type { TrialSettings } from '@mb-browser/shared'
import { describe, expect, it } from 'vitest'
import zhMbbrowser from '@/locales/mbbrowser/zh'
import { axiosErrorInfo } from './api-error'
import { findInvalidTrialField, MIB, trialFormToInput, trialSettingsToForm } from './trial-settings'
import { trialState, userStatusTagType } from './user-trial'
import { OAUTH_KNOWN_ERROR_CODES } from './oauth-flow'

const settings: TrialSettings = {
  maxBrowsers: 2,
  maxStorageBytes: 200 * MIB,
  durationDays: 7,
  allowPackageExport: false,
  allowProxyProfiles: false,
  maxPending: 50,
  minGithubAccountAgeDays: 0,
}

describe('trial settings form', () => {
  it('round-trips through MiB', () => {
    const form = trialSettingsToForm(settings)
    expect(form.maxStorageMiB).toBe(200)
    expect(trialFormToInput(form, settings)).toEqual(settings)
  })

  it('keeps the original byte count when the MiB value is unchanged', () => {
    const odd = { ...settings, maxStorageBytes: 200 * MIB + 123 }
    expect(trialFormToInput(trialSettingsToForm(odd), odd).maxStorageBytes).toBe(200 * MIB + 123)
    expect(trialFormToInput({ ...trialSettingsToForm(odd), maxStorageMiB: 300 }, odd).maxStorageBytes).toBe(300 * MIB)
  })

  it('flags out-of-range or fractional values with the API ranges', () => {
    const form = trialSettingsToForm(settings)
    expect(findInvalidTrialField(form)).toBeNull()
    expect(findInvalidTrialField({ ...form, durationDays: 0 })).toBe('durationDays')
    expect(findInvalidTrialField({ ...form, maxBrowsers: 1001 })).toBe('maxBrowsers')
    expect(findInvalidTrialField({ ...form, maxPending: 1.5 })).toBe('maxPending')
    expect(findInvalidTrialField({ ...form, minGithubAccountAgeDays: -1 })).toBe('minGithubAccountAgeDays')
    expect(findInvalidTrialField({ ...form, maxStorageMiB: 1024 * 1024 + 1 })).toBe('maxStorageMiB')
  })
})

describe('user trial helpers', () => {
  const now = Date.parse('2026-12-26T00:00:00Z')

  it('classifies trial expiry like the server', () => {
    expect(trialState(null, now)).toBe('none')
    expect(trialState('2026-12-27T00:00:00Z', now)).toBe('active')
    expect(trialState('2026-12-26T00:00:00Z', now)).toBe('expired')
    expect(trialState('not-a-date', now)).toBe('expired')
  })

  it('gives pending its own tag colour', () => {
    expect(userStatusTagType('active')).toBe('success')
    expect(userStatusTagType('pending')).toBe('primary')
    expect(userStatusTagType('disabled')).toBe('warning')
  })
})

describe('axiosErrorInfo', () => {
  it('reads status and code from axios errors', () => {
    expect(axiosErrorInfo({ isAxiosError: true, response: { status: 409, data: { code: 'oauth_unlink_forbidden' } } }))
      .toEqual({ status: 409, code: 'oauth_unlink_forbidden' })
    expect(axiosErrorInfo({ isAxiosError: true })).toEqual({ network: true })
    expect(axiosErrorInfo(new Error('x'))).toBeNull()
  })
})

describe('OAuth error catalogue', () => {
  it('has a zh message for every code the admin maps specially', () => {
    const codes = zhMbbrowser.mbbrowser.errors.codes as Record<string, string>
    for (const code of OAUTH_KNOWN_ERROR_CODES)
      expect(codes[code], code).toBeTruthy()
  })
})
