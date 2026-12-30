import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BrowserContext } from 'playwright-core'
import type { BrowserLauncher, BrowserSession } from '../browser/browser-launcher.js'
import { PACKAGE_DEK_HKDF_INFO, type BrowserPackageManifestV1 } from '@mb-browser/shared'
import { encryptPayload, readPayloadIndex } from './payload.js'
import { __canonicalJsonForTests } from './license.js'
import { openPackageBrowser, packageLaunchNeedsProxyCore } from './launch.js'
import { writeBrowserPackageLicenseKey, writeBrowserPackageManifest } from './manifest.js'

let root: string
let dataRoot: string
const key = randomBytes(32)

function manifest(): BrowserPackageManifestV1 {
  return {
    format: 1,
    packageId: 'pkg-1',
    browserId: 'browser-1',
    browserName: 'Test',
    createdAt: '2026-12-09T00:00:00.000Z',
    source: {
      platform: 'win32',
      machineId: 'source-machine',
      appVersion: '0.1.0',
      chromiumVersion: null,
    },
    license: {
      id: 'lic-1',
      serverUrl: 'https://api.example.test',
      maxLaunches: 10,
      expiresAt: '2099-01-01T00:00:00.000Z',
      mode: 'strict',
      leaseSeconds: 300,
      leaseLaunches: 1,
    },
    payload: {
      algorithm: 'aes-256-gcm',
      indexFile: 'data/.payload/index.json.enc',
      fileCount: 0,
      plaintextBytes: 0,
      ciphertextBytes: 0,
    },
    runtime: { cloakbrowser: null, proxyCore: null },
    requirements: { proxyCore: false },
    install: { pinned: true },
  }
}

