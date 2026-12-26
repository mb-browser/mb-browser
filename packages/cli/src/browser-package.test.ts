import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultCliBrowsersDir, parseCliLicenseInput } from './browser-package.js'

function flags(map: Record<string, string | undefined>): (name: string) => string | undefined {
  return name => map[name]
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('defaultCliBrowsersDir', () => {
  // 断言只做「以 X 为根、以 browsers 结尾」，不硬编码分隔符：`path.join`
  // 是平台相关的，而本包的单测要在 Windows / Linux / macOS 上跑同一份。
  it('roots at APPDATA on Windows', () => {
    vi.stubEnv('APPDATA', 'C:\\Users\\tester\\AppData\\Roaming')
    const dir = defaultCliBrowsersDir('win32')
    expect(dir.startsWith('C:\\Users\\tester\\AppData\\Roaming')).toBe(true)
    expect(dir).toContain('@mb-browser')
    expect(dir).toMatch(/browsers$/)
  })

  it('points at Application Support on macOS', () => {
    const dir = defaultCliBrowsersDir('darwin')
    expect(dir).toContain('Library')
    expect(dir).toContain('Application Support')
    expect(dir).toMatch(/browsers$/)
  })

  it('honours XDG_CONFIG_HOME on Linux', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/home/tester/.config')
    expect(defaultCliBrowsersDir('linux')).toContain('.config')
    expect(defaultCliBrowsersDir('linux')).toContain('@mb-browser')
  })

  it('always ends with the browsers directory', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const)
      expect(defaultCliBrowsersDir(platform)).toMatch(/browsers$/)
  })
})

describe('parseCliLicenseInput', () => {
  it('defaults to strict + single with no limits', () => {
    expect(parseCliLicenseInput(flags({}))).toEqual({
      maxLaunches: null,
      expiresAt: null,
      mode: 'strict',
      leaseSeconds: undefined,
      leaseLaunches: undefined,
      bindMode: 'single',
      note: null,
    })
  })

  it('passes through every documented flag', () => {
    expect(parseCliLicenseInput(flags({
      'max-launches': '10',
      'expires-at': '2027-01-01T00:00:00Z',
      mode: 'strict',
      'lease-seconds': '300',
      'lease-launches': '2',
      bind: 'none',
      note: '给客户的演示包',
    }))).toEqual({
      maxLaunches: 10,
      expiresAt: '2027-01-01T00:00:00Z',
      mode: 'strict',
      leaseSeconds: 300,
      leaseLaunches: 2,
      bindMode: 'none',
      note: '给客户的演示包',
    })
  })

  it('rejects an unknown mode', () => {
    expect(() => parseCliLicenseInput(flags({ mode: 'flexible' }))).toThrow('--mode must be strict or lease')
  })

  it('refuses lease mode while the packaged client cannot honour it', () => {
    expect(() => parseCliLicenseInput(flags({ mode: 'lease' }))).toThrow('--mode lease is not implemented')
  })

  it('rejects an unknown bind mode', () => {
    expect(() => parseCliLicenseInput(flags({ bind: 'double' }))).toThrow('--bind must be single or none')
  })

  it('rejects non-positive launch counts instead of silently exporting 0', () => {
    for (const value of ['0', '-1', 'abc'])
      expect(() => parseCliLicenseInput(flags({ 'max-launches': value })))
        .toThrow('--max-launches must be a positive integer')
    expect(() => parseCliLicenseInput(flags({ 'lease-seconds': '0' })))
      .toThrow('--lease-seconds must be a positive integer')
    expect(() => parseCliLicenseInput(flags({ 'lease-launches': '-3' })))
      .toThrow('--lease-launches must be a positive integer')
  })

  it('distinguishes an empty note from an absent one', () => {
    expect(parseCliLicenseInput(flags({})).note).toBeNull()
    expect(parseCliLicenseInput(flags({ note: '' })).note).toBe('')
  })
})
