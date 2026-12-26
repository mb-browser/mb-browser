import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiHttpError } from '../api/client.js'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { localSyncStatePath } from './local-sync-state.js'
import { SyncConflictError } from './sync-conflict.js'
import { SyncIntegrityError } from './safe-path.js'
import { pullBrowserSync, uploadBrowserSync } from './version-sync.js'

/** 上传以本地基线为 parent；读 head / 下载 bundle 失败不再被当作「云端为空」。 */
const roots: string[] = []

async function profileDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mb-p21-'))
  roots.push(dir)
  const browserDir = join(dir, 'b1')
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(browserDir, rel, '..'), { recursive: true })
    await writeFile(join(browserDir, rel), body)
  }
  return browserDir
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

async function seeded() {
  const store = new InMemorySyncStore()
  const api = createMockSyncApiClient(store)
  const a = await profileDir({ 'Default/Preferences': 'a1' })
  const v1 = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-a', browserDir: a, mode: 'full' })
  // 写入会为调用方隐式获取锁；这些用例直接调上传、没有 keeper，换设备前手动释放
  store.releaseLock('b1', 'i-a')
  return { store, api, a, v1 }
}

describe('uploadBrowserSync parent', () => {
  it('no local shadow + existing cloud head → client-side sync_conflict, no request sent', async () => {
    const { api } = await seeded()
    const fresh = await profileDir({ 'Default/Preferences': 'blank' })
    const push = vi.mocked(api.pushSyncVersion)
    const before = push.mock.calls.length

    const err = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-b', browserDir: fresh, mode: 'full' }).catch(e => e)
    expect(err).toBeInstanceOf(SyncConflictError)
    expect(err.info.localVersion).toBeNull()
    expect(push.mock.calls.length).toBe(before)
    expect(vi.mocked(api.uploadBundleStaging)).toHaveBeenCalledTimes(1) // 只有 seeded 那次
  })

  it('force still overwrites without a shadow', async () => {
    const { api, store } = await seeded()
    const fresh = await profileDir({ 'Default/Preferences': 'mine' })
    const v = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-b', browserDir: fresh, mode: 'full', force: true })
    expect(store.getHead('b1')?.version).toBe(v.version)
  })

  it('stale local baseline is sent as parent, so the server rejects it', async () => {
    const { api, store, a, v1 } = await seeded()
    // 另一端在 v1 之后推进了 head
    const other = await profileDir({})
    await pullBrowserSync({ api, browserId: 'b1', browserDir: other })
    await writeFile(join(other, 'Default/Preferences'), 'other-2')
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-o', browserDir: other, mode: 'delta' })
    store.releaseLock('b1', 'i-o')

    await writeFile(join(a, 'Default/Preferences'), 'a2')
    const push = vi.mocked(api.pushSyncVersion)
    await expect(uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-a', browserDir: a, mode: 'delta' }))
      .rejects.toThrow(/parentVersion does not match head/)
    expect(push.mock.calls.at(-1)![1].parentVersion).toBe(v1.version)
  })

  it('head read failure is thrown, not treated as an empty cloud', async () => {
    const { api } = await seeded()
    const fresh = await profileDir({ 'Default/Preferences': 'blank' })
    vi.mocked(api.getSyncHead).mockRejectedValueOnce(new ApiHttpError(500, 'boom', 'internal_error'))
    await expect(uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-b', browserDir: fresh, mode: 'full' }))
      .rejects.toBeInstanceOf(ApiHttpError)
  })
})

describe('delta upload reads the parent version', () => {
  it('a failed parent read is thrown instead of being treated as "not a bundle version"', async () => {
    const { api, a } = await seeded()
    await writeFile(join(a, 'Default/Preferences'), 'a2')
    const pushes = vi.mocked(api.pushSyncVersion).mock.calls.length
    vi.mocked(api.getSyncVersion).mockRejectedValueOnce(new ApiHttpError(503, 'down', 'internal_error'))
    await expect(uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-a', browserDir: a, mode: 'delta' }))
      .rejects.toMatchObject({ status: 503 })
    expect(vi.mocked(api.pushSyncVersion).mock.calls.length).toBe(pushes)
  })

  it('a parent that no longer exists (404, pruned) still allows the delta', async () => {
    const { api, store, a } = await seeded()
    await writeFile(join(a, 'Default/Preferences'), 'a2')
    vi.mocked(api.getSyncVersion).mockRejectedValueOnce(new ApiHttpError(404, 'Version not found'))
    const v = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-a', browserDir: a, mode: 'delta' })
    expect(v.type).toBe('delta')
    expect(store.getHead('b1')?.version).toBe(v.version)
  })
})

describe('pullBrowserSync failures', () => {
  it('head read failure is thrown', async () => {
    const { api } = await seeded()
    const fresh = await profileDir({})
    vi.mocked(api.getSyncHead).mockRejectedValueOnce(new ApiHttpError(503, 'down', 'internal_error'))
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: fresh })).rejects.toBeInstanceOf(ApiHttpError)
  })

  it('bundle download failure is thrown and leaves nothing behind', async () => {
    const { api } = await seeded()
    const fresh = await profileDir({ keep: 'x' })
    vi.mocked(api.downloadBundle).mockRejectedValueOnce(new Error('timeout'))
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: fresh })).rejects.toThrow(/timeout/)
    await expect(readFile(localSyncStatePath(fresh))).rejects.toThrow()
    expect(await readFile(join(fresh, 'keep'), 'utf8')).toBe('x')
  })

  it('head exists but bundle is 404 → rebuilt from sync objects, never a silent noop', async () => {
    const { api } = await seeded()
    const fresh = await profileDir({})
    vi.mocked(api.downloadBundle).mockResolvedValueOnce(null)
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: fresh })).resolves.toBe('full')
    expect(await readFile(join(fresh, 'Default/Preferences'), 'utf8')).toBe('a1')
  })

  it('bundle 404 and an object 404 → SyncIntegrityError, no shadow written', async () => {
    const { api } = await seeded()
    const fresh = await profileDir({})
    vi.mocked(api.downloadBundle).mockResolvedValueOnce(null)
    vi.mocked(api.downloadSyncObject).mockResolvedValueOnce(null)
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: fresh })).rejects.toBeInstanceOf(SyncIntegrityError)
    await expect(readFile(localSyncStatePath(fresh))).rejects.toThrow()
  })

  it('no head (confirmed 404) → noop', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const fresh = await profileDir({})
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: fresh })).resolves.toBe('noop')
  })

  it('discardLocalBaseline failure keeps the shadow; success replaces it', async () => {
    const { api, a, v1 } = await seeded()
    await writeFile(join(a, 'Default/Preferences'), 'local-edit')
    const shadow = await readFile(localSyncStatePath(a), 'utf8')
    vi.mocked(api.downloadBundle).mockRejectedValueOnce(new Error('net'))
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: a, discardLocalBaseline: true })).rejects.toThrow(/net/)
    expect(await readFile(localSyncStatePath(a), 'utf8')).toBe(shadow)
    expect(await readFile(join(a, 'Default/Preferences'), 'utf8')).toBe('local-edit')

    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: a, discardLocalBaseline: true })).resolves.toBe('full')
    expect(await readFile(join(a, 'Default/Preferences'), 'utf8')).toBe('a1')
    expect(JSON.parse(await readFile(localSyncStatePath(a), 'utf8')).version).toBe(v1.version)
  })
})

