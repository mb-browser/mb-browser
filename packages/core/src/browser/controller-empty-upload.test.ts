import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createControllerHarness, readTextFiles, type ControllerHarness } from '../test/controller-harness.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const CLOUD = { 'Default/Cookies': 'cloud-cookies', 'Default/Preferences': 'cloud-prefs' }

/** 云端已有数据时，空的本机目录不能通过强制上传 / 分叉成为 head。 */
describe('an empty local profile never becomes the head', () => {
  let h: ControllerHarness | undefined

  afterEach(async () => {
    const current = h
    h = undefined
    await current?.cleanup()
    vi.restoreAllMocks()
  }, 60_000)

  async function cloudOnly(browserId: string) {
    h = await createControllerHarness()
    const version = await h.pushFromOtherDevice(browserId, CLOUD)
    vi.mocked(h.api.acquireLock).mockClear()
    vi.mocked(h.api.pushSyncVersion).mockClear()
    vi.mocked(h.api.uploadBundleStaging).mockClear()
    return version
  }

  it('force upload with no local directory is refused before any lock or write; head is unchanged', async () => {
    const v1 = await cloudOnly('ra3-missing')
    await expect(h!.controller.forceUploadBrowser('ra3-missing')).rejects.toMatchObject({ code: 'local_profile_empty' })
    await expect(h!.controller.resolveSyncConflict('ra3-missing', 'local')).rejects.toMatchObject({ code: 'local_profile_empty' })

    expect(h!.store.getHead('ra3-missing')?.version).toBe(v1.version)
    expect(Object.keys(h!.store.getVersion('ra3-missing', v1.version)!.files).sort()).toEqual(Object.keys(CLOUD).sort())
    expect(vi.mocked(h!.api.acquireLock)).not.toHaveBeenCalled()
    expect(vi.mocked(h!.api.uploadBundleStaging)).not.toHaveBeenCalled()
    expect(vi.mocked(h!.api.pushSyncVersion)).not.toHaveBeenCalled()
    // 不再顺手建出空目录
    await expect(stat(h!.browserDir('ra3-missing'))).rejects.toThrow()
  }, 30_000)

  it('force upload of an existing but empty profile directory is refused too', async () => {
    const v1 = await cloudOnly('ra3-empty')
    await mkdir(join(h!.browserDir('ra3-empty'), 'Default'), { recursive: true })
    await expect(h!.controller.forceUploadBrowser('ra3-empty')).rejects.toMatchObject({ code: 'local_profile_empty' })
    expect(h!.store.getHead('ra3-empty')?.version).toBe(v1.version)
    expect(vi.mocked(h!.api.pushSyncVersion)).not.toHaveBeenCalled()
  }, 30_000)

  it('force upload still works when this machine has data', async () => {
    const v1 = await cloudOnly('ra3-data')
    const dir = h!.browserDir('ra3-data')
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), 'mine')
    const version = await h!.controller.forceUploadBrowser('ra3-data')
    expect(version.version).not.toBe(v1.version)
    expect(h!.store.getHead('ra3-data')?.version).toBe(version.version)
    expect(h!.store.getLock('ra3-data')).toBeNull()
  }, 30_000)

  it('fork without local data keeps the server-side clone; starting it pulls the source cloud data', async () => {
    await cloudOnly('ra3-fork-src')
    const clone = await h!.controller.forkLocalBrowser('ra3-fork-src', { name: 'copy' })
    const cloneHead = h!.store.getHead(clone.id)
    expect(cloneHead).not.toBeNull()
    // 没有把空目录推上去
    expect(vi.mocked(h!.api.pushSyncVersion)).not.toHaveBeenCalled()

    const inst = await h!.controller.start(clone.id)
    expect(await readTextFiles(h!.browserDir(clone.id), Object.keys(CLOUD))).toEqual(CLOUD)
    await h!.controller.stopInstance(inst.instanceId, { skipSync: true })
  }, 30_000)

  it('fork with local data still uploads the local state to the new browser', async () => {
    await cloudOnly('ra3-fork-local')
    const first = await h!.controller.start('ra3-fork-local')
    await h!.controller.stopInstance(first.instanceId, { skipSync: true })
    await writeFile(join(h!.browserDir('ra3-fork-local'), 'Default', 'Preferences'), 'local-edit')

    const clone = await h!.controller.forkLocalBrowser('ra3-fork-local')
    const head = h!.store.getHead(clone.id)!
    const files = h!.store.getVersion(clone.id, head.version)!.files
    expect(Object.keys(files)).toContain('Default/Preferences')
    expect(await readTextFiles(h!.browserDir(clone.id), ['Default/Preferences'])).toEqual({ 'Default/Preferences': 'local-edit' })
    expect(h!.store.getLock(clone.id)).toBeNull()
  }, 30_000)

  it('a start that fails to get the lock leaves no empty directory behind', async () => {
    await cloudOnly('ra3-locked')
    h!.store.acquireLock('ra3-locked', 'someone-else', 600)
    await expect(h!.controller.start('ra3-locked')).rejects.toMatchObject({ code: 'lock_held' })
    await expect(stat(h!.browserDir('ra3-locked'))).rejects.toThrow()
  }, 30_000)
})
