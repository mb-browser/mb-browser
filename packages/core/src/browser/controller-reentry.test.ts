import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MbRuntime } from '../runtime/mb-runtime.js'
import type { BrowserLauncher } from './browser-launcher.js'
import { BrowserController } from './controller.js'
import { StartCancelledError } from './start-cancelled.js'
import { StopAbandonedError } from './stop-abandoned.js'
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

/** 启停状态机防重入（core 现有 fake launcher）。 */
describe('controller start/stop re-entry', () => {
  let root: string | undefined
  let controller: BrowserController | undefined
  let store: InMemorySyncStore
  let runtime: MbRuntime
  let launcher: BrowserLauncher
  let openSessions = 0
  let launchCount = 0
  let launchDelayMs = 0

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
    root = await mkdtemp(join(tmpdir(), 'mb-reentry-'))
    store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    runtime = {
      api,
      sync: { api } as unknown as MbRuntime['sync'],
      settings: { apiBaseUrl: 'http://test' } as unknown as MbRuntime['settings'],
    }
    openSessions = 0
    launchCount = 0
    launchDelayMs = 0
    // 在 fake launcher 外包一层：统计启动次数与仍未关闭的会话，可选启动延迟
    const base = createMockBrowserLauncher()
    launcher = {
      async launch(opts) {
        launchCount++
        if (launchDelayMs)
          await sleep(launchDelayMs)
        const session = await base.launch(opts)
        openSessions++
        let closed = false
        const markClosed = () => {
          if (!closed) {
            closed = true
            openSessions--
          }
        }
        const ctx = session.context as unknown as { close: () => Promise<void> }
        const origClose = ctx.close
        ctx.close = async () => {
          markClosed()
          await origClose()
        }
        return { ...session, close: async () => { markClosed(); await session.close() } }
      },
    }
    controller = new BrowserController({
      getRuntime: () => runtime,
      getBrowsersDir: () => root!,
      getMachineId: () => 'm',
      getPlatform: () => 'darwin',
      launcher,
      timings: {
        heartbeatIntervalMs: 30,
        takeoverPollIntervalMs: 30,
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

  it('two concurrent stops upload once and both resolve only after the upload finished', async () => {
    await setup()
    const inst = await controller!.start('b-stop2')
    await writeFile(join(root!, 'b-stop2', 'Default', 'Preferences'), 'x')
    const real = vi.mocked(runtime.api.pushSyncVersion).getMockImplementation()!
    let pushDone = false
    vi.mocked(runtime.api.pushSyncVersion).mockImplementation(async (...args) => {
      await sleep(200)
      const r = await real(...args)
      pushDone = true
      return r
    })
    const pushesBefore = vi.mocked(runtime.api.pushSyncVersion).mock.calls.length

    const first = controller!.stopInstance(inst.instanceId, { source: 'ipc' })
    await sleep(20)
    const order: string[] = []
    const second = controller!.stopInstance(inst.instanceId, { source: 'shutdown' }).then(() => order.push(`second:${pushDone}`))
    await first.then(() => order.push(`first:${pushDone}`))
    await second

    expect(vi.mocked(runtime.api.pushSyncVersion).mock.calls.length - pushesBefore).toBe(1)
    expect(order.sort()).toEqual(['first:true', 'second:true'])
    expect(controller!.getRunningInstances()).toEqual([])
  }, 30_000)

  it('skip-sync stop during a stuck upload abandons the instance instead of waiting', async () => {
    await setup()
    const inst = await controller!.start('b-stuck')
    await writeFile(join(root!, 'b-stuck', 'Default', 'Preferences'), 's')
    let releasePush: (() => void) | undefined
    vi.mocked(runtime.api.pushSyncVersion).mockImplementation(() => new Promise((_resolve, reject) => {
      releasePush = () => reject(new Error('push aborted'))
    }))
    const stuck = controller!.stopInstance(inst.instanceId, { source: 'ipc' })
    const stuckOutcome = stuck.catch(e => e)
    for (let i = 0; i < 200 && !releasePush; i++)
      await sleep(10)
    expect(releasePush).toBeDefined()

    await controller!.stopInstance(inst.instanceId, { skipSync: true, source: 'ipc' })
    expect(controller!.getRunningInstances()).toEqual([])

    // 最初等上传的那次 Stop 以「已放弃」返回（不是成功）；卡住的上传事后失败不会把实例重新标成 error
    expect(await stuckOutcome).toBeInstanceOf(StopAbandonedError)
    releasePush!()
    await sleep(20)
    expect(controller!.getRunningInstances()).toEqual([])
  }, 30_000)

  it('stopAllInstances during an upload waits for that upload instead of returning immediately', async () => {
    await setup()
    const inst = await controller!.start('b-quit')
    await writeFile(join(root!, 'b-quit', 'Default', 'Preferences'), 'q')
    const real = vi.mocked(runtime.api.pushSyncVersion).getMockImplementation()!
    let pushDone = false
    vi.mocked(runtime.api.pushSyncVersion).mockImplementation(async (...args) => {
      await sleep(200)
      const r = await real(...args)
      pushDone = true
      return r
    })
    const stop = controller!.stopInstance(inst.instanceId)
    await sleep(20)
    await controller!.stopAllInstances()
    expect(pushDone).toBe(true)
    await stop
  }, 30_000)

  it('stop during start cancels it: no upload, no open browser, no timers, lock released', async () => {
    await setup()
    launchDelayMs = 150
    const starting = controller!.start('b-cancel')
    await vi.waitFor(() => expect(launchCount).toBe(1))
    const inst = controller!.getRunningInstances().find(i => i.browserId === 'b-cancel')!
    expect(inst.status).toBe('starting')

    const pushesBefore = vi.mocked(runtime.api.pushSyncVersion).mock.calls.length
    const stageBefore = vi.mocked(runtime.api.uploadBundleStaging).mock.calls.length
    await controller!.stopInstance(inst.instanceId, { source: 'ipc' })
    await expect(starting).rejects.toBeInstanceOf(StartCancelledError)

    expect(vi.mocked(runtime.api.pushSyncVersion).mock.calls.length).toBe(pushesBefore)
    expect(vi.mocked(runtime.api.uploadBundleStaging).mock.calls.length).toBe(stageBefore)
    expect(openSessions).toBe(0)
    expect(store.getLock('b-cancel')).toBeNull()
    expect(controller!.getRunningInstances()).toEqual([])
    // 没有残留定时器：心跳 / 续期不再发生
    const hb = vi.mocked(runtime.api.heartbeat).mock.calls.length
    const renew = vi.mocked(runtime.api.renewLock).mock.calls.length
    await sleep(150)
    expect(vi.mocked(runtime.api.heartbeat).mock.calls.length).toBe(hb)
    expect(vi.mocked(runtime.api.renewLock).mock.calls.length).toBe(renew)
  }, 30_000)

  it('two concurrent starts launch exactly one browser and return the same instance', async () => {
    await setup()
    launchDelayMs = 100
    const [a, b] = await Promise.all([controller!.start('b-start2'), controller!.start('b-start2')])
    expect(launchCount).toBe(1)
    expect(a.instanceId).toBe(b.instanceId)
    expect(controller!.getRunningInstances().filter(i => i.browserId === 'b-start2')).toHaveLength(1)
    expect(openSessions).toBe(1)
  }, 30_000)

  it('start while the previous stop is uploading waits for it, then launches once', async () => {
    await setup()
    const inst = await controller!.start('b-restart')
    await writeFile(join(root!, 'b-restart', 'Default', 'Preferences'), 'r')
    const real = vi.mocked(runtime.api.pushSyncVersion).getMockImplementation()!
    let pushDone = false
    vi.mocked(runtime.api.pushSyncVersion).mockImplementation(async (...args) => {
      await sleep(150)
      const r = await real(...args)
      pushDone = true
      return r
    })
    const stop = controller!.stopInstance(inst.instanceId)
    await sleep(20)
    const next = await controller!.start('b-restart')
    expect(pushDone).toBe(true)
    expect(next.instanceId).not.toBe(inst.instanceId)
    expect(launchCount).toBe(2)
    await stop
  }, 30_000)
})
