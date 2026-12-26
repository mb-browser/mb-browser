import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MbRuntime } from '../runtime/mb-runtime.js'
import { createBundleTarGzip } from '../sync/bundle-tar.js'
import { buildBrowserManifest } from '../sync/browser-manifest.js'
import { SyncConflictError } from '../sync/sync-conflict.js'
import { SyncPullFailedError } from '../sync/sync-pull-error.js'
import { ApiHttpError } from '../api/client.js'
import { BrowserController } from './controller.js'
import { createMockBrowserLauncher } from '../test/mock-browser-launcher.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'

// Windows 上进程查询走 PowerShell CIM（每次 1-3s）；mock launcher 没有真实进程，
// 直接短路进程探测，避免每个用例被系统扫描拖慢。
vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const E2E_MARKER = 'conflict-session-marker'

async function simulateBrowse(browserDir: string): Promise<void> {
  const defaultDir = join(browserDir, 'Default')
  await writeFile(join(defaultDir, 'Last Session'), 'session-data')
  await writeFile(
    join(defaultDir, 'Preferences'),
    JSON.stringify({ marker: E2E_MARKER }),
  )
}

describe('controller sync conflict', () => {
  let browsersRoot: string | undefined
  let store: InMemorySyncStore
  let runtime: MbRuntime
  let controller: BrowserController | undefined

  afterEach(async () => {
    vi.useRealTimers()
    const current = controller
    const root = browsersRoot
    // 先解绑变量：防止迟到的清理删除下一个用例的目录
    controller = undefined
    browsersRoot = undefined
    if (current) {
      // 强制 abandoned 清理，避免 error 实例重试上传拖住 hook
      for (const inst of current.getRunningInstances())
        await current.stopInstance(inst.instanceId, { skipSync: true }).catch(() => {})
    }
    if (root)
      await rm(root, { recursive: true, force: true })
  }, 60_000)

  async function setup(): Promise<void> {
    browsersRoot = await mkdtemp(join(tmpdir(), 'mb-conflict-controller-'))
    store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    runtime = {
      api,
      sync: { api } as unknown as MbRuntime['sync'],
      settings: { apiBaseUrl: 'http://test' } as unknown as MbRuntime['settings'],
    }
    controller = new BrowserController({
      getRuntime: () => runtime,
      getBrowsersDir: () => browsersRoot!,
      getMachineId: () => 'conflict-machine',
      getPlatform: () => 'darwin',
      launcher: createMockBrowserLauncher(),
      // 短 timings，避免每个用例为关停等待 20s
      timings: {
        heartbeatIntervalMs: 50,
        takeoverPollIntervalMs: 50,
        stopProcessWaitMs: 50,
        windowCloseFlushMaxMs: 50,
        windowCloseFlushPollMs: 10,
        windowCloseTerminateGracefulMs: 50,
        terminateGracefulMs: 50,
        contextCloseWaitMs: 50,
        postExitDelayMs: 1,
        storageSyncInitialDelayMs: 50,
        storageSyncIntervalMs: 200,
      },
    })
  }

  async function seedHead(browserId: string): Promise<string> {
    const first = await controller!.start(browserId)
    await simulateBrowse(join(browsersRoot!, browserId))
    await controller!.stopInstance(first.instanceId)
    const head = await runtime.api.getSyncHead(browserId)
    expect(head).not.toBeNull()
    return head!.version
  }

  /**
   * 模拟另一端上传一个 full 版本。
   * parentVersion 为 null 时走 force（不会被 pull 使用）；
   * 传真实 parent 时 pull 可沿链应用。
   */
  function pushRemoteFull(
    browserId: string,
    files: BrowserSyncVersion['files'],
    bundle?: Uint8Array,
    parentVersion: string | null = null,
  ): BrowserSyncVersion {
    if (bundle)
      store.putBundle(browserId, bundle)
    const previous = store.getHead(browserId)
    const version: BrowserSyncVersion = {
      version: 'remote-v2',
      parentVersion,
      type: 'full',
      browserId,
      lastFullVersion: 'remote-v2',
      lastFullAt: '2026-11-21T10:00:00.000Z',
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      uploadedBytes: 0,
      createdAt: '2026-11-21T10:00:00.000Z',
      files,
      deleted: [],
    }
    store.pushVersion(version, { force: parentVersion === null })
    expect(previous).not.toBeNull()
    return version
  }

  it('aborts startup with SyncConflictError, keeps local files and releases the lock', async () => {
    await setup()
    const browserId = 'conflict-abort'
    const browserDir = join(browsersRoot!, browserId)
    await seedHead(browserId)

    await writeFile(join(browserDir, 'Default', 'Preferences'), JSON.stringify({ marker: 'local-edit' }))
    pushRemoteFull(browserId, {})

    await expect(controller!.start(browserId)).rejects.toBeInstanceOf(SyncConflictError)
    expect(await readFile(join(browserDir, 'Default', 'Preferences'), 'utf8')).toContain('local-edit')
    expect(store.getLock(browserId)).toBeNull()
  }, 60_000)

  it('use_local forces a full push and starts from the local state', async () => {
    await setup()
    const browserId = 'conflict-local'
    const browserDir = join(browsersRoot!, browserId)
    await seedHead(browserId)

    await writeFile(join(browserDir, 'Default', 'Preferences'), JSON.stringify({ marker: 'local-keep' }))
    pushRemoteFull(browserId, {})

    const instance = await controller!.start(browserId, {}, { conflictPolicy: 'use_local' })
    expect(instance.status).toBe('running')

    const head = store.getHead(browserId)
    expect(head?.version).not.toBe('remote-v2')
    expect(store.getVersion(browserId, head!.version)?.type).toBe('full')

    await controller!.stopInstance(instance.instanceId)
  }, 60_000)

  it('use_cloud pulls the remote bundle and prunes local-only files', async () => {
    await setup()
    const browserId = 'conflict-cloud'
    const browserDir = join(browsersRoot!, browserId)
    await seedHead(browserId)

    const remoteDir = await mkdtemp(join(tmpdir(), 'mb-conflict-remote-'))
    await mkdir(join(remoteDir, 'Default'), { recursive: true })
    await writeFile(join(remoteDir, 'Default', 'Preferences'), JSON.stringify({ marker: 'remote-keep' }))
    const tarPath = join(remoteDir, 'remote.tar.gz')
    await createBundleTarGzip(remoteDir, tarPath)
    const bundle = await readFile(tarPath)
    await rm(tarPath, { force: true })

    const files = await buildBrowserManifest(remoteDir)
    // 真实服务端 full 上传也会写 sync/objects；delta pull 需要能取到对象
    for (const [relPath, entry] of Object.entries(files))
      store.putObject(browserId, entry.hash, new Uint8Array(await readFile(join(remoteDir, relPath))))

    const previousHead = store.getHead(browserId)!
    pushRemoteFull(browserId, files, bundle, previousHead.version)

    await writeFile(join(browserDir, 'Default', 'Preferences'), JSON.stringify({ marker: 'local-lost' }))
    await writeFile(join(browserDir, 'stale.txt'), 'stale')

    const instance = await controller!.start(browserId, {}, { conflictPolicy: 'use_cloud' })
    expect(instance.status).toBe('running')

    expect(await readFile(join(browserDir, 'Default', 'Preferences'), 'utf8')).toContain('remote-keep')
    await expect(stat(join(browserDir, 'stale.txt'))).rejects.toThrow()

    await controller!.stopInstance(instance.instanceId)
    await rm(remoteDir, { recursive: true, force: true })
  }, 60_000)

  it('releases the lock even when the stop upload fails', async () => {
    await setup()
    const browserId = 'conflict-stop-fail'
    const instance = await controller!.start(browserId)
    await simulateBrowse(join(browsersRoot!, browserId))

    vi.spyOn(runtime.api, 'pushSyncVersion')
      .mockRejectedValueOnce(new Error('API 409: parentVersion does not match head'))

    await expect(controller!.stopInstance(instance.instanceId)).rejects.toThrow('parentVersion')
    expect(store.getLock(browserId)).toBeNull()
  }, 60_000)

  it('marks lockLost and disables uploads when renewal reports lock_lost', async () => {
    await setup()
    const browserId = 'conflict-lock-lost'
    // 定时器必须在 start 注册 heartbeat 之前接管
    vi.useFakeTimers()
    const instance = await controller!.start(browserId)

    // 单纯删锁行（过期被清）会被恢复；被接管 = 锁到了别人手里
    store.dropLock(browserId)
    store.acquireLock(browserId, 'other-device', 600)
    // heartbeatIntervalMs=50：推进一个周期即可触发 renew → lock_lost
    await vi.advanceTimersByTimeAsync(200)

    const running = controller!.getRunningInstances()
      .find(item => item.instanceId === instance.instanceId)
    expect(running?.lockLost).toBe(true)
    expect(running?.skipUploadOnStop).toBe(true)

    vi.useRealTimers()
    await controller!.stopInstance(instance.instanceId)
  }, 60_000)

  it('forkLocalBrowser copies local data, clears the baseline and pushes a new head', async () => {
    await setup()
    const browserId = 'conflict-fork'
    await seedHead(browserId)

    const forked = await controller!.forkLocalBrowser(browserId, { name: 'Fork A' })
    expect(forked.id).not.toBe(browserId)

    const forkedDir = join(browsersRoot!, forked.id)
    expect(await readFile(join(forkedDir, 'Default', 'Preferences'), 'utf8')).toContain(E2E_MARKER)

    // force 上传会写新 baseline：它必须指向副本自己的 head，而不是源 Browser
    const head = store.getHead(forked.id)
    expect(head).not.toBeNull()
    const baseline = JSON.parse(await readFile(join(forkedDir, '.mb-sync-state.json'), 'utf8')) as { version: string }
    expect(baseline.version).toBe(head!.version)
  }, 60_000)

  it('resolveSyncConflict(local) overwrites the remote head with a full version', async () => {
    await setup()
    const browserId = 'conflict-resolve-local'
    const browserDir = join(browsersRoot!, browserId)
    await seedHead(browserId)

    await writeFile(join(browserDir, 'Default', 'Preferences'), JSON.stringify({ marker: 'resolve-local' }))
    pushRemoteFull(browserId, {})

    await controller!.resolveSyncConflict(browserId, 'local')
    const head = store.getHead(browserId)
    expect(head?.version).not.toBe('remote-v2')
    expect(store.getVersion(browserId, head!.version)?.type).toBe('full')
  }, 60_000)

  describe('pull failures abort start', () => {
    it('head read 500 → start fails with sync_pull_failed and releases the lock', async () => {
      await setup()
      const browserId = 'p21-head-500'
      await seedHead(browserId)
      vi.mocked(runtime.api.getSyncHead).mockRejectedValueOnce(new ApiHttpError(500, 'boom', 'internal_error'))

      const err = await controller!.start(browserId).catch(e => e)
      expect(err).toBeInstanceOf(SyncPullFailedError)
      expect(err.code).toBe('sync_pull_failed')
      expect(store.getLock(browserId)).toBeNull()
    }, 60_000)

    it('bundle download timeout on an empty local dir → start fails instead of launching blank', async () => {
      await setup()
      const browserId = 'p21-bundle-timeout'
      await seedHead(browserId)
      // 换一台「新机器」：本地目录清空，只能走 full pull
      await rm(join(browsersRoot!, browserId), { recursive: true, force: true })
      vi.mocked(runtime.api.downloadBundle).mockRejectedValue(new Error('The operation was aborted due to timeout'))
      const pushSpy = vi.mocked(runtime.api.pushSyncVersion)
      const pushesBefore = pushSpy.mock.calls.length

      await expect(controller!.start(browserId)).rejects.toBeInstanceOf(SyncPullFailedError)
      expect(store.getLock(browserId)).toBeNull()
      expect(pushSpy.mock.calls.length).toBe(pushesBefore)
    }, 60_000)

    it('keep-cloud resolution whose pull fails leaves the shadow and local files untouched', async () => {
      await setup()
      const browserId = 'p21-keep-cloud-fail'
      const browserDir = join(browsersRoot!, browserId)
      await seedHead(browserId)
      await writeFile(join(browserDir, 'Default', 'Preferences'), JSON.stringify({ marker: 'local-edit' }))
      const shadowBefore = await readFile(join(browserDir, '.mb-sync-state.json'), 'utf8')
      vi.mocked(runtime.api.downloadBundle).mockRejectedValue(new Error('network down'))

      await expect(controller!.resolveSyncConflict(browserId, 'cloud')).rejects.toThrow(/network down/)
      expect(await readFile(join(browserDir, '.mb-sync-state.json'), 'utf8')).toBe(shadowBefore)
      expect(await readFile(join(browserDir, 'Default', 'Preferences'), 'utf8')).toContain('local-edit')
    }, 60_000)
  })
})