async function write(relativePath: string, content: string | Buffer): Promise<void> {
  const path = join(dataRoot, ...relativePath.split('/'))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

function fakeLauncher() {
  const events = new EventEmitter()
  const shutdownCallbacks: Array<() => void> = []
  const launches: Array<{ browserDir: string, config: unknown, storageState: unknown }> = []
  const launcher: BrowserLauncher = {
    async launch(options) {
      launches.push({
        browserDir: options.browserDir,
        config: options.config,
        storageState: options.storageState,
      })
      const session: BrowserSession = {
        context: events as unknown as BrowserContext,
        pid: null,
        watchShutdown(callback) {
          shutdownCallbacks.push(callback)
          return () => {}
        },
        async close() {
          events.emit('close')
        },
      }
      return session
    },
  }
  return { launcher, launches, events, shutdownCallbacks }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mb-package-launch-'))
  dataRoot = join(root, 'data')
  await write('browsers/browser-1/Default/Preferences', JSON.stringify({
    profile: { exit_type: 'Normal' },
  }))
  await write('browsers/browser-1/.mb-profile-format', '1\n')
  await write('browsers/browser-1/Default/Preferences', JSON.stringify({
    profile: { exit_type: 'Normal' },
  }))
  await write('launch/config.json', JSON.stringify({
    format: 1,
    launch: {
      userAgent: 'Test UA',
      timezone: 'UTC',
      locale: 'en-US',
    },
    proxyProfile: null,
    extensionDirs: [],
    sourcePlatform: 'win32',
    sourceMachineId: 'source-machine',
  }))

  await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })
  await writeBrowserPackageManifest({ packageRoot: root, manifest: manifest() })
  await writeBrowserPackageLicenseKey(root, 'mbl_test')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('openPackageBrowser', () => {
  it('decrypts, launches, and re-encrypts changes on close', async () => {
    const { launcher, launches, shutdownCallbacks } = fakeLauncher()
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher,
      licenseOverride: { dek: key },
    })

    expect(launches).toHaveLength(1)
    expect(launches[0]!.browserDir).toContain('browsers')
    expect(launches[0]!.config).toMatchObject({ userAgent: 'Test UA' })

    // 模拟用户在浏览器里产生新数据
    await write('browsers/browser-1/Default/History', 'new history')

    // 模拟用户关闭浏览器窗口
    shutdownCallbacks[0]!()
    await handle.waitForClose()

    const closed = await handle.close()
    expect(closed.fileCount).toBeGreaterThan(0)

    // 关闭后明文应被清理
    await expect(readFile(join(dataRoot, 'browsers/browser-1/Default/History'), 'utf8'))
      .rejects.toThrow()

    // 解密后新数据仍在加密 payload 里
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/History')
  })

  it('repairs an unclean exit_type before the session precheck', async () => {
    // 覆盖强制关窗/进程退出后 Chromium 把 exit_type 记为 Crashed 的场景。
    await write('browsers/browser-1/Default/Preferences', JSON.stringify({
      profile: { exit_type: 'Crashed' },
    }))
    await rm(join(dataRoot, '.payload'), { recursive: true, force: true })
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })

    const { launcher, launches } = fakeLauncher()
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher,
      licenseOverride: { dek: key },
    })
    expect(launches).toHaveLength(1)
    await handle.close()
  })

  it('recovers plaintext left by a crash on the next launch', async () => {
    const first = fakeLauncher()
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: first.launcher,
      licenseOverride: { dek: key },
    })

    await write('browsers/browser-1/Default/History', 'crash history')
    // 不调用 close：模拟进程崩溃，明文与 .mb-run 留在磁盘上

    const second = fakeLauncher()
    const recovered = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: second.launcher,
      licenseOverride: { dek: key },
    })
    await recovered.close()

    // 恢复后历史文件仍在，并且 close 已重新加密
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/History')

    // 第一个 handle 只用于模拟崩溃，不再执行真实资源回收
    expect(handle.browserId).toBe('browser-1')
  })

  it('injects storageState on the first launch and then uses local cookies', async () => {
    await write('auth/storage-state.json', JSON.stringify({
      cookies: [{ name: 'sid', value: 'x', domain: 'example.test', path: '/' }],
    }))
    // 覆盖 payload，使 storageState 进入索引
    await rm(join(dataRoot, '.payload'), { recursive: true, force: true })
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })

    const first = fakeLauncher()
    const firstHandle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: first.launcher,
      licenseOverride: { dek: key },
    })
    expect(first.launches[0]!.storageState).toMatchObject({ cookies: expect.any(Array) })
    await firstHandle.close()

    const second = fakeLauncher()
    const secondHandle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: second.launcher,
      licenseOverride: { dek: key },
    })
    expect(second.launches[0]!.storageState).toBeNull()
    await secondHandle.close()
  })

  it('a fingerprint algorithm change on the same machine does not re-inject the exported session', async () => {
    await write('auth/storage-state.json', JSON.stringify({
      cookies: [{ name: 'sid', value: 'x', domain: 'example.test', path: '/' }],
    }))
    await rm(join(dataRoot, '.payload'), { recursive: true, force: true })
    await encryptPayload({ dataRoot, key, packageId: 'pkg-1' })

    const open = (machineHash: string, getLegacyMachineHashes?: () => Promise<string[]>) => {
      const fake = fakeLauncher()
      return openPackageBrowser({
        packageRoot: root,
        publicKey: '',
        machineHash,
        getLegacyMachineHashes,
        launcher: fake.launcher,
        licenseOverride: { dek: key },
      }).then(async (handle) => {
        await handle.close()
        return fake.launches[0]!.storageState
      })
    }

    expect(await open('old-smbios')).not.toBeNull()
    // 同一台机器，新算法：记录的旧指纹在 legacy 列表里 → 不回灌
    let asked = 0
    expect(await open('new-guid', async () => { asked++; return ['old-smbios'] })).toBeNull()
    expect(asked).toBe(1)
    // 标记已更新为新指纹：之后不再需要查询旧指纹
    expect(await open('new-guid', async () => { asked++; return [] })).toBeNull()
    expect(asked).toBe(1)
    // 真的换了机器：照旧回灌
    expect(await open('other-machine', async () => ['unrelated'])).not.toBeNull()
  })
})
describe('package run marker crash points', () => {
  const open = (launcher: BrowserLauncher) => openPackageBrowser({
    packageRoot: root,
    publicKey: '',
    machineHash: 'machine-a',
    launcher,
    licenseOverride: { dek: key },
  })

  /** 正常跑一轮：History 进入密文，明文清空，标记删除。 */
  async function sealedBaseline(): Promise<void> {
    const handle = await open(fakeLauncher().launcher)
    await write('browsers/browser-1/Default/History', 'kept history')
    await handle.close()
  }

  async function indexPaths(): Promise<string[]> {
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    return index.files.map(file => file.path)
  }

  it('sealed + plaintext half-cleared: recovery never re-syncs, ciphertext keeps all entries', async () => {
    await sealedBaseline()
    // 崩溃点：sealed 已写入，clearPlaintextPayload 只删掉了 browsers/，launch/ 还在
    await write('.mb-run', JSON.stringify({ phase: 'sealed' }))
    await write('launch/config.json', '{"format":1,"launch":{}}')

    const handle = await open(fakeLauncher().launcher)
    await handle.close()
    const paths = await indexPaths()
    expect(paths).toContain('browsers/browser-1/Default/History')
    expect(paths).toContain('browsers/browser-1/Default/Preferences')
  })

  it('sealed + plaintext fully cleared: no reinstall error', async () => {
    await sealedBaseline()
    await write('.mb-run', JSON.stringify({ phase: 'sealed' }))
    const handle = await open(fakeLauncher().launcher)
    await handle.close()
    expect(await indexPaths()).toContain('browsers/browser-1/Default/History')
  })

  it('running + no plaintext (finalize crashed after clearing): no reinstall error', async () => {
    await sealedBaseline()
    await write('.mb-run', JSON.stringify({ phase: 'running', browserId: 'browser-1', startedAt: '2026-12-01T00:00:00.000Z' }))
    const handle = await open(fakeLauncher().launcher)
    await handle.close()
    expect(await indexPaths()).toContain('browsers/browser-1/Default/History')
  })

  it('running + plaintext complete: recovery re-encrypts unsaved changes', async () => {
    await sealedBaseline()
    const crashed = await open(fakeLauncher().launcher)
    await write('browsers/browser-1/Default/Bookmarks', 'unsaved')
    expect(JSON.parse(await readFile(join(dataRoot, '.mb-run'), 'utf8'))).toMatchObject({ phase: 'running' })
    // 不 close：模拟崩溃
    const handle = await open(fakeLauncher().launcher)
    await handle.close()
    const paths = await indexPaths()
    expect(paths).toContain('browsers/browser-1/Default/Bookmarks')
    expect(paths).toContain('browsers/browser-1/Default/History')
    expect(crashed.browserId).toBe('browser-1')
  })

  it('cleans partially decrypted plaintext when decryption fails mid-way', async () => {
    const enc = join(dataRoot, '.payload', 'files', 'launch', 'config.json.enc')
    await writeFile(enc, randomBytes(64))
    await expect(open(fakeLauncher().launcher)).rejects.toThrow()
    await expect(readFile(join(dataRoot, 'browsers/browser-1/Default/Preferences'))).rejects.toThrow()
  })
})

