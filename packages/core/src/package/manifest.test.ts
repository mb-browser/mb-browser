import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BrowserPackageManifestV1 } from '@mb-browser/shared'
import {
  BrowserPackageError,
  ensureInstallRoot,
  readBrowserPackageLicenseKey,
  readBrowserPackageManifest,
  resolvePackagePaths,
  resolvePackageRuntime,
  validateBrowserPackageManifest,
  writeBrowserPackageLicenseKey,
  writeBrowserPackageManifest,
} from './manifest.js'

let root: string

function manifest(overrides: Partial<BrowserPackageManifestV1> = {}): BrowserPackageManifestV1 {
  return {
    format: 1,
    packageId: 'pkg-1',
    browserId: 'browser-1',
    browserName: 'Test Browser',
    createdAt: '2026-12-09T00:00:00.000Z',
    source: {
      platform: 'win32',
      machineId: 'machine-1',
      appVersion: '0.1.0',
      chromiumVersion: '146.0.7680.177.5',
    },
    license: {
      id: 'lic-1',
      serverUrl: 'https://api.example.test',
      maxLaunches: 10,
      expiresAt: '2027-12-09T00:00:00.000Z',
      mode: 'strict',
      leaseSeconds: 300,
      leaseLaunches: 1,
    },
    payload: {
      algorithm: 'aes-256-gcm',
      indexFile: 'data/.payload/index.json.enc',
      fileCount: 3,
      plaintextBytes: 100,
      ciphertextBytes: 200,
    },
    runtime: {
      cloakbrowser: {
        platform: 'win32',
        version: '146.0.7680.177.5',
        entry: 'runtime/cloakbrowser/chrome.exe',
      },
      proxyCore: null,
    },
    requirements: { proxyCore: false },
    install: { pinned: true },
    ...overrides,
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-package-manifest-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('browser package manifest', () => {
  it('writes and reads a valid manifest', async () => {
    await writeBrowserPackageManifest({ packageRoot: root, manifest: manifest() })
    const parsed = await readBrowserPackageManifest(root)
    expect(parsed.packageId).toBe('pkg-1')
    expect(parsed.license.serverUrl).toBe('https://api.example.test')
    expect(parsed.runtime.cloakbrowser?.entry).toBe('runtime/cloakbrowser/chrome.exe')
  })

  it('rejects an invalid server URL and unsafe ids', () => {
    expect(() => validateBrowserPackageManifest(manifest({
      license: { ...manifest().license, serverUrl: 'ftp://example.test' },
    }))).toThrow(BrowserPackageError)
    expect(() => validateBrowserPackageManifest(manifest({ browserId: '../escape' })))
      .toThrow(BrowserPackageError)
  })

  it('allows a manifest with both limits missing (API issuance is stricter)', () => {
    expect(() => validateBrowserPackageManifest(manifest({
      license: {
        ...manifest().license,
        maxLaunches: null,
        expiresAt: null,
      },
    }))).not.toThrow()
  })

  it('pins the install root and refuses relocation', async () => {
    const resolved = await ensureInstallRoot({ packageRoot: root })
    expect(resolved).toBe(join(root))
    const marker = resolvePackagePaths(root).installRootFile
    await writeFile(marker, 'C:\\elsewhere\n')

    await expect(ensureInstallRoot({ packageRoot: root })).rejects.toMatchObject({
      code: 'install_root_mismatch',
    })
    await expect(ensureInstallRoot({ packageRoot: root, allowRebind: true })).resolves.toBe(join(root))
  })

  it('reads and writes the one-time license key', async () => {
    await writeBrowserPackageLicenseKey(root, 'mbl_test')
    await expect(readBrowserPackageLicenseKey(root)).resolves.toBe('mbl_test')
    expect((await readFile(resolvePackagePaths(root).licenseKeyPath, 'utf8')).trim()).toBe('mbl_test')
  })

  it('resolves runtime entries inside the package root', async () => {
    const entry = 'runtime/cloakbrowser/chrome.exe'
    await mkdir(join(root, 'runtime', 'cloakbrowser'), { recursive: true })
    await writeFile(join(root, 'runtime', 'cloakbrowser', 'chrome.exe'), 'binary')
    await expect(resolvePackageRuntime(root, entry)).resolves.toContain('chrome.exe')
    await expect(resolvePackageRuntime(root, '../outside.exe')).rejects.toMatchObject({
      code: 'runtime_missing',
    })
  })
})