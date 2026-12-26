import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MbRuntime } from '../runtime/mb-runtime.js'
import { ApiHttpError } from '../api/client.js'
import { SyncLockLostError } from '../sync/lock-keeper.js'
import { BrowserController } from './controller.js'
import { createMockBrowserLauncher } from '../test/mock-browser-launcher.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** controller 在整个持锁期间续期（启动拉取、Stop 上传、强制上传）。 */
describe('controller lock keeping', () => {
  let root: string | undefined
  let controller: BrowserController | undefined
  let store: InMemorySyncStore
  let runtime: MbRuntime
  let launcher: ReturnType<typeof createMockBrowserLauncher>

  afterEach(async () => {
    const c = controller
    controller = undefined
    if (c) {
      for (const inst of c.getRunningInstances())
        await c.stopInstance(inst.instanceId, { skipSync: true }).catch(() => {})
    }
    if (root)
      await rm(root, { recursive: true, force: true })
    root = undefined
    vi.restoreAllMocks()
  }, 60_000)

  async function setup() {
    root = await mkdtemp(join(tmpdir(), 'mb-lock-controller-'))
    store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    runtime = {
      api,
      sync: { api } as unknown as MbRuntime['sync'],
      settings: { apiBaseUrl: 'http://test' } as unknown as MbRuntime['settings'],
    }
    launcher = createMockBrowserLauncher()
    vi.spyOn(launcher, 'launch')
    controller = new BrowserController({
      getRuntime: () => runtime,
      getBrowsersDir: () => root!,
      getMachineId: () => 'm',
      getPlatform: () => 'darwin',
      launcher,
      timings: {
        // 心跳 / 续期间隔 40ms；其余关停等待缩短
        heartbeatIntervalMs: 40,
        takeoverPollIntervalMs: 10_000,
        stopProcessWaitMs: 20,
        windowCloseFlushMaxMs: 20,
        windowCloseFlushPollMs: 5,
        windowCloseTerminateGracefulMs: 20,
        terminateGracefulMs: 20,
        contextCloseWaitMs: 20,
        postExitDelayMs: 1,
        storageSyncInitialDelayMs: 60_000,
        storageSyncIntervalMs: 60_000,
      },
    })
  }

  it('keeps renewing while the Stop upload is slow (heartbeat already stopped)', async () => {
    await setup()
    const inst = await controller!.start('b-slow')
    await writeFile(join(root!, 'b-slow', 'Default', 'Preferences'), 'x')
    const real = vi.mocked(runtime.api.pushSyncVersion).getMockImplementation()!
    let renewsDuringPush = 0
    vi.mocked(runtime.api.pushSyncVersion).mockImplementation(async (...args) => {
      const before = vi.mocked(runtime.api.renewLock).mock.calls.length
      await sleep(400)
      renewsDuringPush = vi.mocked(runtime.api.renewLock).mock.calls.length - before
      return real(...args)
    })
    await controller!.stopInstance(inst.instanceId)
    expect(renewsDuringPush).toBeGreaterThanOrEqual(3)
    expect(store.getLock('b-slow')).toBeNull()
    // 释放后不再续期
    const after = vi.mocked(runtime.api.renewLock).mock.calls.length
    await sleep(150)
    expect(vi.mocked(runtime.api.renewLock).mock.calls.length).toBe(after)
  }, 30_000)

  it('lock lost during the Stop upload → no push, instance marked lockLost, error is lock_lost', async () => {
    await setup()
    const inst = await controller!.start('b-lost')
    await writeFile(join(root!, 'b-lost', 'Default', 'Preferences'), 'y')
    const realStage = vi.mocked(runtime.api.uploadBundleStaging).getMockImplementation()!
    const realObj = vi.mocked(runtime.api.uploadSyncObject).getMockImplementation()!
    // 上传开始后被接管：锁被别人拿走，续期返回 lock_lost（单纯删锁行会被下一次写入隐式拿回，必须有新持有者）
    vi.mocked(runtime.api.uploadBundleStaging).mockImplementation(async (...args) => {
      const result = await realStage(...args)
      store.dropLock('b-lost')
      store.acquireLock('b-lost', 'other-device', 600)
      return result
    })
    vi.mocked(runtime.api.uploadSyncObject).mockImplementation(async (...args) => {
      await sleep(100)
      return realObj(...args)
    })
    const pushesBefore = vi.mocked(runtime.api.pushSyncVersion).mock.calls.length

    const err = await controller!.stopInstance(inst.instanceId).catch(e => e)
    expect(err).toBeInstanceOf(SyncLockLostError)
    expect(vi.mocked(runtime.api.pushSyncVersion).mock.calls.length).toBe(pushesBefore)
    const state = controller!.getRunningInstances().find(i => i.instanceId === inst.instanceId)
    expect(state?.lockLost).toBe(true)
    // 之后的 Stop 走放弃路径，不再上传
    await controller!.stopInstance(inst.instanceId)
    expect(vi.mocked(runtime.api.pushSyncVersion).mock.calls.length).toBe(pushesBefore)
  }, 30_000)

  it('start removes a legacy browserDir/.proxy-core and the proxy dir lives outside browserDir', async () => {
    await setup()
    const { mkdir, stat } = await import('node:fs/promises')
    const { proxyCoreRuntimeDir } = await import('./proxy-core.js')
    await mkdir(join(root!, 'b-legacy', '.proxy-core'), { recursive: true })
    await writeFile(join(root!, 'b-legacy', '.proxy-core', 'config.json'), '{"secret":1}')
    const inst = await controller!.start('b-legacy')
    await expect(stat(join(root!, 'b-legacy', '.proxy-core'))).rejects.toThrow()
    const dir = proxyCoreRuntimeDir(root!, inst.instanceId)
    expect(dir.startsWith(join(root!, 'b-legacy'))).toBe(false)
    await controller!.stopInstance(inst.instanceId, { skipSync: true })
  }, 30_000)

  it('renews during a slow start pull and aborts the start if the lock is lost mid-pull', async () => {
    await setup()
    // 先有一个云端 head，让新目录走全量拉取
    const first = await controller!.start('b-pull')
    await controller!.stopInstance(first.instanceId)
    await rm(join(root!, 'b-pull'), { recursive: true, force: true })

    const realDl = vi.mocked(runtime.api.downloadBundle).getMockImplementation()!
    vi.mocked(runtime.api.downloadBundle).mockImplementation(async (...args) => {
      await sleep(300)
      return realDl(...args)
    })
    const renewBefore = vi.mocked(runtime.api.renewLock).mock.calls.length
    const second = await controller!.start('b-pull')
    expect(vi.mocked(runtime.api.renewLock).mock.calls.length - renewBefore).toBeGreaterThanOrEqual(3)
    await controller!.stopInstance(second.instanceId, { skipSync: true })

    await rm(join(root!, 'b-pull'), { recursive: true, force: true })
    vi.mocked(runtime.api.renewLock).mockRejectedValue(new ApiHttpError(409, 'lost', 'lock_lost'))
    const launches = vi.mocked(launcher.launch).mock.calls.length
    await expect(controller!.start('b-pull')).rejects.toBeInstanceOf(SyncLockLostError)
    expect(vi.mocked(launcher.launch).mock.calls.length).toBe(launches)
  }, 30_000)
})