describe('unreadable run marker', () => {
  const open = (launcher: BrowserLauncher) => openPackageBrowser({
    packageRoot: root,
    publicKey: '',
    machineHash: 'machine-a',
    launcher,
    licenseOverride: { dek: key },
  })

  it('unreadable marker + newer plaintext → launch fails and plaintext stays; readable again → changes are sealed', async () => {
    const crashed = await open(fakeLauncher().launcher)
    await write('browsers/browser-1/Default/Bookmarks', 'unsaved')
    // 不 close：模拟崩溃。把标记换成目录，readFile 抛 EISDIR（代表 EPERM / EBUSY / EIO 这类非 ENOENT 错误）
    const marker = join(dataRoot, '.mb-run')
    const markerContent = await readFile(marker, 'utf8')
    await rm(marker, { force: true })
    await mkdir(marker)

    const blocked = fakeLauncher()
    await expect(open(blocked.launcher)).rejects.toMatchObject({ code: 'package_recovery_failed' })
    expect(blocked.launches).toHaveLength(0)
    expect(await readFile(join(dataRoot, 'browsers/browser-1/Default/Bookmarks'), 'utf8')).toBe('unsaved')

    await rm(marker, { recursive: true, force: true })
    await writeFile(marker, markerContent)
    const handle = await open(fakeLauncher().launcher)
    await handle.close()
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Bookmarks')
    expect(crashed.browserId).toBe('browser-1')
  })

  it('unreadable marker is detected before the license is consumed', async () => {
    await mkdir(join(dataRoot, '.mb-run'))
    const calls: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url))
      throw new Error('license server must not be called')
    }) as unknown as typeof globalThis.fetch
    await expect(openPackageBrowser({
      packageRoot: root,
      publicKey: 'unused',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      fetchImpl,
    })).rejects.toMatchObject({ code: 'package_recovery_failed' })
    expect(calls).toEqual([])
  })
})

