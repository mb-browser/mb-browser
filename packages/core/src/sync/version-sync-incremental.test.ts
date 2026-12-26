import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { createBundleTarGzip } from './bundle-tar.js'
import { buildBrowserManifest } from './browser-manifest.js'
import { loadLocalSyncState, saveLocalSyncState } from './local-sync-state.js'
import { PULL_PENDING_FILENAME } from './pull-pending.js'
import { SyncIntegrityError } from './safe-path.js'
import { detectSyncConflict } from './sync-conflict.js'
import { pullBrowserSync, uploadBrowserSync } from './version-sync.js'

/** 增量同步客户端：本地缺失文件恢复、已落地 push 的冲突判定、排除路径、bundle 版本一致性。 */
const roots: string[] = []
const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'mb-vsync-incr-'))
  roots.push(d)
  return d
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const entry = (s: string) => ({ hash: sha(s), size: Buffer.byteLength(s) })

function version(id: string, parent: string | null, type: 'full' | 'delta', files: Record<string, string>, deleted: string[] = []): BrowserSyncVersion {
  return {
    version: id,
    parentVersion: parent,
    type,
    browserId: 'b1',
    lastFullVersion: V1,
    lastFullAt: '2026-01-01T00:00:00.000Z',
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: type === 'delta' ? 1 : 0,
    uploadedBytes: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, entry(v)])),
    deleted,
  }
}

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true })
    await writeFile(join(dir, rel), body)
  }
}

async function readTree(dir: string): Promise<Record<string, string>> {
  const m = await buildBrowserManifest(dir)
  const out: Record<string, string> = {}
  for (const rel of Object.keys(m).sort())
    out[rel] = await readFile(join(dir, rel), 'utf8')
  return out
}

async function bundleOf(files: Record<string, string>): Promise<Uint8Array> {
  const src = join(await tmp(), 'src')
  await writeTree(src, files)
  const tar = join(await tmp(), 'b.tar.gz')
  await createBundleTarGzip(src, tar)
  return new Uint8Array(await readFile(tar))
}

function setup() {
  const store = new InMemorySyncStore()
  const api = createMockSyncApiClient(store)
  return { store, api }
}

describe('incremental pull restores files that only went missing locally', () => {
  it('shadow at V1, local lost a file, head moved to V2 without touching it → file is back and stays in the cloud', async () => {
    const { store, api } = setup()
    const deviceA = join(await tmp(), 'b1')
    await writeTree(deviceA, { 'Default/Preferences': 'p1', 'Default/Login Data': 'logins' })
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'a', browserDir: deviceA, mode: 'full' })
    store.releaseLock('b1', 'a')

    // 另一端：只改 Preferences
    const deviceB = join(await tmp(), 'b1')
    await pullBrowserSync({ api, browserId: 'b1', browserDir: deviceB })
    await writeFile(join(deviceB, 'Default/Preferences'), 'p2')
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'b', browserDir: deviceB, mode: 'delta' })
    store.releaseLock('b1', 'b')

    // 本机未运行期间少了一个文件（杀软隔离 / 手工删除）
    await rm(join(deviceA, 'Default/Login Data'))
    const head = store.getHead('b1')!
    expect(await detectSyncConflict(deviceA, head, 'b1', api)).toBeNull()

    expect(await pullBrowserSync({ api, browserId: 'b1', browserDir: deviceA })).toBe('delta')
    expect(await readTree(deviceA)).toEqual({ 'Default/Login Data': 'logins', 'Default/Preferences': 'p2' })
    expect(Object.keys((await loadLocalSyncState(deviceA))!.files).sort()).toEqual(['Default/Login Data', 'Default/Preferences'])

    // 下次 Stop 不得把删除推到云端
    await writeFile(join(deviceA, 'Default/Preferences'), 'p3')
    const pushed = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'a', browserDir: deviceA, mode: 'delta' })
    expect(pushed.deleted).toEqual([])
    expect(pushed.files['Default/Login Data']).toEqual(entry('logins'))
  })
})

