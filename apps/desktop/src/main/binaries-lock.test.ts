import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { type BinariesLock, chromiumMajor, cloakBrowserPinEnv } from './binaries-lock'

vi.mock('electron', () => ({
  app: { getAppPath: () => '/nonexistent' },
}))

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const realLock = JSON.parse(
  readFileSync(join(repoRoot, 'scripts/binaries.lock.json'), 'utf8'),
) as BinariesLock

const lock: BinariesLock = {
  cloakbrowserBrowser: {
    'linux-x64': { version: '145.0.7632.109.2', files: [] },
    'linux-arm64': {
      version: '145.0.7632.159.7',
      unsignedUpstream: { downloadUrl: 'https://mirror.example/releases', archiveSha256: 'a'.repeat(64) },
      files: [],
    },
  },
}

describe('cloakBrowserPinEnv', () => {
  it('pins the locked version for the current platform', () => {
    expect(cloakBrowserPinEnv(lock, 'linux-x64', {})).toEqual({ CLOAKBROWSER_VERSION: '145.0.7632.109.2' })
  })

  it('routes unsigned upstream builds through the configured download origin', () => {
    expect(cloakBrowserPinEnv(lock, 'linux-arm64', {})).toEqual({
      CLOAKBROWSER_VERSION: '145.0.7632.159.7',
      CLOAKBROWSER_DOWNLOAD_URL: 'https://mirror.example/releases',
    })
  })

  it('leaves explicit overrides alone', () => {
    expect(cloakBrowserPinEnv(lock, 'linux-x64', { CLOAKBROWSER_BINARY_PATH: '/usr/bin/chromium' })).toEqual({})
    expect(cloakBrowserPinEnv(lock, 'linux-arm64', {
      CLOAKBROWSER_VERSION: '146.0.7680.177.3',
      CLOAKBROWSER_DOWNLOAD_URL: 'https://own.example',
    })).toEqual({})
  })

  it('does nothing for platforms missing from the lock', () => {
    expect(cloakBrowserPinEnv(lock, 'win32-arm64', {})).toEqual({})
  })
})

describe('scripts/binaries.lock.json', () => {
  const entries = Object.entries(realLock.cloakbrowserBrowser ?? {})

  it('covers every supported platform', () => {
    expect(entries.map(([key]) => key).sort()).toEqual(['darwin-arm64', 'linux-arm64', 'linux-x64', 'win32-x64'])
  })

  // ADR-024：profile 只能在主版本不低于写入方的浏览器上打开，各平台必须同一主版本
  it('pins the same Chromium major on every platform', () => {
    const majors = new Set(entries.map(([, entry]) => chromiumMajor(entry.version)))
    expect(majors.size).toBe(1)
    expect([...majors][0]).toBeGreaterThan(0)
  })

  it('records size and sha256 for every verified file', () => {
    for (const [, entry] of entries) {
      expect(entry.files.length).toBeGreaterThan(0)
      for (const file of entry.files) {
        expect(file.size).toBeGreaterThan(0)
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      }
      if (entry.unsignedUpstream) {
        expect(entry.unsignedUpstream.downloadUrl).toMatch(/^https:\/\//)
        expect(entry.unsignedUpstream.archiveSha256).toMatch(/^[0-9a-f]{64}$/)
      }
    }
  })
})
