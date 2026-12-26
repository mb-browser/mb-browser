import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { API_ROUTES } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiHttpError } from '../api/client.js'
import { createControllerHarness, type ControllerHarness } from '../test/controller-harness.js'
import { loadLocalSyncState } from '../sync/local-sync-state.js'
import { UnsafeLocalIdError } from '../sync/safe-path.js'
import { pullBrowserSync } from '../sync/version-sync.js'
import { LaunchConfigError } from './controller.js'
import { MB_COOKIE_PLATFORM_FILE } from './portable-auth.js'
import { StopAbandonedError } from './stop-abandoned.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function gate(): { promise: Promise<void>, open: () => void } {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true })
    await writeFile(join(dir, rel), body)
  }
}

const exists = (path: string) => access(path).then(() => true, () => false)
const prefs = (exitType: string, marker = '') => JSON.stringify({ profile: { exit_type: exitType }, marker })

let h: ControllerHarness | undefined

afterEach(async () => {
  const current = h
  h = undefined
  await current?.cleanup()
  vi.restoreAllMocks()
}, 60_000)

describe('launch config failure aborts the launch', () => {
  it('launch secrets fail once → launchBrowser rejects and the launcher is never called', async () => {
    h = await createControllerHarness()
    const { controller, api, launches, store } = h
    vi.mocked(api.getBrowserLaunchSecrets).mockRejectedValueOnce(new Error('read ECONNRESET'))

    const err = await controller.launchBrowser('b-h1').catch(e => e)
    expect(err).toBeInstanceOf(LaunchConfigError)
    expect(err.code).toBe('launch_config_failed')
    expect(launches.count).toBe(0)
    expect(controller.getRunningInstances()).toEqual([])
    expect(store.getLock('b-h1')).toBeNull()

    // 可重试：下一次配置取到了就正常启动
    const inst = await controller.launchBrowser('b-h1')
    expect(inst.status).toBe('running')
    expect(launches.count).toBe(1)
  }, 30_000)

  it('an API error keeps its own status and code', async () => {
    h = await createControllerHarness()
    const { controller, api, launches } = h
    const denied = new ApiHttpError(403, 'Forbidden', 'forbidden')
    vi.mocked(api.getBrowserConfig).mockRejectedValueOnce(denied)
    await expect(controller.launchBrowser('b-h1b')).rejects.toBe(denied)
    expect(launches.count).toBe(0)
  }, 30_000)
})

describe('storage-state download failure aborts the start', () => {
  const cloudState = { cookies: [{ name: 'login', value: 'cloud', domain: 'example.com', path: '/' }], origins: [] }

  it('cross-OS stamp + ECONNRESET → start fails, local cookies stay, cloud storage-state unchanged', async () => {
    h = await createControllerHarness()
    const { controller, api, launches, store } = h
    const dir = h.browserDir('b-h2')
    await writeTree(dir, {
      'Default/Preferences': prefs('Normal'),
      'Default/Cookies': 'encrypted-on-linux',
      [MB_COOKIE_PLATFORM_FILE]: 'linux\n',
    })
    store.putStorageState('b-h2', cloudState)
    vi.mocked(api.downloadStorageState).mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))

    await expect(controller.start('b-h2')).rejects.toMatchObject({ code: 'sync_pull_failed' })
    expect(launches.count).toBe(0)
    expect(await readFile(join(dir, 'Default/Cookies'), 'utf8')).toBe('encrypted-on-linux')
    expect(await exists(join(dir, '.mb-cookie-quarantine'))).toBe(false)
    expect(store.getStorageState('b-h2')).toEqual(cloudState)
    expect(store.getLock('b-h2')).toBeNull()
    expect(controller.getRunningInstances()).toEqual([])
  }, 30_000)

  it('cross-OS stamp + download ok → cookies quarantined only after the download', async () => {
    h = await createControllerHarness()
    const { controller, store } = h
    const dir = h.browserDir('b-h2ok')
    await writeTree(dir, {
      'Default/Preferences': prefs('Normal'),
      'Default/Cookies': 'encrypted-on-linux',
      [MB_COOKIE_PLATFORM_FILE]: 'linux\n',
    })
    store.putStorageState('b-h2ok', cloudState)
    const inst = await controller.start('b-h2ok')
    expect(inst.portableAuthRestored).toBe(true)
    expect(await exists(join(dir, 'Default/Cookies'))).toBe(false)
    expect(await exists(join(dir, '.mb-cookie-quarantine'))).toBe(true)
  }, 30_000)
})