describe('a push that landed but was not recorded locally is not a conflict', () => {
  /** 本机推了一版，但影子没有落盘（响应丢失 / saveLocalSyncState 失败 / 两步之间崩溃）。 */
  async function pushedButNotRecorded() {
    const { store, api } = setup()
    const dir = join(await tmp(), 'b1')
    await writeTree(dir, { 'Default/Preferences': 'p1' })
    await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'a', browserDir: dir, mode: 'full' })
    const shadowBefore = (await loadLocalSyncState(dir))!
    await writeFile(join(dir, 'Default/Preferences'), 'p2')
    await writeTree(dir, { 'Default/History': 'h2' })
    const pushed = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'a', browserDir: dir, mode: 'delta' })
    await saveLocalSyncState(dir, shadowBefore)
    return { store, api, dir, pushed, shadowBefore }
  }

  it('start: detectSyncConflict aligns the shadow to head instead of reporting a conflict', async () => {
    const { store, api, dir, pushed } = await pushedButNotRecorded()
    expect(await detectSyncConflict(dir, store.getHead('b1'), 'b1', api)).toBeNull()
    const shadow = (await loadLocalSyncState(dir))!
    expect(shadow.version).toBe(pushed.version)
    expect(shadow.files).toEqual(pushed.files)
    expect(await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).toBe('noop')
  })

  it('retried stop: upload adopts the head instead of failing with sync_conflict, and pushes nothing', async () => {
    const { store, api, dir, pushed } = await pushedButNotRecorded()
    const pushes = vi.mocked(api.pushSyncVersion).mock.calls.length
    const result = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'a', browserDir: dir, mode: 'delta' })
    expect(result.version).toBe(pushed.version)
    expect(vi.mocked(api.pushSyncVersion).mock.calls.length).toBe(pushes)
    expect(store.getHead('b1')!.version).toBe(pushed.version)
    expect((await loadLocalSyncState(dir))!.version).toBe(pushed.version)
  })

  it('still a conflict when the disk differs from head', async () => {
    const { store, api, dir, shadowBefore } = await pushedButNotRecorded()
    await writeFile(join(dir, 'Default/Preferences'), 'p3-local-only')
    const info = await detectSyncConflict(dir, store.getHead('b1'), 'b1', api)
    expect(info).toMatchObject({ localVersion: shadowBefore.version, headVersion: store.getHead('b1')!.version })
    expect((await loadLocalSyncState(dir))!.version).toBe(shadowBefore.version)
  })
})

describe('incremental pull ignores excluded paths in version.deleted', () => {
  it('a hostile record cannot delete the pull marker or local caches', async () => {
    const { store, api } = setup()
    for (const c of ['p1', 'p2'])
      store.putObject('b1', sha(c), new TextEncoder().encode(c))
    store.pushVersion(version(V1, null, 'full', { 'Default/Preferences': 'p1' }))
    store.pushVersion(version(V2, V1, 'delta', { 'Default/Preferences': 'p2' }, [
      PULL_PENDING_FILENAME,
      'Default/Cache/data_0',
      '.mb-sync-state.json',
    ]))

    const dir = join(await tmp(), 'b1')
    await writeTree(dir, { 'Default/Preferences': 'p1', 'Default/Cache/data_0': 'cache' })
    await saveLocalSyncState(dir, {
      version: V1,
      lastFullVersion: V1,
      lastFullAt: '2026-01-01T00:00:00.000Z',
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files: { 'Default/Preferences': entry('p1') },
      updatedAt: '2026-01-01T00:00:00.000Z',
    })

    // 第二个对象下载失败：拉取中断时标记必须还在
    store.failNth('downloadObject', 1)
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).rejects.toThrow()
    await expect(readFile(join(dir, PULL_PENDING_FILENAME), 'utf8')).resolves.toContain(V2)
    expect(await readFile(join(dir, 'Default/Cache/data_0'), 'utf8')).toBe('cache')
    expect((await loadLocalSyncState(dir))!.version).toBe(V1)
  })
})

describe('bundle-authoritative head must match the bundle version (client side)', () => {
  it('bundle belongs to another version → pull fails and the local dir is untouched', async () => {
    const { store, api } = setup()
    // 恢复出来的 head R 以 bundle 为准，但 bundle 被晚到的物化写成了 V1 的内容
    store.pushVersion({ ...version(V2, null, 'full', {}), manifestSource: 'bundle' })
    store.putBundle('b1', await bundleOf({ 'Default/Preferences': 'stale-v1' }), V1)

    const dir = join(await tmp(), 'b1')
    await writeTree(dir, { 'Default/Preferences': 'local' })
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir, discardLocalBaseline: true }))
      .rejects.toBeInstanceOf(SyncIntegrityError)
    expect(await readTree(dir)).toEqual({ 'Default/Preferences': 'local' })
    expect(await loadLocalSyncState(dir)).toBeNull()
  })

  it('bundle without a version marker → pull fails', async () => {
    const { store, api } = setup()
    store.pushVersion({ ...version(V2, null, 'full', {}), manifestSource: 'bundle' })
    store.putBundle('b1', await bundleOf({ 'Default/Preferences': 'unknown' }))
    const dir = join(await tmp(), 'b1')
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).rejects.toBeInstanceOf(SyncIntegrityError)
  })

  it('bundle replaced while it was being downloaded → pull fails', async () => {
    const { store, api } = setup()
    store.pushVersion({ ...version(V2, null, 'full', {}), manifestSource: 'bundle' })
    store.putBundle('b1', await bundleOf({ 'Default/Preferences': 'restored' }), V2)
    store.injectFault('downloadBundle', () => {
      store.putBundle('b1', new Uint8Array([1]), V1)
    })
    const dir = join(await tmp(), 'b1')
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).rejects.toBeInstanceOf(SyncIntegrityError)
  })

  it('bundle marked with the head version → pull succeeds', async () => {
    const { store, api } = setup()
    store.pushVersion({ ...version(V2, null, 'full', {}), manifestSource: 'bundle' })
    store.putBundle('b1', await bundleOf({ 'Default/Preferences': 'restored' }), V2)
    const dir = join(await tmp(), 'b1')
    expect(await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).toBe('full')
    expect(await readTree(dir)).toEqual({ 'Default/Preferences': 'restored' })
  })
})