describe('local preflight runs before license activation', () => {
  function countingFetch() {
    const calls: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url))
      throw new Error('license server must not be called')
    }) as unknown as typeof globalThis.fetch
    return { calls, fetchImpl }
  }

  async function open(fetchImpl: typeof globalThis.fetch, extra: Partial<Parameters<typeof openPackageBrowser>[0]> = {}) {
    return openPackageBrowser({
      packageRoot: root,
      publicKey: 'unused',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      fetchImpl,
      ...extra,
    })
  }

  it('missing encrypted index → fails without activating', async () => {
    await rm(join(dataRoot, '.payload', 'index.json.enc'), { force: true })
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl)).rejects.toMatchObject({ code: 'package_payload_invalid' })
    expect(calls).toEqual([])
  })

  it('declared proxy core runtime missing → fails without activating', async () => {
    await writeBrowserPackageManifest({
      packageRoot: root,
      manifest: { ...manifest(), runtime: { cloakbrowser: null, proxyCore: { platform: 'win32', entry: 'runtime/mihomo/mihomo.exe', version: '1' } } },
    })
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl)).rejects.toMatchObject({ code: 'package_proxy_core_missing' })
    expect(calls).toEqual([])
  })

  it('package needs the proxy core but none is bundled → fails without activating', async () => {
    await writeBrowserPackageManifest({
      packageRoot: root,
      manifest: { ...manifest(), requirements: { proxyCore: true } },
    })
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl)).rejects.toMatchObject({ code: 'package_proxy_core_missing' })
    expect(calls).toEqual([])
  })

  it('package needs the proxy core: a dev fallback binary lets preflight pass', async () => {
    await writeBrowserPackageManifest({
      packageRoot: root,
      manifest: { ...manifest(), requirements: { proxyCore: true } },
    })
    const { calls, fetchImpl } = countingFetch()
    // 预检通过后才会去授权（这里的假许可服务直接抛错）
    await expect(open(fetchImpl, { proxyCoreBinFallback: process.execPath })).rejects.toThrow()
    expect(calls.length).toBeGreaterThan(0)
  })

  it('declared Chromium runtime missing → fails without activating', async () => {
    await writeBrowserPackageManifest({
      packageRoot: root,
      manifest: { ...manifest(), runtime: { cloakbrowser: { platform: 'win32', entry: 'runtime/chromium/chrome.exe', version: '1' }, proxyCore: null } },
    })
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl)).rejects.toMatchObject({ code: 'package_runtime_missing' })
    expect(calls).toEqual([])
  })

  it('not enough free disk space to decrypt → fails without activating', async () => {
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl, { freeDiskBytes: async () => 1024 })).rejects.toMatchObject({ code: 'package_disk_space_insufficient' })
    expect(calls).toEqual([])
  })

  it('plaintext left by a crash counts as reclaimable space', async () => {
    const big = Buffer.alloc(4 * 1024 * 1024, 1)
    await write('browsers/browser-1/Default/Big', big)
    await write('.mb-run', JSON.stringify({ phase: 'running' }))
    await writeBrowserPackageManifest({
      packageRoot: root,
      manifest: { ...manifest(), payload: { ...manifest().payload, plaintextBytes: big.byteLength } },
    })
    const required = Math.ceil(big.byteLength * 1.1) + 64 * 1024 * 1024
    const { calls, fetchImpl } = countingFetch()
    // 剩余空间只差残留明文那一块：应通过预检并走到授权
    await expect(open(fetchImpl, { freeDiskBytes: async () => required - big.byteLength })).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('missing machine fingerprint → fails without activating', async () => {
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl, { machineHash: '' })).rejects.toMatchObject({ code: 'package_launch_failed' })
    expect(calls).toEqual([])
  })

  it('preflight passes → activation is attempted', async () => {
    const { calls, fetchImpl } = countingFetch()
    await expect(open(fetchImpl, { freeDiskBytes: async () => Number.MAX_SAFE_INTEGER })).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })
})

/** `.payload` 下每个文件的内容哈希；用来断言「密文与索引一个字节都没动」。 */
async function payloadSnapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const base = join(dataRoot, '.payload')
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile())
      continue
    const path = join(entry.parentPath, entry.name)
    out[path.slice(base.length + 1)] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return out
}

function failingFetch() {
  const calls: string[] = []
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url))
    throw new Error('license server must not be called')
  }) as unknown as typeof globalThis.fetch
  return { calls, fetchImpl }
}