describe('two-phase full upload', () => {
  it('full upload stages the bundle under its version id; the bundle only changes after a successful push', async () => {
    const { api, store, a } = await seeded()
    const before = store.getBundle('b1')
    // 落后的上传：本地基线不是 head → push 被拒，暂存被丢弃，正式 bundle 不变
    const other = await profileDir({})
    await pullBrowserSync({ api, browserId: 'b1', browserDir: other })
    await writeFile(join(other, 'Default/Preferences'), 'other-2')
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-o', browserDir: other, mode: 'full' })
    store.releaseLock('b1', 'i-o')
    const afterOther = store.getBundle('b1')
    expect(afterOther).not.toEqual(before)

    await writeFile(join(a, 'Default/Preferences'), 'a2')
    await expect(uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i-a', browserDir: a, mode: 'full' })).rejects.toThrow()
    const staged = vi.mocked(api.uploadBundleStaging).mock.calls.at(-1)!
    expect(store.hasStagingBundle('b1', staged[1])).toBe(false)
    expect(store.getBundle('b1')).toEqual(afterOther)
    // 推上去的版本号与暂存名一致
    const pushedIds = vi.mocked(api.pushSyncVersion).mock.calls.map(call => call[1].version)
    expect(pushedIds).toContain(staged[1])
  })

  it('falls back to legacy PUT /bundle when the server has no staging route (rolling deploy)', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    vi.mocked(api.uploadBundleStaging).mockRejectedValueOnce(new ApiHttpError(404, 'Not Found'))
    const dir = await profileDir({ 'Default/Preferences': 'x' })
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i', browserDir: dir, mode: 'full' })
    expect(vi.mocked(api.uploadBundle)).toHaveBeenCalledTimes(1)
    expect(store.getBundle('b1')).not.toBeNull()
  })
})
