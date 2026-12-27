import { describe, expect, it } from 'vitest'
import { checkServerUrl, isLocalNetworkHost, sameServerUrl } from './server-url.js'

describe('checkServerUrl', () => {
  it.each([
    ['https://mb.example.com/', 'https://mb.example.com', false],
    ['mb.example.com', 'https://mb.example.com', false],
    ['  https://mb.example.com:8443/api/  ', 'https://mb.example.com:8443/api', false],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787', true],
    ['http://localhost:8787', 'http://localhost:8787', true],
    ['http://192.168.1.20', 'http://192.168.1.20', true],
    ['http://10.0.0.5:8787', 'http://10.0.0.5:8787', true],
    ['http://172.20.1.1', 'http://172.20.1.1', true],
    ['http://nas.local:8787', 'http://nas.local:8787', true],
    ['http://[::1]:8787', 'http://[::1]:8787', true],
    ['http://[fd12::1]', 'http://[fd12::1]', true],
  ])('accepts %s', (input, url, insecure) => {
    expect(checkServerUrl(input)).toEqual({ ok: true, url, insecure })
  })

  it.each([
    ['', 'invalid'],
    ['https://', 'invalid'],
    ['ftp://mb.example.com', 'unsupported_protocol'],
    ['https://user:pw@mb.example.com', 'credentials'],
    ['https://mb.example.com/?x=1', 'query'],
    ['https://mb.example.com/#a', 'query'],
    ['http://mb.example.com', 'insecure_public'],
    ['http://172.32.0.1', 'insecure_public'], // 172.16/12 之外的边界 identifier-scan:allow
    ['http://8.8.8.8', 'insecure_public'],
  ])('rejects %j', (input, reason) => {
    expect(checkServerUrl(input)).toEqual({ ok: false, reason })
  })
})

describe('isLocalNetworkHost', () => {
  it('does not treat lookalike public names as local', () => {
    expect(isLocalNetworkHost('localhost.example.com')).toBe(false)
    expect(isLocalNetworkHost('10.example.com')).toBe(false)
    expect(isLocalNetworkHost('app.localhost')).toBe(true)
  })
})

describe('sameServerUrl', () => {
  it('compares normalized addresses', () => {
    expect(sameServerUrl('https://a.test/', 'a.test')).toBe(true)
    expect(sameServerUrl('https://a.test', 'https://b.test')).toBe(false)
  })
})