describe('run marker integrity', () => {
  const open = (launcher: BrowserLauncher) => openPackageBrowser({
    packageRoot: root,
    publicKey: '',
    machineHash: 'machine-a',
    launcher,
    licenseOverride: { dek: key },
  })

  /** 崩溃现场：明文在、标记为 running；再按参数破坏标记并删掉一个明文文件。 */
  async function crashWithMarker(markerContent: string): Promise<Record<string, string>> {
    await open(fakeLauncher().launcher)
    const before = await payloadSnapshot()
    await rm(join(dataRoot, 'browsers/browser-1/Default/Preferences'))
    await writeFile(join(dataRoot, '.mb-run'), markerContent)
    return before
  }

  it('empty marker + incomplete plaintext → fails closed, ciphertext and index untouched', async () => {
    const before = await crashWithMarker('')
    const blocked = fakeLauncher()
    await expect(open(blocked.launcher)).rejects.toMatchObject({ code: 'package_recovery_failed' })
    expect(blocked.launches).toHaveLength(0)
    expect(await payloadSnapshot()).toEqual(before)
    // 明文与标记也原样留着，供人工判断
    expect(await readFile(join(dataRoot, 'launch/config.json'), 'utf8')).toContain('Test UA')
    expect(await readFile(join(dataRoot, '.mb-run'), 'utf8')).toBe('')
  })

  it.each([
    ['truncated JSON', '{"phase":"runn'],
    ['JSON without phase', JSON.stringify({ browserId: 'browser-1' })],
    ['unknown phase', JSON.stringify({ phase: 'done' })],
    ['non-object JSON', 'null'],
  ])('%s → fails closed, ciphertext and index untouched', async (_label, content) => {
    const before = await crashWithMarker(content)
    await expect(open(fakeLauncher().launcher)).rejects.toMatchObject({ code: 'package_recovery_failed' })
    expect(await payloadSnapshot()).toEqual(before)
  })

  it('a corrupt marker is detected before the license is consumed', async () => {
    await writeFile(join(dataRoot, '.mb-run'), '')
    const { calls, fetchImpl } = failingFetch()
    await expect(openPackageBrowser({
      packageRoot: root,
      publicKey: 'unused',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      fetchImpl,
    })).rejects.toMatchObject({ code: 'package_recovery_failed' })
    expect(calls).toEqual([])
  })
})

describe('write-back waits for Chromium to exit', () => {
  const browserDir = () => join(dataRoot, 'browsers', 'browser-1')

  it('a file flushed after close() returns still reaches the ciphertext', async () => {
    const fake = fakeLauncher()
    let exited = false
    let resolveExit: () => void = () => {}
    const exit = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const launcher: BrowserLauncher = {
      async launch(options) {
        const session = await fake.launcher.launch(options)
        return {
          ...session,
          async close() {
            await session.close()
            // 进程在 close() 返回之后才把最后一批数据落盘
            setTimeout(() => {
              void write('browsers/browser-1/Default/Late', 'late flush').then(() => {
                exited = true
                resolveExit()
              })
            }, 30)
          },
        }
      },
    }
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher,
      licenseOverride: { dek: key },
      browserProcess: {
        isRunning: async () => !exited,
        waitForExit: async () => { await exit },
        terminate: async () => {},
      },
    })
    await handle.close()
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Late')
  })

  it('Chromium still alive after terminate → no write-back, no cleanup', async () => {
    const terminated: string[] = []
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
      browserProcess: {
        isRunning: async () => true,
        waitForExit: async () => {},
        terminate: async (dir) => { terminated.push(dir) },
      },
    })
    await write('browsers/browser-1/Default/History', 'unsaved')
    const before = await payloadSnapshot()
    await expect(handle.close()).rejects.toMatchObject({ code: 'package_browser_still_running' })
    expect(terminated).toEqual([browserDir()])
    expect(await payloadSnapshot()).toEqual(before)
    expect(await readFile(join(dataRoot, 'browsers/browser-1/Default/History'), 'utf8')).toBe('unsaved')
    expect(JSON.parse(await readFile(join(dataRoot, '.mb-run'), 'utf8'))).toMatchObject({ phase: 'running' })
  })

  it('restart after a kill while Chromium is still alive → refused before activation; recovers once it is gone', async () => {
    await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
    })
    await write('browsers/browser-1/Default/Bookmarks', 'unsaved')
    const before = await payloadSnapshot()
    // 壳被杀、Chromium 残留：标记仍是 running

    let alive = true
    const { calls, fetchImpl } = failingFetch()
    const blocked = fakeLauncher()
    await expect(openPackageBrowser({
      packageRoot: root,
      publicKey: 'unused',
      machineHash: 'machine-a',
      launcher: blocked.launcher,
      fetchImpl,
      browserProcess: {
        isRunning: async () => alive,
        waitForExit: async () => {},
        terminate: async () => {},
      },
    })).rejects.toMatchObject({ code: 'package_browser_still_running' })
    expect(calls).toEqual([])
    expect(blocked.launches).toHaveLength(0)
    expect(await payloadSnapshot()).toEqual(before)
    expect(await readFile(join(dataRoot, 'browsers/browser-1/Default/Bookmarks'), 'utf8')).toBe('unsaved')

    alive = false
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
      browserProcess: {
        isRunning: async () => alive,
        waitForExit: async () => {},
        terminate: async () => {},
      },
    })
    await handle.close()
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Bookmarks')
  })

  it('a leftover Chromium that exits when terminated does not block recovery', async () => {
    await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
    })
    await write('browsers/browser-1/Default/Bookmarks', 'unsaved')
    let alive = true
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
      browserProcess: {
        isRunning: async () => alive,
        waitForExit: async () => {},
        terminate: async () => { alive = false },
      },
    })
    await handle.close()
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Bookmarks')
  })
})

