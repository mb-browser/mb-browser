import { describe, expect, it } from 'vitest'
import { isAllowedOAuthStartUrl } from './oauth-external.js'

const API = 'https://api.example.test'
const START = '/api/auth/oauth/github/start?client=desktop&state=s'

describe('isAllowedOAuthStartUrl', () => {
  it('allows the start URL on the configured API origin', () => {
    expect(isAllowedOAuthStartUrl(`${API}${START}`, API)).toBe(true)
    expect(isAllowedOAuthStartUrl(`${API}${START}`, `${API}/`)).toBe(true)
    expect(isAllowedOAuthStartUrl(`http://127.0.0.1:8787${START}`, 'http://127.0.0.1:8787')).toBe(true)
    expect(isAllowedOAuthStartUrl(`${API}/prefix${START}`, `${API}/prefix`)).toBe(true)
  })

  it('rejects other origins, protocols, paths and userinfo', () => {
    expect(isAllowedOAuthStartUrl(`https://evil.example.test${START}`, API)).toBe(false)
    expect(isAllowedOAuthStartUrl(`http://api.example.test${START}`, API)).toBe(false)
    expect(isAllowedOAuthStartUrl('file:///etc/passwd', API)).toBe(false)
    expect(isAllowedOAuthStartUrl(`${API}/api/browsers`, API)).toBe(false)
    expect(isAllowedOAuthStartUrl(`https://user:pw@api.example.test${START}`, API)).toBe(false)
    expect(isAllowedOAuthStartUrl('not a url', API)).toBe(false)
  })
})
