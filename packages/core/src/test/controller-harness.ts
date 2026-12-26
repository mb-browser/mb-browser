import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import type { ApiClient } from '../api/client.js'
import type { BrowserLauncher } from '../browser/browser-launcher.js'
import { BrowserController, type BrowserControllerDeps } from '../browser/controller.js'
import type { BrowserTimings } from '../browser/timings.js'
import type { MbRuntime } from '../runtime/mb-runtime.js'
import { pullBrowserSync, uploadBrowserSync } from '../sync/version-sync.js'
import { InMemorySyncStore } from './in-memory-sync-store.js'
import { createMockBrowserLauncher } from './mock-browser-launcher.js'
import { createMockSyncApiClient } from './mock-sync-api.js'

/** 关停等待全部缩短；心跳 / 续期间隔默认拉长，避免与用例里的时序交错。 */
export const FAST_TEST_TIMINGS: Partial<BrowserTimings> = {
  heartbeatIntervalMs: 60_000,
  takeoverPollIntervalMs: 60_000,
  stopProcessWaitMs: 20,
  windowCloseFlushMaxMs: 20,
  windowCloseFlushPollMs: 5,
  windowCloseTerminateGracefulMs: 20,
  terminateGracefulMs: 20,
  contextCloseWaitMs: 20,
  postExitDelayMs: 1,
  storageSyncInitialDelayMs: 60_000,
  storageSyncIntervalMs: 60_000,
}

export interface ControllerHarness {
  root: string
  store: InMemorySyncStore
  api: ApiClient
  controller: BrowserController
  /** fake launcher 的计数；launchDelayMs / launchGate 可在用例里改。 */
  launches: { count: number, open: number, delayMs: number, gate: Promise<unknown> | null }
  browserDir: (browserId: string) => string
  /**
   * 模拟「另一台设备」：在独立目录里拉取 head、写入 files、上传，然后释放它的锁。
   * 返回推上去的版本。
   */
  pushFromOtherDevice: (browserId: string, files: Record<string, string>, mode?: 'full' | 'delta') => Promise<BrowserSyncVersion>
  cleanup: () => Promise<void>
}

/**
 * controller 用例的公共装配：假服务端 + mock API + fake launcher + 临时 browsers 目录。
 * 用例文件仍需自行 `vi.mock('./process-exit.js')`（vi.mock 按文件提升）。
 */
export async function createControllerHarness(options?: {
  timings?: Partial<BrowserTimings>
  deps?: Partial<BrowserControllerDeps>
}): Promise<ControllerHarness> {
  const root = await mkdtemp(join(tmpdir(), 'mb-controller-'))
  const store = new InMemorySyncStore()
  const api = createMockSyncApiClient(store)
  const runtime: MbRuntime = {
    api,
    sync: { api } as unknown as MbRuntime['sync'],
    settings: { apiBaseUrl: 'http://test' } as unknown as MbRuntime['settings'],
  }
  const launches: ControllerHarness['launches'] = { count: 0, open: 0, delayMs: 0, gate: null }
  const base = createMockBrowserLauncher()
  const launcher: BrowserLauncher = {
    async launch(opts) {
      launches.count++
      if (launches.delayMs)
        await new Promise(resolve => setTimeout(resolve, launches.delayMs))
      if (launches.gate)
        await launches.gate
      const session = await base.launch(opts)
      launches.open++
      let closed = false
      const markClosed = () => {
        if (!closed) {
          closed = true
          launches.open--
        }
      }
      const ctx = session.context as unknown as { close: () => Promise<void> }
      const origClose = ctx.close
      ctx.close = async () => {
        markClosed()
        await origClose()
      }
      return {
        ...session,
        close: async () => {
          markClosed()
          await session.close()
        },
      }
    },
  }
  const controller = new BrowserController({
    getRuntime: () => runtime,
    getBrowsersDir: () => root,
    getMachineId: () => 'test-machine',
    getPlatform: () => 'darwin',
    launcher,
    timings: { ...FAST_TEST_TIMINGS, ...options?.timings },
    ...options?.deps,
  })

  const otherRoots: string[] = []
  let otherSeq = 0

  return {
    root,
    store,
    api,
    controller,
    launches,
    browserDir: browserId => join(root, browserId),
    async pushFromOtherDevice(browserId, files, mode) {
      const dir = await mkdtemp(join(tmpdir(), 'mb-other-device-'))
      otherRoots.push(dir)
      const instanceId = `other-device-${++otherSeq}`
      await pullBrowserSync({ api, browserId, browserDir: dir })
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(dirname(join(dir, rel)), { recursive: true })
        await writeFile(join(dir, rel), body)
      }
      const hadHead = store.getHead(browserId) !== null
      const version = await uploadBrowserSync({
        api,
        browserId,
        instanceId,
        browserDir: dir,
        mode: mode ?? (hadHead ? 'delta' : 'full'),
      })
      store.releaseLock(browserId, instanceId)
      return version
    },
    async cleanup() {
      store.clearFaults()
      for (const inst of controller.getRunningInstances())
        await controller.stopInstance(inst.instanceId, { skipSync: true }).catch(() => {})
      await rm(root, { recursive: true, force: true })
      for (const dir of otherRoots)
        await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 读目录里的同步范围文件为 `{ 相对路径: 内容 }`（断言「内容等于 head」用）。 */
export async function readTextFiles(dir: string, relPaths: string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {}
  for (const rel of relPaths)
    out[rel] = await readFile(join(dir, rel), 'utf8').catch(() => null)
  return out
}
