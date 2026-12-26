import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MbRuntime } from '../runtime/mb-runtime.js'
import { BrowserController } from './controller.js'
import { hasSavedSessionData } from './browser-restore.js'
import { createMockBrowserLauncher } from '../test/mock-browser-launcher.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'

// mock launcher 没有真实进程；短路 PowerShell 进程扫描（Windows 上每次 1-3s）
vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const E2E_MARKER = 'e2e-session-marker-42'

async function simulateBrowse(browserDir: string): Promise<void> {
  const defaultDir = join(browserDir, 'Default')
  await writeFile(join(defaultDir, 'Last Session'), 'session-data')
  await writeFile(
    join(defaultDir, 'Preferences'),
    JSON.stringify({ e2e_marker: E2E_MARKER, restore_on_startup: 4 }),
  )
}

async function wipeLocalBrowser(browserDir: string): Promise<void> {
  const entries = await readdir(browserDir)
  await Promise.all(entries.map(name => rm(join(browserDir, name), { recursive: true, force: true })))
}

describe('browser lifecycle e2e', () => {
  let browsersRoot: string | undefined
  let store: InMemorySyncStore
  let runtime: MbRuntime
  let controller: BrowserController | undefined

  afterEach(async () => {
    if (controller) {
      await controller.stopAllInstances().catch(() => {})
    }
    if (browsersRoot)
      await rm(browsersRoot, { recursive: true, force: true })
  })

  async function setup(): Promise<void> {
    browsersRoot = await mkdtemp(join(tmpdir(), 'mb-browser-e2e-'))
    store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    runtime = { api, sync: { api } as MbRuntime['sync'], settings: { apiBaseUrl: 'http://test' } as MbRuntime['settings'] }

    controller = new BrowserController({
      getRuntime: () => runtime,
      getBrowsersDir: () => browsersRoot,
      getMachineId: () => 'e2e-machine',
      getPlatform: () => 'darwin',
      launcher: createMockBrowserLauncher(),
      // 测试不等待真实进程/刷盘窗口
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

  it('launch → browse → stop → start restores session and sync status', async () => {
    await setup()
    const browserId = 'browser-e2e-1'

    const first = await controller.start(browserId)
    expect(first.status).toBe('running')

    await simulateBrowse(join(browsersRoot, browserId))
    await controller.stopInstance(first.instanceId)

    const statusAfterStop = await runtime.api.getSyncStatus(browserId)
    expect(statusAfterStop.head).not.toBeNull()
    expect(statusAfterStop.head?.type).toBe('full')
    expect(statusAfterStop.materialized).toBe(true)
    expect(statusAfterStop.bundleSize).toBeGreaterThan(0)
    expect(statusAfterStop.versionCount).toBe(1)

    expect(await hasSavedSessionData(join(browsersRoot, browserId))).toBe(true)

    await wipeLocalBrowser(join(browsersRoot, browserId))

    const second = await controller.start(browserId)
    expect(second.status).toBe('running')

    const prefs = await readFile(join(browsersRoot, browserId, 'Default', 'Preferences'), 'utf8')
    expect(prefs).toContain(E2E_MARKER)
    expect(await hasSavedSessionData(join(browsersRoot, browserId))).toBe(true)

    const statusAfterPull = await runtime.api.getSyncStatus(browserId)
    expect(statusAfterPull.head?.version).toBe(statusAfterStop.head?.version)

    await controller.stopInstance(second.instanceId)
  }, 60_000)

  it('second stop uploads delta when browser changes slightly', async () => {
    await setup()
    const browserId = 'browser-e2e-2'
    const browserDir = join(browsersRoot, browserId)

    const first = await controller.start(browserId)
    await simulateBrowse(browserDir)
    await controller.stopInstance(first.instanceId)

    const second = await controller.start(browserId)
    await writeFile(
      join(browserDir, 'Default', 'Preferences'),
      JSON.stringify({ e2e_marker: E2E_MARKER, visit_count: 2 }),
    )
    await controller.stopInstance(second.instanceId)

    const status = await runtime.api.getSyncStatus(browserId)
    expect(status.head?.type).toBe('delta')
    expect(status.head?.deltaCountSinceLastFull).toBe(1)
    expect(status.versionCount).toBe(2)
    expect(status.objectCount).toBeGreaterThan(0)
  }, 60_000)
})