describe('a stop during abandon does not upload', () => {
  it('stop → stop(skipSync) → stopAllInstances: head is not advanced and no lock is left behind', async () => {
    h = await createControllerHarness()
    const { controller, api, store } = h
    const inst = await controller.start('b-h7')
    await writeTree(h.browserDir('b-h7'), { 'Default/Preferences': prefs('Normal', 'session') })

    // 带上传的 Stop 卡在第一个对象
    const upload = gate()
    store.delayNth('uploadObject', 1, upload.promise)
    const first = controller.stopInstance(inst.instanceId).catch(e => e)
    // 显式给 5s：vi.waitFor 默认 1s，八个包并行跑满 CPU 时首次上传的调度会超时（假红）
    await vi.waitFor(() => expect(vi.mocked(api.uploadSyncObject).mock.calls.length).toBe(1), { timeout: 5000 })

    // 用户改选「跳过同步」；放弃的收尾（等进程、释放锁）在生产 timings 下要几秒到几十秒，这里卡住释放锁来拉长
    const release = gate()
    store.delayNth('releaseLock', 1, release.promise)
    const skip = controller.stopInstance(inst.instanceId, { skipSync: true })
    expect(await first).toBeInstanceOf(StopAbandonedError)

    // 放弃收尾期间用户退出应用
    const stopAll = controller.stopAllInstances()
    await sleep(100)
    upload.open()
    await sleep(200)
    release.open()
    await Promise.all([skip, stopAll])
    await sleep(100)

    expect(store.getHead('b-h7')).toBeNull()
    expect(vi.mocked(api.pushSyncVersion).mock.calls.length).toBe(0)
    expect(store.getLock('b-h7')).toBeNull()
    expect(controller.getRunningInstances()).toEqual([])
  }, 30_000)
})

describe('abandon leaves no lock behind when the stuck upload request lands late', () => {
  it('the in-flight object upload completes after the abandon released the lock → still no lock, no head', async () => {
    h = await createControllerHarness()
    const { controller, api, store } = h
    const inst = await controller.start('b-h7b')
    await writeTree(h.browserDir('b-h7b'), { 'Default/Preferences': prefs('Normal', 'session') })

    const upload = gate()
    store.delayNth('uploadObject', 1, upload.promise)
    const first = controller.stopInstance(inst.instanceId).catch(e => e)
    // 显式给 5s：vi.waitFor 默认 1s，八个包并行跑满 CPU 时首次上传的调度会超时（假红）
    await vi.waitFor(() => expect(vi.mocked(api.uploadSyncObject).mock.calls.length).toBe(1), { timeout: 5000 })

    await controller.stopInstance(inst.instanceId, { skipSync: true })
    expect(await first).toBeInstanceOf(StopAbandonedError)
    expect(store.getLock('b-h7b')).toBeNull()

    // 卡住的那个请求现在才到达服务端：无人持锁时服务端会为它隐式授锁
    upload.open()
    await sleep(300)
    expect(store.getHead('b-h7b')).toBeNull()
    expect(store.getLock('b-h7b')).toBeNull()
  }, 30_000)
})