describe('quarantined cookies survive the session', () => {
  async function run(machineHash: string, cookies: string): Promise<void> {
    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash,
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
    })
    await write('browsers/browser-1/Default/Cookies', cookies)
    await handle.close()
  }

  async function quarantined(): Promise<string[]> {
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    return index.files.map(file => file.path).filter(path => path.includes('/.mb-cookie-quarantine/'))
  }

  it('cookies quarantined after a fingerprint change are kept in the ciphertext, latest copy only', async () => {
    await run('machine-a', 'cookies of a')
    expect(await quarantined()).toEqual([])

    // 指纹变了（或真的换了机器）：a 的 Cookies 进隔离目录，退出后必须还在密文里
    await run('machine-b', 'cookies of b')
    const first = await quarantined()
    expect(first).toHaveLength(1)
    expect(first[0]).toMatch(/^browsers\/browser-1\/\.mb-cookie-quarantine\/\d+\/Default__Cookies$/)

    // 再变一次：只保留最近一份
    await run('machine-c', 'cookies of c')
    const second = await quarantined()
    expect(second).toHaveLength(1)
    expect(second[0]).not.toBe(first[0])

    const handle = await openPackageBrowser({
      packageRoot: root,
      publicKey: '',
      machineHash: 'machine-c',
      launcher: fakeLauncher().launcher,
      licenseOverride: { dek: key },
    })
    expect(await readFile(join(dataRoot, ...second[0]!.split('/')), 'utf8')).toBe('cookies of b')
    await handle.close()
  })
})

