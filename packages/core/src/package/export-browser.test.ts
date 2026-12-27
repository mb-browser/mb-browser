import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BrowserContext } from 'playwright-core'
import type {
  BrowserConfigPublic,
  BrowserLaunchSecrets,
  PackageLicenseCreateInput,
  PackageLicenseCreateResponse,
} from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import type { BrowserLauncher, BrowserSession } from '../browser/browser-launcher.js'
import { exportBrowserPackage, getOrphanedPackageLicenseId } from './export-browser.js'
import { createExportRegistry, createExportTempDir, EXPORT_OWNER_FILE, sweepStaleExportTempDirs } from './export-cleanup.js'
import { preflightPackageExport } from './export.js'
import { openPackageBrowser } from './launch.js'
import { readBrowserPackageLicenseKey, readBrowserPackageManifest } from './manifest.js'
import { encryptPayload } from './payload.js'

let root: string
let browsersDir: string
let packageRoot: string
const key = randomBytes(32)

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

function browserConfig(browserId: string): BrowserConfigPublic {
  return {
    browserId,
    userAgent: null,
    fingerprintSeed: null,
    proxy: { server: null, username: null, bypass: null, hasPassword: false },
    proxyProfile: null,
    geoMode: 'manual',
    timezone: 'UTC',
    locale: 'en-US',
    geoLookupTemplateId: null,
    geoResolvedAt: null,
    geoResolvedIp: null,
    humanize: false,
    viewport: null,
    configVersion: 1,
    updatedAt: '2026-12-09T00:00:00.000Z',
  }
}

interface ApiCalls { lock: number, create: number, abandon: Array<[string, string]> }

function fakeApi(calls: ApiCalls = { lock: 0, create: 0, abandon: [] }): ApiClient {
  const api = {
    acquireLock: async () => { calls.lock++ },
    abandonBrowserPackageLicense: async (browserId: string, licenseId: string) => {
      calls.abandon.push([browserId, licenseId])
      return { ok: true, changed: true }
    },
    releaseLock: async () => {},
    getBrowser: async (id: string) => ({
      id,
      name: 'Test Browser',
      userAgent: null,
      fingerprintSeed: null,
      storagePrefix: '',
      notes: null,
      groupId: null,
      groupName: null,
      tags: [],
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    }),
    getBrowserConfig: async (id: string) => browserConfig(id),
    getBrowserLaunchSecrets: async (id: string): Promise<BrowserLaunchSecrets> => ({
      browserId: id,
      proxyPassword: null,
    }),
    getBrowserProxyProfile: async () => null,
    resolveGeoLookupTemplate: async () => null,
    getGeoLookupTemplate: async () => {
      throw new Error('not used for manual geo')
    },
    listBrowserExtensions: async () => [],
    downloadStorageState: async () => ({ cookies: [] }),
    createBrowserPackageLicense: async (_browserId: string, input: PackageLicenseCreateInput): Promise<PackageLicenseCreateResponse> => (calls.create++, {
      license: {
        id: 'lic-1',
        packageId: input.packageId,
        browserId: input.browserId,
        status: 'active',
        mode: 'strict',
        maxLaunches: 10,
        launchCount: 0,
        remainingLaunches: 10,
        expiresAt: '2099-01-01T00:00:00.000Z',
        leaseSeconds: 300,
        leaseLaunches: 1,
        bindMode: 'single',
        note: null,
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        revokedAt: null,
        activationCount: 0,
        lastLaunchAt: null,
      },
      licenseKey: 'mbl_test',
      dek: key.toString('base64'),
    }),
    getBaseUrl: () => 'https://api.example.test',
  }
  return api as unknown as ApiClient
}