describe('session precheck runs on the pulled directory', () => {
  it('local profile left Crashed by a hard crash → start repairs exit_type and launches', async () => {
    h = await createControllerHarness()
    const { controller, launches } = h
    const dir = h.browserDir('b-l1')
    await writeTree(dir, { 'Default/Preferences': prefs('Crashed') })

    const inst = await controller.start('b-l1')
    expect(inst.status).toBe('running')
    expect(launches.count).toBe(1)
    expect(JSON.parse(await readFile(join(dir, 'Default/Preferences'), 'utf8')).profile.exit_type).toBe('Normal')
  }, 30_000)

  it('crashed local profile + newer head: "keep cloud" is reachable and the precheck sees the pulled data', async () => {
    h = await createControllerHarness()
    const { controller, api, launches } = h
    const dir = h.browserDir('b-l1c')
    await h.pushFromOtherDevice('b-l1c', { 'Default/Preferences': prefs('Normal', 'v1') })
    await pullBrowserSync({ api, browserId: 'b-l1c', browserDir: dir })
    const v2 = await h.pushFromOtherDevice('b-l1c', { 'Default/Preferences': prefs('Normal', 'v2') })
    // 本机硬崩溃：Preferences 被 Chromium 标成 Crashed（相对影子是未上传的修改）
    await writeFile(join(dir, 'Default/Preferences'), prefs('Crashed', 'local'))

    const inst = await controller.start('b-l1c', {}, { conflictPolicy: 'use_cloud' })
    expect(inst.status).toBe('running')
    expect(launches.count).toBe(1)
    expect(await readFile(join(dir, 'Default/Preferences'), 'utf8')).toBe(prefs('Normal', 'v2'))
    expect((await loadLocalSyncState(dir))!.version).toBe(v2.version)
  }, 30_000)

  it('a precheck failure after the pull still aborts the start and releases the lock', async () => {
    h = await createControllerHarness()
    const { controller, launches, store } = h
    const dir = h.browserDir('b-l1e')
    await writeTree(dir, { 'Default/Preferences': prefs('Normal'), 'Default/Last Session': '' })
    await expect(controller.start('b-l1e')).rejects.toThrow(/Session precheck failed/)
    expect(launches.count).toBe(0)
    expect(store.getLock('b-l1e')).toBeNull()
  }, 30_000)
})

describe('browser ids are validated before they reach local paths', () => {
  const hostile = ['../../../x', '..', '.', 'a/b', 'a\\b', '.hidden', '', 'a'.repeat(65), 'a b', 'a\0b']

  it('rejects ids that are not a plain path segment, before touching the disk or the API', async () => {
    h = await createControllerHarness()
    const { controller, api, root } = h
    for (const id of hostile) {
      await expect(controller.precheckSession(id)).rejects.toBeInstanceOf(UnsafeLocalIdError)
      await expect(controller.start(id)).rejects.toBeInstanceOf(UnsafeLocalIdError)
      await expect(controller.launchBrowser(id)).rejects.toBeInstanceOf(UnsafeLocalIdError)
      await expect(controller.getForceUploadHint(id)).rejects.toBeInstanceOf(UnsafeLocalIdError)
      await expect(controller.forceUploadBrowser(id)).rejects.toBeInstanceOf(UnsafeLocalIdError)
      await expect(controller.resolveSyncConflict(id, 'cloud')).rejects.toBeInstanceOf(UnsafeLocalIdError)
      await expect(controller.forkLocalBrowser(id)).rejects.toBeInstanceOf(UnsafeLocalIdError)
    }
    expect(vi.mocked(api.acquireLock)).not.toHaveBeenCalled()
    expect(vi.mocked(api.getSyncHead)).not.toHaveBeenCalled()
    expect(vi.mocked(api.getBrowserConfig)).not.toHaveBeenCalled()
    expect(vi.mocked(api.cloneUserBrowser)).not.toHaveBeenCalled()
    expect(await exists(join(root, '..', 'x'))).toBe(false)
  }, 30_000)

  it('accepts UUIDs and the short ids used by fixtures', async () => {
    h = await createControllerHarness()
    const { controller } = h
    for (const id of ['3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c', 'b-lost', 'clone-1', 'q_stop2']) {
      const result = await controller.precheckSession(id)
      expect(result.ok).toBe(true)
    }
  })

  it('pull and upload reject an unsafe browser id as well', async () => {
    h = await createControllerHarness()
    const { api, root } = h
    await expect(pullBrowserSync({ api, browserId: '../evil', browserDir: join(root, 'x') })).rejects.toBeInstanceOf(UnsafeLocalIdError)
  })

  it('route builders percent-encode their parameters', () => {
    expect(API_ROUTES.browsers.get('../admin/users')).toBe('/api/browsers/..%2Fadmin%2Fusers')
    expect(API_ROUTES.browserData.syncVersion('a?x=1', 'v#1')).toBe('/api/browsers/a%3Fx%3D1/sync/versions/v%231')
    expect(API_ROUTES.sync.lockStatus('a/b')).toBe('/api/sync/lock/a%2Fb')
    expect(API_ROUTES.instances.get('i/../x')).toBe('/api/instances/i%2F..%2Fx')
    const uuid = '3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c'
    expect(API_ROUTES.browsers.get(uuid)).toBe(`/api/browsers/${uuid}`)
  })
})
