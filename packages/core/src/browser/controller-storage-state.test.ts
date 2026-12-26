import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createControllerHarness, type ControllerHarness } from '../test/controller-harness.js'
import { pendingStorageStatePath } from '../sync/pending-storage-state.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true })
    await writeFile(join(dir, rel), body)
  }
}

const exists = (path: string) => access(path).then(() => true, () => false)
const prefs = (marker: string) => JSON.stringify({ profile: { exit_type: 'Normal' }, marker })
const OLD_STATE = { cookies: [{ name: 'other-device', value: 'v', domain: 'example.com', path: '/' }], origins: [] }

let h: ControllerHarness | undefined

afterEach(async () => {
  const current = h
  h = undefined
  await current?.cleanup()
  vi.restoreAllMocks()
}, 60_000)

describe('stop stages storage-state with the version it pushes', () => {
  it('push rejected → the cloud storage-state still belongs to the cloud profile', async () => {
    h = await createControllerHarness()
    const { controller, api, store } = h
    store.putStorageState('b-m6', OLD_STATE)

    const inst = await controller.start('b-m6')
    await writeTree(h.browserDir('b-m6'), { 'Default/Preferences': prefs('local') })

    store.failNth('push', 1, new Error('injected push failure'))
    await expect(controller.stopInstance(inst.instanceId)).rejects.toThrow()

    // Stop 不再直接覆盖正式 storage-state；push 失败时暂存不被提升
    expect(vi.mocked(api.uploadStorageState).mock.calls.length).toBe(0)
    expect(vi.mocked(api.uploadStorageStateStaging).mock.calls.length).toBe(1)
    expect(store.getStorageState('b-m6')).toEqual(OLD_STATE)
  }, 30_000)

  it('push accepted → the staged storage-state is promoted together with the head', async () => {
    h = await createControllerHarness()
    const { controller, api, store } = h
    store.putStorageState('b-m6ok', OLD_STATE)

    const inst = await controller.start('b-m6ok')
    await writeTree(h.browserDir('b-m6ok'), { 'Default/Preferences': prefs('local') })
    await controller.stopInstance(inst.instanceId)

    const head = store.getHead('b-m6ok')
    expect(head).not.toBeNull()
    const [, stagedVersion] = vi.mocked(api.uploadStorageStateStaging).mock.calls[0]!
    expect(stagedVersion).toBe(head!.version)
    expect(vi.mocked(api.uploadStorageState).mock.calls.length).toBe(0)
    expect(store.getStorageState('b-m6ok')).toEqual({
      cookies: [{ name: 'e2e', value: 'session', domain: 'example.com', path: '/' }],
      origins: [],
    })
  }, 30_000)

  it('push failed → the captured state survives on disk and a later force upload carries it', async () => {
    h = await createControllerHarness()
    const { controller, store } = h
    store.putStorageState('b-m6retry', OLD_STATE)

    const inst = await controller.start('b-m6retry')
    await writeTree(h.browserDir('b-m6retry'), { 'Default/Preferences': prefs('local') })
    store.failNth('push', 1, new Error('injected push failure'))
    await expect(controller.stopInstance(inst.instanceId)).rejects.toThrow()
    expect(await exists(pendingStorageStatePath(h.browserDir('b-m6retry')))).toBe(true)
    expect(store.getStorageState('b-m6retry')).toEqual(OLD_STATE)

    // 强制上传没有窗口可采集，必须带上 Stop 时留下的那份
    const version = await controller.forceUploadBrowser('b-m6retry')
    expect(store.getHead('b-m6retry')!.version).toBe(version.version)
    expect(store.getStorageState('b-m6retry')).toEqual({
      cookies: [{ name: 'e2e', value: 'session', domain: 'example.com', path: '/' }],
      origins: [],
    })
    expect(await exists(pendingStorageStatePath(h.browserDir('b-m6retry')))).toBe(false)
  }, 30_000)

  it('the pending file is never part of the synced profile', async () => {
    const { shouldExcludeBrowserSyncPath } = await import('../sync/exclude-paths.js')
    expect(shouldExcludeBrowserSyncPath('.mb-pending-storage-state.json')).toBe(true)
    expect(shouldExcludeBrowserSyncPath('.mb-pending-storage-state.json.tmp-1234')).toBe(true)
  })
})