function fakeLauncher() {
  const events = new EventEmitter()
  const launches: Array<{ storageState: unknown }> = []
  const launcher: BrowserLauncher = {
    async launch(options) {
      launches.push({ storageState: options.storageState })
      const session: BrowserSession = {
        context: events as unknown as BrowserContext,
        pid: null,
        watchShutdown() {
          return () => {}
        },
        async close() {
          events.emit('close')
        },
      }
      return session
    },
  }
  return { launcher, launches }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-export-browser-'))
  browsersDir = join(root, 'browsers')
  packageRoot = join(root, 'package')
  await write(join(browsersDir, 'browser-1/Default/Preferences'), JSON.stringify({
    profile: { exit_type: 'Normal' },
  }))
  await write(join(browsersDir, 'browser-1/.mb-profile-format'), '1\n')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('exportBrowserPackage', () => {
  it('orchestrates license creation and builds an openable package', async () => {
    const result = await exportBrowserPackage({
      api: fakeApi(),
      browserId: 'browser-1',
      browsersDir,
      packageRoot,
      license: { maxLaunches: 10, expiresAt: '2099-01-01T00:00:00.000Z', mode: 'strict' },
      appVersion: '0.1.0',
      sourceMachineId: 'source-machine',
    })

    const manifest = await readBrowserPackageManifest(packageRoot)
    expect(manifest.license.id).toBe('lic-1')
    expect(manifest.license.maxLaunches).toBe(10)
    expect(manifest.license.serverUrl).toBe('https://api.example.test')
    expect(await readBrowserPackageLicenseKey(packageRoot)).toBe('mbl_test')

    await expect(readFile(join(packageRoot, 'data/browsers/browser-1/Default/Preferences'), 'utf8'))
      .rejects.toThrow()

    const { launcher, launches } = fakeLauncher()
    const handle = await openPackageBrowser({
      packageRoot,
      publicKey: '',
      machineHash: 'machine-a',
      launcher,
      licenseOverride: { dek: key },
    })
    expect(launches).toHaveLength(1)
    await handle.close()

    expect(result.warnings).toEqual([])
  })
})
describe('exportBrowserPackage failure handling', () => {
  const baseOptions = () => ({
    browserId: 'browser-1',
    browsersDir,
    packageRoot,
    license: { maxLaunches: 10, expiresAt: '2099-01-01T00:00:00.000Z', mode: 'strict' as const },
    appVersion: '0.1.0',
    sourceMachineId: 'source-machine',
  })

  it('encryption throws mid-way → no plaintext in output, staging removed, license abandoned', async () => {
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    let stagingDataRoot = ''
    let stagingMode = 0
    const failingEncrypt: typeof encryptPayload = async (input) => {
      stagingDataRoot = input.dataRoot
      stagingMode = (await stat(dirname(input.dataRoot))).mode & 0o777
      // 真实写一部分密文后抛错
      await encryptPayload(input)
      throw new Error('disk full')
    }
    await expect(exportBrowserPackage({ ...baseOptions(), api: fakeApi(calls), encryptPayloadImpl: failingEncrypt }))
      .rejects.toThrow('disk full')

    // 明文 staging 不在输出目录、权限 0700、且已清理
    expect(stagingDataRoot).not.toBe('')
    expect(stagingDataRoot.startsWith(packageRoot)).toBe(false)
    if (process.platform !== 'win32')
      expect(stagingMode).toBe(0o700)
    await expect(stat(stagingDataRoot)).rejects.toThrow()
    await expect(stat(dirname(stagingDataRoot))).rejects.toThrow()

    // 输出目录无明文、无半成品
    const leftovers = await readdir(packageRoot).catch(() => [])
    expect(leftovers).toEqual([])

    // 刚签发的许可已撤销
    expect(calls.abandon).toEqual([['browser-1', 'lic-1']])
  })

  it('non-empty output dir → fails before locking or creating a license', async () => {
    await write(join(packageRoot, 'existing.txt'), 'x')
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    await expect(exportBrowserPackage({ ...baseOptions(), api: fakeApi(calls) }))
      .rejects.toMatchObject({ code: 'package_root_not_empty' })
    expect(calls).toEqual({ lock: 0, create: 0, abandon: [] })
  })

  it('source profile missing → fails before creating a license', async () => {
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    await expect(exportBrowserPackage({ ...baseOptions(), browserId: 'missing', api: fakeApi(calls) }))
      .rejects.toMatchObject({ code: 'package_source_missing' })
    expect(calls.create).toBe(0)
    expect(calls.lock).toBe(0)
  })

  it('lease mode → fails before locking or creating a license', async () => {
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    await expect(exportBrowserPackage({ ...baseOptions(), license: { mode: 'lease' }, api: fakeApi(calls) }))
      .rejects.toMatchObject({ code: 'package_lease_not_implemented' })
    expect(calls).toEqual({ lock: 0, create: 0, abandon: [] })
  })

  it('not enough disk space → fails before creating a license', async () => {
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    await expect(exportBrowserPackage({ ...baseOptions(), api: fakeApi(calls), freeDiskBytes: async () => 10 }))
      .rejects.toMatchObject({ code: 'package_disk_space_insufficient' })
    expect(calls.create).toBe(0)
  })
})

describe('export interruption leaves no plaintext', () => {
  const baseOptions = () => ({
    browserId: 'browser-1',
    browsersDir,
    packageRoot,
    license: { maxLaunches: 10, expiresAt: '2099-01-01T00:00:00.000Z', mode: 'strict' as const },
    appVersion: '0.1.0',
    sourceMachineId: 'source-machine',
  })

  it('abort during encryption → staging removed, output empty, license abandoned', async () => {
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    const tempRoot = join(root, 'tmp')
    await mkdir(tempRoot, { recursive: true })
    for (let i = 0; i < 20; i += 1)
      await write(join(browsersDir, `browser-1/Default/file-${i}`), `content-${i}`)

    const controller = new AbortController()
    let seenStaging: string[] = []
    const abortingEncrypt: typeof encryptPayload = async (input) => {
      seenStaging = await readdir(tempRoot)
      // 模拟应用退出：加密开始后收到 abort，真实加密应在下一个文件处停下
      controller.abort()
      return encryptPayload(input)
    }
    await expect(exportBrowserPackage({
      ...baseOptions(),
      api: fakeApi(calls),
      signal: controller.signal,
      tempRoot,
      encryptPayloadImpl: abortingEncrypt,
    })).rejects.toMatchObject({ code: 'package_export_aborted' })

    expect(seenStaging.some(name => name.startsWith('mb-export-stage-'))).toBe(true)
    expect(await readdir(tempRoot)).toEqual([])
    expect(await readdir(packageRoot).catch(() => [])).toEqual([])
    expect(calls.abandon).toEqual([['browser-1', 'lic-1']])
  })

  it('already aborted → stops before locking or creating a license', async () => {
    const calls: ApiCalls = { lock: 0, create: 0, abandon: [] }
    const controller = new AbortController()
    controller.abort()
    await expect(exportBrowserPackage({ ...baseOptions(), api: fakeApi(calls), signal: controller.signal }))
      .rejects.toMatchObject({ code: 'package_export_aborted' })
    expect(calls).toEqual({ lock: 0, create: 0, abandon: [] })
  })

  it('abandon fails → the original error is kept and carries the orphaned license id', async () => {
    const api = fakeApi()
    ;(api as unknown as { abandonBrowserPackageLicense: () => Promise<never> }).abandonBrowserPackageLicense = async () => {
      throw new Error('offline')
    }
    const failingEncrypt: typeof encryptPayload = async () => {
      throw new Error('disk full')
    }
    const error = await exportBrowserPackage({ ...baseOptions(), api, encryptPayloadImpl: failingEncrypt }).catch(e => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('disk full')
    expect(getOrphanedPackageLicenseId(error)).toBe('lic-1')
    expect(getOrphanedPackageLicenseId(new Error('other'))).toBeNull()
  })
})

describe('sweepStaleExportTempDirs', () => {
  it('removes leftover export staging / extension / proxy dirs and nothing else', async () => {
    const tempRoot = join(root, 'tmp')
    for (const name of ['mb-export-stage-abc', 'mb-export-ext-def', 'mb-export-proxy-ghi', 'mb-export-browser-keep', 'other-dir'])
      await write(join(tempRoot, name, 'data/launch/config.json'), '{"secret":true}')
    await write(join(tempRoot, 'mb-export-stage-file'), 'not a directory')

    const removed = await sweepStaleExportTempDirs({ tempRoot })
    expect(removed.sort()).toEqual(['mb-export-ext-def', 'mb-export-proxy-ghi', 'mb-export-stage-abc'])
    expect((await readdir(tempRoot)).sort()).toEqual(['mb-export-browser-keep', 'mb-export-stage-file', 'other-dir'])
  })

  it('minAgeMs keeps recent dirs (a parallel CLI export may own them)', async () => {
    const tempRoot = join(root, 'tmp')
    await write(join(tempRoot, 'mb-export-stage-old/x'), 'x')
    await write(join(tempRoot, 'mb-export-stage-new/x'), 'x')
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000)
    await utimes(join(tempRoot, 'mb-export-stage-old'), twoHoursAgo, twoHoursAgo)

    const removed = await sweepStaleExportTempDirs({ tempRoot, minAgeMs: 3_600_000 })
    expect(removed).toEqual(['mb-export-stage-old'])
    expect(await readdir(tempRoot)).toEqual(['mb-export-stage-new'])
  })

  it('missing temp root is not an error', async () => {
    await expect(sweepStaleExportTempDirs({ tempRoot: join(root, 'nope') })).resolves.toEqual([])
  })
})

describe('export temp dir ownership', () => {
  const HOUR = 3_600_000
  const DEAD_PID = 0x7FFFFFF0

  async function age(path: string, ms: number): Promise<void> {
    const at = new Date(Date.now() - ms)
    await utimes(path, at, at)
  }

  it('a running export older than minAgeMs is not swept by another CLI export', async () => {
    const tempRoot = join(root, 'tmp')
    await mkdir(tempRoot, { recursive: true })
    const dir = await createExportTempDir(tempRoot, 'mb-export-stage-')
    try {
      await write(join(dir.path, 'data/launch/config.json'), '{"secret":true}')
      // 导出已经跑了两个小时：目录 mtime 很旧，但属主还活着、心跳是新的
      await age(dir.path, 2 * HOUR)
      expect(await sweepStaleExportTempDirs({ tempRoot, minAgeMs: HOUR })).toEqual([])
      // Desktop 启动清扫（不看年龄）同样不能动它
      expect(await sweepStaleExportTempDirs({ tempRoot })).toEqual([])
      expect(await readFile(join(dir.path, 'data/launch/config.json'), 'utf8')).toBe('{"secret":true}')
    }
    finally {
      await dir.release()
    }
  })

  it('the owner file sits outside the payload roots and release() stops the heartbeat', async () => {
    const tempRoot = join(root, 'tmp')
    await mkdir(tempRoot, { recursive: true })
    const dir = await createExportTempDir(tempRoot, 'mb-export-ext-', { heartbeatMs: 5 })
    const owner = join(dir.path, EXPORT_OWNER_FILE)
    expect(JSON.parse(await readFile(owner, 'utf8'))).toMatchObject({ pid: process.pid })
    await age(owner, HOUR)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(Date.now() - (await stat(owner)).mtimeMs).toBeLessThan(10_000)

    await dir.release()
    await age(owner, HOUR)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(Date.now() - (await stat(owner)).mtimeMs).toBeGreaterThan(HOUR - 10_000)
  })

  it('owner process is gone → swept regardless of age', async () => {
    const tempRoot = join(root, 'tmp')
    await write(join(tempRoot, 'mb-export-stage-crashed', EXPORT_OWNER_FILE), JSON.stringify({ pid: DEAD_PID }))
    expect(await sweepStaleExportTempDirs({ tempRoot, minAgeMs: HOUR })).toEqual(['mb-export-stage-crashed'])
  })

  it('pid is alive but the heartbeat stopped long ago (pid reused) → swept', async () => {
    const tempRoot = join(root, 'tmp')
    const owner = join(tempRoot, 'mb-export-stage-reused', EXPORT_OWNER_FILE)
    await write(owner, JSON.stringify({ pid: process.pid }))
    await age(owner, 2 * HOUR)
    expect(await sweepStaleExportTempDirs({ tempRoot, minAgeMs: HOUR })).toEqual(['mb-export-stage-reused'])
  })

  it('unreadable owner file falls back to the age rule', async () => {
    const tempRoot = join(root, 'tmp')
    await write(join(tempRoot, 'mb-export-stage-odd', EXPORT_OWNER_FILE), 'not json')
    expect(await sweepStaleExportTempDirs({ tempRoot, minAgeMs: HOUR })).toEqual([])
    await age(join(tempRoot, 'mb-export-stage-odd'), 2 * HOUR)
    expect(await sweepStaleExportTempDirs({ tempRoot, minAgeMs: HOUR })).toEqual(['mb-export-stage-odd'])
  })

  it('a real export registers its staging dir while it runs', async () => {
    const tempRoot = join(root, 'tmp-export')
    await mkdir(tempRoot, { recursive: true })
    const owners: Array<{ name: string, pid: unknown }> = []
    await exportBrowserPackage({
      browserId: 'browser-1',
      browsersDir,
      packageRoot,
      license: { maxLaunches: 10, expiresAt: '2099-01-01T00:00:00.000Z', mode: 'strict' as const },
      appVersion: '0.1.0',
      sourceMachineId: 'source-machine',
      api: fakeApi(),
      tempRoot,
      encryptPayloadImpl: async (input) => {
        for (const name of await readdir(tempRoot)) {
          const raw = await readFile(join(tempRoot, name, EXPORT_OWNER_FILE), 'utf8').catch(() => null)
          owners.push({ name, pid: raw ? JSON.parse(raw).pid : null })
        }
        // 进行中的导出不会被并行的清扫删掉
        expect(await sweepStaleExportTempDirs({ tempRoot })).toEqual([])
        return encryptPayload(input)
      },
    })
    expect(owners.length).toBeGreaterThan(0)
    expect(owners.every(owner => owner.pid === process.pid)).toBe(true)
    expect(owners.some(owner => owner.name.startsWith('mb-export-stage-'))).toBe(true)
    expect(await readdir(tempRoot)).toEqual([])
  })
})

describe('createExportRegistry', () => {
  it('abortAll aborts running exports and waits for their cleanup', async () => {
    const registry = createExportRegistry()
    let cleaned = false
    const running = registry.run(signal => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        setTimeout(() => {
          cleaned = true
          reject(new Error('aborted'))
        }, 20)
      })
    })).catch(() => {})
    expect(registry.size()).toBe(1)

    const result = await registry.abortAll(1_000)
    expect(result).toEqual({ aborted: 1, timedOut: false })
    expect(cleaned).toBe(true)
    await running
    expect(registry.size()).toBe(0)
  })

  it('reports a timeout when cleanup does not finish in time', async () => {
    const registry = createExportRegistry()
    void registry.run(() => new Promise<void>(() => {}))
    expect(await registry.abortAll(20)).toEqual({ aborted: 1, timedOut: true })
  })

  it('nothing running → returns immediately', async () => {
    expect(await createExportRegistry().abortAll(1_000)).toEqual({ aborted: 0, timedOut: false })
  })
})

describe('preflightPackageExport same-volume space', () => {
  const input = () => ({ packageRoot, sourceBrowserDir: join(browsersDir, 'browser-1'), stagingParent: root })
  const HEADROOM = 64 * 1024 * 1024

  it('staging and output on the same volume need room for plaintext and ciphertext together', async () => {
    await write(join(browsersDir, 'browser-1/Default/Big'), 'x'.repeat(1024 * 1024))
    // 够放一份、不够放两份
    const free = HEADROOM + Math.ceil(1.5 * 1024 * 1024)
    await expect(preflightPackageExport({ ...input(), freeDiskBytes: async () => free, sameVolume: async () => true }))
      .rejects.toMatchObject({ code: 'package_disk_space_insufficient' })
    await rm(packageRoot, { recursive: true, force: true })
    await expect(preflightPackageExport({ ...input(), freeDiskBytes: async () => free, sameVolume: async () => false }))
      .resolves.toBeUndefined()
  })
})