describe('recovery-only activation', () => {
  function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

  async function fakeRecoverableLicenseServer() {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    ) as CryptoKeyPair
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey) as ArrayBuffer
    const publicKey = Buffer.from(spki).toString('base64')

    const ikm = await crypto.subtle.importKey(
      'raw',
      toArrayBuffer(new TextEncoder().encode('mbl_test')),
      'HKDF',
      false,
      ['deriveKey'],
    )
    const aesKey = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(new TextEncoder().encode('machine-a')),
        info: toArrayBuffer(new TextEncoder().encode(PACKAGE_DEK_HKDF_INFO)),
      },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    )
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, toArrayBuffer(key))
    const wrappedDek = Buffer.concat([Buffer.from(iv), Buffer.from(sealed)]).toString('base64')

    const state = { exhausted: false, expired: false, revoked: false, recoverDenied: false }
    const calls: Array<{ url: string, body: Record<string, unknown> }> = []

    const sign = async (claims: Record<string, unknown>) => {
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        toArrayBuffer(new TextEncoder().encode(__canonicalJsonForTests(claims))),
      )
      return { claims, signature: Buffer.from(signature).toString('base64') }
    }
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    })

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ url, body })
      if (!url.endsWith('/activate'))
        return json({ ok: true, launchCountAfter: 1, remainingLaunches: 9 })

      const now = Date.now()
      const recovery = body.purpose === 'recover'
      if (state.revoked)
        return json({ code: 'package_license_revoked', error: 'License has been revoked' }, 403)
      if (recovery) {
        if (state.recoverDenied)
          return json({ code: 'package_license_recover_denied', error: 'Recovery is not available in this state' }, 403)
        const claims = {
          v: 1,
          jti: 'jti-recover',
          licenseId: 'lic-1',
          packageId: 'pkg-1',
          nonce: body.nonce,
          activationId: 'act-1',
          machineHash: body.machineHash,
          launchesGranted: 0,
          launchCountAfter: 10,
          maxLaunches: 10,
          licenseExpiresAt: state.expired ? '2020-01-01T00:00:00.000Z' : '2099-01-01T00:00:00.000Z',
          leaseExpiresAt: new Date(now + 5 * 60_000).toISOString(),
          serverTime: new Date(now).toISOString(),
          purpose: 'recover',
        }
        return json({
          launch: await sign(claims),
          wrappedDek,
          dekNonce: '',
          serverTime: claims.serverTime,
        })
      }
      if (state.exhausted)
        return json({ code: 'package_license_exhausted', error: 'No launches left' }, 409)
      if (state.expired)
        return json({ code: 'package_license_expired', error: 'License has expired' }, 403)
      const claims = {
        v: 1,
        jti: 'jti-1',
        licenseId: 'lic-1',
        packageId: 'pkg-1',
        nonce: body.nonce,
        activationId: 'act-1',
        machineHash: body.machineHash,
        launchesGranted: 1,
        launchCountAfter: 1,
        maxLaunches: 10,
        licenseExpiresAt: '2099-01-01T00:00:00.000Z',
        leaseExpiresAt: new Date(now + 5 * 60_000).toISOString(),
        serverTime: new Date(now).toISOString(),
      }
      return json({
        launch: await sign(claims),
        wrappedDek,
        dekNonce: '',
        serverTime: claims.serverTime,
      })
    }) as unknown as typeof globalThis.fetch

    return { publicKey, fetchImpl, calls, state }
  }

  const open = (publicKey: string, fetchImpl: typeof globalThis.fetch, launcher = fakeLauncher().launcher) =>
    openPackageBrowser({
      packageRoot: root,
      publicKey,
      machineHash: 'machine-a',
      launcher,
      fetchImpl,
    })

  /** 制造一次「进程被杀」的现场：第一次正常启动后不 close，写入未保存数据。 */
  async function crashedSession(server: Awaited<ReturnType<typeof fakeRecoverableLicenseServer>>) {
    await open(server.publicKey, server.fetchImpl)
    await write('browsers/browser-1/Default/Bookmarks', 'unsaved-bookmark')
    server.calls.length = 0
  }

  it('exhausted license: seals the crash leftovers with a recovery token, then reports launch as unusable', async () => {
    const server = await fakeRecoverableLicenseServer()
    await crashedSession(server)
    server.state.exhausted = true

    await expect(open(server.publicKey, server.fetchImpl)).rejects.toMatchObject({
      name: 'PackageLaunchError',
      code: 'package_license_unusable_after_recovery',
    })

    // 只调了 activate：正常 → 拒绝 exhausted → 恢复专用
    expect(server.calls.map(call => call.url)).toEqual([
      'https://api.example.test/api/package-licenses/activate',
      'https://api.example.test/api/package-licenses/activate',
    ])
    expect(server.calls[0]!.body).not.toHaveProperty('purpose')
    expect(server.calls[1]!.body.purpose).toBe('recover')

    // 明文已封回密文、明文与运行标记已清
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Bookmarks')
    await expect(readFile(join(dataRoot, 'browsers/browser-1/Default/Bookmarks'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(dataRoot, '.mb-run'), 'utf8')).rejects.toThrow()
  })

  it('recovery request carries the legacy fingerprints up front, a normal launch does not', async () => {
    const server = await fakeRecoverableLicenseServer()
    await crashedSession(server)
    server.state.exhausted = true

    await expect(openPackageBrowser({
      packageRoot: root,
      publicKey: server.publicKey,
      machineHash: 'machine-a',
      launcher: fakeLauncher().launcher,
      fetchImpl: server.fetchImpl,
      getLegacyMachineHashes: async () => ['machine-old'],
    })).rejects.toMatchObject({ code: 'package_license_unusable_after_recovery' })

    // 服务端按激活记录判定「在本机启动过」；bind_mode none 不会回 machine_mismatch 触发重试，
    // 所以恢复请求一开始就要带上旧指纹
    expect(server.calls[0]!.body).not.toHaveProperty('legacyMachineHashes')
    expect(server.calls[1]!.body).toMatchObject({ purpose: 'recover', legacyMachineHashes: ['machine-old'] })
  })

  it('expired license: same recovery write-back, and the surfaced error still says expired', async () => {
    const server = await fakeRecoverableLicenseServer()
    await crashedSession(server)
    server.state.expired = true

    await expect(open(server.publicKey, server.fetchImpl)).rejects.toMatchObject({
      code: 'package_license_unusable_after_recovery',
      message: expect.stringContaining('expired'),
    })
    expect(server.calls[1]!.body.purpose).toBe('recover')
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Bookmarks')
  })

  it('revoked license: no recovery attempt, the original denial is thrown and the plaintext stays', async () => {
    const server = await fakeRecoverableLicenseServer()
    await crashedSession(server)
    server.state.revoked = true

    await expect(open(server.publicKey, server.fetchImpl)).rejects.toMatchObject({
      code: 'license_denied',
      serverCode: 'package_license_revoked',
    })
    expect(server.calls).toHaveLength(1)
    expect(server.calls[0]!.body).not.toHaveProperty('purpose')
    // 吊销不给数据访问权，现场不动，留给人工处置
    expect(await readFile(join(dataRoot, 'browsers/browser-1/Default/Bookmarks'), 'utf8')).toBe('unsaved-bookmark')
  })

  it('recovery denied (never launched before): the original exhausted error is thrown and the plaintext stays', async () => {
    const server = await fakeRecoverableLicenseServer()
    await crashedSession(server)
    server.state.exhausted = true
    server.state.recoverDenied = true

    await expect(open(server.publicKey, server.fetchImpl)).rejects.toMatchObject({
      code: 'license_denied',
      serverCode: 'package_license_exhausted',
    })
    expect(server.calls.map(call => call.body.purpose)).toEqual([undefined, 'recover'])
    expect(await readFile(join(dataRoot, 'browsers/browser-1/Default/Bookmarks'), 'utf8')).toBe('unsaved-bookmark')
  })

  it('a cleanly closed profile never asks for recovery even when the license is exhausted', async () => {
    const server = await fakeRecoverableLicenseServer()
    const handle = await open(server.publicKey, server.fetchImpl)
    await handle.close()
    server.calls.length = 0
    server.state.exhausted = true

    await expect(open(server.publicKey, server.fetchImpl)).rejects.toMatchObject({
      code: 'license_denied',
      serverCode: 'package_license_exhausted',
    })
    expect(server.calls).toHaveLength(1)
  })

  it('a still-usable license recovers the crash leftovers through a normal launch, not a recovery token', async () => {
    const server = await fakeRecoverableLicenseServer()
    await crashedSession(server)

    const handle = await open(server.publicKey, server.fetchImpl)
    await handle.close()
    expect(server.calls.every(call => call.body.purpose === undefined)).toBe(true)
    const index = await readPayloadIndex({ dataRoot, key, packageId: 'pkg-1' })
    expect(index.files.map(file => file.path)).toContain('browsers/browser-1/Default/Bookmarks')
  })
})

