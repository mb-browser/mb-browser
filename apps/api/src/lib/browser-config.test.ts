import { describe, expect, it } from 'vitest'
import {
  computeChangedFields,
  redactBrowserConfigForAudit,
  rowToBrowserConfigPublic,
  type BrowserConfigRow,
} from './browser-config.js'
import { encryptSecret } from './secret-crypto.js'

function sampleRow(overrides: Partial<BrowserConfigRow> = {}): BrowserConfigRow {
  return {
    id: 'browser-1',
    user_agent: 'Mozilla/5.0',
    proxy_server: 'http://proxy.example:8080',
    proxy_username: 'user',
    proxy_password_enc: 'enc:v1:abc',
    proxy_bypass: '.local',
    proxy_profile_id: null,
    fingerprint_seed: 'seed-1',
    geo_mode: 'auto_lookup',
    timezone: null,
    locale: null,
    geo_lookup_template_id: 'tpl-ipinfo-default',
    geo_resolved_at: null,
    geo_resolved_ip: null,
    humanize: 0,
    viewport_json: null,
    config_version: 1,
    updated_at: '2026-06-05T00:00:00.000Z',
    ...overrides,
  }
}

describe('browser-config helpers', () => {
  it('maps browser row to public config without exposing password', () => {
    const pub = rowToBrowserConfigPublic(sampleRow())
    expect(pub.proxy.hasPassword).toBe(true)
    expect(pub.proxy.server).toBe('http://proxy.example:8080')
    expect(JSON.stringify(pub)).not.toContain('enc:v1:')
  })

  it('redacts config for audit storage', () => {
    const pub = rowToBrowserConfigPublic(sampleRow())
    const redacted = redactBrowserConfigForAudit(pub)
    expect(redacted.proxy).toEqual({
      server: 'http://proxy.example:8080',
      username: 'user',
      bypass: '.local',
      hasPassword: true,
    })
    expect(redacted).not.toHaveProperty('password')
  })

  it('computes changed top-level fields', () => {
    const before = redactBrowserConfigForAudit(rowToBrowserConfigPublic(sampleRow()))
    const after = redactBrowserConfigForAudit(rowToBrowserConfigPublic(sampleRow({
      geo_mode: 'manual',
      timezone: 'America/New_York',
    })))
    const changed = computeChangedFields(before, after)
    expect(changed).toContain('geoMode')
    expect(changed).toContain('timezone')
  })
})

describe('browser-config encryption', () => {
  it('encrypts proxy password for storage', async () => {
    const key = 'test-encryption-key-32chars-min!!'
    const encrypted = await encryptSecret('proxy-pass', key)
    expect(encrypted.startsWith('enc:v1:')).toBe(true)
    expect(encrypted).not.toContain('proxy-pass')
  })
})
