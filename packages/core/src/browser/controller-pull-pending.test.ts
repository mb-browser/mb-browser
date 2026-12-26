import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadLocalSyncState } from '../sync/local-sync-state.js'
import { SyncConflictError } from '../sync/sync-conflict.js'
import { SyncPullFailedError } from '../sync/sync-pull-error.js'
import { pullBrowserSync, uploadBrowserSync } from '../sync/version-sync.js'
import { createControllerHarness, readTextFiles, type ControllerHarness } from '../test/controller-harness.js'

vi.mock('./process-exit.js', () => ({
  isBrowserProcessRunning: async () => false,
  waitForProcessExit: async () => {},
  waitForBrowserDirProcessExit: async () => {},
  terminateBrowserProcess: async () => {},
  listBrowserProcessPids: async () => [],
}))

const V1 = {
  'Default/a': 'a1',
  'Default/b': 'b1',
  'Default/c': 'c1',
  'Default/d': 'd1',
  'Default/e': 'e1',
}
const V2 = {
  'Default/a': 'a2',
  'Default/b': 'b2',
  'Default/c': 'c2',
  'Default/d': 'd2',
}
const HEAD_V2 = { ...V1, ...V2 }
const MARKER = '.mb-pull-pending'

/** 拉取中断后的目录是「未完成的拉取」，不是本地修改。 */
describe('interrupted pull is not treated as a local change', () => {
  let h: ControllerHarness | undefined

  afterEach(async () => {
    const current = h
    h = undefined
    await current?.cleanup()
    vi.restoreAllMocks()
  }, 60_000)

  /** 本机已对齐 v1；另一端推了 v2（delta，改 4 个文件）。 */
  async function localAtV1RemoteAtV2(browserId: string) {
    h = await createControllerHarness()
    await h.pushFromOtherDevice(browserId, V1)
    const first = await h.controller.start(browserId)
    // 正常 Stop：启动时写的本地标记文件一并上传，本机相对 head 干净
    await h.controller.stopInstance(first.instanceId)
    expect((await loadLocalSyncState(h.browserDir(browserId)))?.version).toBe(h.store.getHead(browserId)!.version)
    const v2 = await h.pushFromOtherDevice(browserId, V2)
    return v2
  }

  it('delta pull failing on the 3rd object: next start does not raise a conflict and ends up equal to head', async () => {
    const browserId = 'ra1-delta'
    const v2 = await localAtV1RemoteAtV2(browserId)
    const dir = h!.browserDir(browserId)

    h!.store.failNth('downloadObject', 3)
    await expect(h!.controller.start(browserId)).rejects.toBeInstanceOf(SyncPullFailedError)
    // 目录已被改写一部分，影子仍是 v1
    const mixed = await readTextFiles(dir, Object.keys(HEAD_V2))
    expect(Object.values(mixed).filter(v => v?.endsWith('2')).length).toBe(2)
    await expect(stat(join(dir, MARKER))).resolves.toBeTruthy()

    // 「保留本机」与强制上传都被拒，云端 head 不变
    await expect(h!.controller.forceUploadBrowser(browserId)).rejects.toMatchObject({ code: 'sync_pull_incomplete' })
    await expect(h!.controller.resolveSyncConflict(browserId, 'local')).rejects.toMatchObject({ code: 'sync_pull_incomplete' })
    // 带 use_local 的 start 也不会走冲突处置：这次 start 只是重新拉取
    const inst = await h!.controller.start(browserId, {}, { conflictPolicy: 'use_local' })
    await h!.controller.stopInstance(inst.instanceId, { skipSync: true })
    expect(h!.store.getHead(browserId)?.version).toBe(v2.version)

    expect(await readTextFiles(dir, Object.keys(HEAD_V2))).toEqual(HEAD_V2)
    await expect(stat(join(dir, MARKER))).rejects.toThrow()
    expect((await loadLocalSyncState(dir))?.version).toBe(v2.version)
  }, 60_000)

  it('plain restart after an interrupted delta pull re-pulls instead of throwing SyncConflictError', async () => {
    const browserId = 'ra1-restart'
    const v2 = await localAtV1RemoteAtV2(browserId)
    const dir = h!.browserDir(browserId)

    h!.store.failNth('downloadObject', 3)
    await expect(h!.controller.start(browserId)).rejects.toBeInstanceOf(SyncPullFailedError)

    // 拉取再次失败：标记保留，仍然启动失败（不是冲突）
    h!.store.failNth('downloadBundle', 1)
    const again = await h!.controller.start(browserId).catch(e => e)
    expect(again).toBeInstanceOf(SyncPullFailedError)
    expect(again).not.toBeInstanceOf(SyncConflictError)
    await expect(stat(join(dir, MARKER))).resolves.toBeTruthy()
    expect((await h!.controller.getForceUploadHint(browserId)).recommended).toBe(false)

    const inst = await h!.controller.start(browserId)
    expect(inst.status).toBe('running')
    expect(await readTextFiles(dir, Object.keys(HEAD_V2))).toEqual(HEAD_V2)
    await h!.controller.stopInstance(inst.instanceId)
    // 正常 Stop 之后 head 的内容仍等于 v2 的内容（没有把混合状态推上去）
    const hashes = (versionId: string) => Object.fromEntries(
      Object.entries(h!.store.getVersion(browserId, versionId)!.files)
        .filter(([path]) => path in HEAD_V2)
        .map(([path, entry]) => [path, entry.hash]),
    )
    expect(hashes(h!.store.getHead(browserId)!.version)).toEqual(hashes(v2.version))
  }, 60_000)

  it('full pull failing while moving files in: upload is refused until a re-pull completes', async () => {
    h = await createControllerHarness()
    const browserId = 'ra1-full'
    const dir = h.browserDir(browserId)
    const v1 = await h.pushFromOtherDevice(browserId, V1)

    // 本机该路径是一个非空目录：把文件 rename 上去会失败，moveTreeInto 中途中止
    await mkdir(join(dir, 'Default', 'e', 'Cache'), { recursive: true })
    await writeFile(join(dir, 'Default', 'e', 'Cache', 'x'), 'obstacle')
    await expect(pullBrowserSync({ api: h.api, browserId, browserDir: dir })).rejects.toThrow()
    await expect(stat(join(dir, MARKER))).resolves.toBeTruthy()
    expect(await loadLocalSyncState(dir)).toBeNull()

    await expect(uploadBrowserSync({ api: h.api, browserId, instanceId: 'i-local', browserDir: dir, mode: 'full', force: true }))
      .rejects.toMatchObject({ code: 'sync_pull_incomplete' })
    await expect(h.controller.forceUploadBrowser(browserId)).rejects.toMatchObject({ code: 'sync_pull_incomplete' })
    expect(h.store.getHead(browserId)?.version).toBe(v1.version)

    await rm(join(dir, 'Default', 'e'), { recursive: true, force: true })
    await expect(pullBrowserSync({ api: h.api, browserId, browserDir: dir })).resolves.toBe('full')
    expect(await readTextFiles(dir, Object.keys(V1))).toEqual(V1)
    await expect(stat(join(dir, MARKER))).rejects.toThrow()
    expect((await loadLocalSyncState(dir))?.version).toBe(v1.version)
  }, 60_000)

  it('the marker never enters the manifest or a pushed version', async () => {
    h = await createControllerHarness()
    const browserId = 'ra1-exclude'
    const dir = h.browserDir(browserId)
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'a'), 'a')
    const version = await uploadBrowserSync({ api: h.api, browserId, instanceId: 'i-local', browserDir: dir, mode: 'full' })
    await writeFile(join(dir, MARKER), '{"targetVersion":"x","startedAt":"2026-12-24T00:00:00.000Z"}')
    const { buildBrowserManifest } = await import('../sync/browser-manifest.js')
    expect(Object.keys(await buildBrowserManifest(dir))).toEqual(Object.keys(version.files))
  }, 60_000)

  // 不变量「拉取开始时本机没有需要保留的修改」依赖这一点：选了保留云端就必须真的丢弃本地修改
  it('start with use_cloud discards local edits to files the remote chain did not touch', async () => {
    const browserId = 'ra1-use-cloud'
    await localAtV1RemoteAtV2(browserId)
    const dir = h!.browserDir(browserId)
    // 本地改了 e，云端的 v2 只改了 a–d
    await writeFile(join(dir, 'Default', 'e'), 'local-edit')

    const inst = await h!.controller.start(browserId, {}, { conflictPolicy: 'use_cloud' })
    expect(await readTextFiles(dir, Object.keys(HEAD_V2))).toEqual(HEAD_V2)
    await h!.controller.stopInstance(inst.instanceId, { skipSync: true })
  }, 60_000)
})