describe('packageLaunchNeedsProxyCore', () => {
  const base = { format: 1 as const, launch: {}, extensionDirs: [], sourcePlatform: 'win32' as const, sourceMachineId: 'm' }
  const VLESS = 'vless://11111111-2222-4333-8444-555555555555@node.example:443?security=tls#n'

  it('core profiles and authenticated SOCKS5 need the core', () => {
    expect(packageLaunchNeedsProxyCore({ ...base, proxyProfile: { kind: 'core', config: { protocol: 'vless', link: VLESS } } })).toBe(true)
    expect(packageLaunchNeedsProxyCore({ ...base, proxyProfile: { kind: 'endpoint', config: { server: 'socks5://h:1080', username: 'u', password: 'p' } } })).toBe(true)
    expect(packageLaunchNeedsProxyCore({ ...base, launch: { proxy: { server: 'socks5://h:1080', username: 'u', password: 'p' } }, proxyProfile: null })).toBe(true)
  })

  it('no proxy, HTTP proxies and unauthenticated SOCKS go straight to the browser', () => {
    expect(packageLaunchNeedsProxyCore({ ...base, proxyProfile: null })).toBe(false)
    expect(packageLaunchNeedsProxyCore({ ...base, launch: { proxy: { server: 'http://h:8080', username: 'u', password: 'p' } }, proxyProfile: null })).toBe(false)
    expect(packageLaunchNeedsProxyCore({ ...base, proxyProfile: { kind: 'endpoint', config: { server: 'socks5://h:1080' } } })).toBe(false)
  })
})
