import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertLicenseServerAllowed,
  resolveShellLicenseConfig,
  resolveShellPackageRoot,
  resolveShellRuntimeOverrides,
} from './shell-config.js'
import { BrowserPackageError } from './manifest.js'

/** 打包后的壳不接受环境变量覆盖公钥 / 包根 / 许可服务 origin。 */
const BUILT_IN = { publicKey: 'BUILT-IN-KEY', serverOrigin: 'https://license.example.com' }
const ENV = {
  MB_PACKAGE_LICENSE_PUBLIC_KEY: 'ATTACKER-KEY',
  MB_PACKAGE_LICENSE_SERVER_ORIGIN: 'http://127.0.0.1:9999',
  MB_PACKAGE_ROOT: '/tmp/evil',
}

describe('resolveShellLicenseConfig', () => {
  it('packaged: ignores environment overrides', () => {
    expect(resolveShellLicenseConfig({ isPackaged: true, env: ENV, builtIn: BUILT_IN })).toEqual({
      publicKey: 'BUILT-IN-KEY',
      allowedServerOrigin: 'https://license.example.com',
    })
  })

  it('dev: environment overrides are allowed', () => {
    expect(resolveShellLicenseConfig({ isPackaged: false, env: ENV, builtIn: BUILT_IN })).toEqual({
      publicKey: 'ATTACKER-KEY',
      allowedServerOrigin: 'http://127.0.0.1:9999',
    })
  })

  it('dev without overrides falls back to the built-in values', () => {
    expect(resolveShellLicenseConfig({ isPackaged: false, env: {}, builtIn: BUILT_IN }).publicKey).toBe('BUILT-IN-KEY')
  })
})

describe('resolveShellPackageRoot', () => {
  it('packaged: always resources/package, never MB_PACKAGE_ROOT', () => {
    expect(resolveShellPackageRoot({ isPackaged: true, env: ENV, resourcesPath: '/app/res', cwd: '/c' })).toBe(join('/app/res', 'package'))
  })
  it('dev: MB_PACKAGE_ROOT wins', () => {
    expect(resolveShellPackageRoot({ isPackaged: false, env: ENV, resourcesPath: '/app/res', cwd: '/c' })).toBe('/tmp/evil')
  })
})

describe('assertLicenseServerAllowed', () => {
  it('accepts the same origin (any path)', () => {
    expect(() => assertLicenseServerAllowed('https://license.example.com/api', 'https://license.example.com', true)).not.toThrow()
  })
  it('rejects a different origin', () => {
    for (const url of ['http://license.example.com', 'https://license.example.com:8443', 'https://evil.example.com', 'http://127.0.0.1:9999'])
      expect(() => assertLicenseServerAllowed(url, 'https://license.example.com', true)).toThrow(BrowserPackageError)
  })
  it('packaged build without an injected origin fails closed', () => {
    expect(() => assertLicenseServerAllowed('https://license.example.com', '', true)).toThrow(/license server origin/i)
  })
  it('dev without an origin skips the check', () => {
    expect(() => assertLicenseServerAllowed('http://localhost:8787', '', false)).not.toThrow()
  })
})

describe('resolveShellRuntimeOverrides', () => {
  it('a packaged shell ignores MB_PACKAGE_ALLOW_RUNTIME_DOWNLOAD and MB_PROXY_CORE_BIN', () => {
    expect(resolveShellRuntimeOverrides({
      isPackaged: true,
      env: { MB_PACKAGE_ALLOW_RUNTIME_DOWNLOAD: '1', MB_PROXY_CORE_BIN: '/tmp/evil-mihomo' },
    })).toEqual({ allowRuntimeDownload: false, proxyCoreBin: null })
  })

  it('development keeps both overrides', () => {
    expect(resolveShellRuntimeOverrides({ isPackaged: false, env: { MB_PROXY_CORE_BIN: ' /opt/mihomo ' } }))
      .toEqual({ allowRuntimeDownload: true, proxyCoreBin: '/opt/mihomo' })
    expect(resolveShellRuntimeOverrides({ isPackaged: false, env: {} }))
      .toEqual({ allowRuntimeDownload: true, proxyCoreBin: null })
  })
})
