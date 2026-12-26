import { describe, expect, it } from 'vitest'
import { isTrustedAppUrl, resolveDevServerUrl } from './app-url.js'

const fileUrl = 'file:///opt/MB%20Browser/resources/app.asar/out/renderer/index.html'

describe('isTrustedAppUrl', () => {
  it('accepts the packaged renderer page with hash routes', () => {
    expect(isTrustedAppUrl(`${fileUrl}#/login`, { devServerUrl: null, rendererFileUrl: fileUrl })).toBe(true)
    expect(isTrustedAppUrl(fileUrl, { devServerUrl: null, rendererFileUrl: fileUrl })).toBe(true)
  })

  it('rejects other local files and remote pages', () => {
    for (const url of [
      'file:///etc/passwd',
      'file:///opt/MB%20Browser/resources/app.asar/out/renderer/index.html.evil',
      'https://evil.example.com/',
      'http://localhost:5173/',
      'about:blank',
      'not a url',
    ])
      expect(isTrustedAppUrl(url, { devServerUrl: null, rendererFileUrl: fileUrl }), url).toBe(false)
  })

  it('in dev accepts only the dev server origin', () => {
    const opts = { devServerUrl: 'http://localhost:5173', rendererFileUrl: fileUrl }
    expect(isTrustedAppUrl('http://localhost:5173/#/home', opts)).toBe(true)
    expect(isTrustedAppUrl('http://localhost:5174/', opts)).toBe(false)
    expect(isTrustedAppUrl('http://127.0.0.1:5173/', opts)).toBe(false)
  })

  it('win32: the file path compares case-insensitively', () => {
    const expected = 'file:///c:/Program%20Files/MB%20Browser/resources/app.asar/out/renderer/index.html'
    const actual = 'file:///C:/Program%20Files/MB%20Browser/resources/app.asar/out/renderer/index.html#/login'
    expect(isTrustedAppUrl(actual, { devServerUrl: null, rendererFileUrl: expected, platform: 'win32' })).toBe(true)
    expect(isTrustedAppUrl(actual.replace('Program%20Files', 'PROGRAM%20FILES'), { devServerUrl: null, rendererFileUrl: expected, platform: 'win32' })).toBe(true)
    // 大小写敏感的平台上仍然严格比较
    expect(isTrustedAppUrl(actual, { devServerUrl: null, rendererFileUrl: expected, platform: 'linux' })).toBe(false)
    expect(isTrustedAppUrl(actual, { devServerUrl: null, rendererFileUrl: expected, platform: 'darwin' })).toBe(false)
    expect(isTrustedAppUrl(actual, { devServerUrl: null, rendererFileUrl: expected })).toBe(false)
  })

  it('win32: a different file is still rejected', () => {
    const expected = 'file:///C:/app/out/renderer/index.html'
    for (const url of ['file:///C:/app/out/renderer/other.html', 'file:///D:/app/out/renderer/index.html', 'file:///C:/app/out/renderer/index.html?x=1'])
      expect(isTrustedAppUrl(url, { devServerUrl: null, rendererFileUrl: expected, platform: 'win32' }), url).toBe(false)
  })
})

describe('resolveDevServerUrl', () => {
  it('a packaged app never trusts the dev server env var', () => {
    expect(resolveDevServerUrl({ isPackaged: true, envUrl: 'http://localhost:5173' })).toBeNull()
  })

  it('in development returns the env value, or null when unset / empty', () => {
    expect(resolveDevServerUrl({ isPackaged: false, envUrl: 'http://localhost:5173' })).toBe('http://localhost:5173')
    expect(resolveDevServerUrl({ isPackaged: false, envUrl: undefined })).toBeNull()
    expect(resolveDevServerUrl({ isPackaged: false, envUrl: '' })).toBeNull()
  })
})
