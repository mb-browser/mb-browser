import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { SERVER_MATERIALIZE_MAX_BYTES } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { createBundleTarGzip } from './bundle-tar.js'
import { buildBrowserManifest } from './browser-manifest.js'
import { loadLocalSyncState, saveLocalSyncState } from './local-sync-state.js'
import { SyncIntegrityError } from './safe-path.js'
import { pullBrowserSync, uploadBrowserSync } from './version-sync.js'

/** 全量拉取以 bundle 为种子、以 head manifest 为准；增量链按工作状态判断是否下载。 */
const roots: string[] = []
const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const V3 = '33333333-3333-4333-8333-333333333333'

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'mb-p23-'))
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

async function bundleOf(files: Record<string, string>): Promise<Uint8Array> {
  const src = join(await tmp(), 'src')
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(src, rel, '..'), { recursive: true })
    await writeFile(join(src, rel), body)
  }
  const tar = join(await tmp(), 'b.tar.gz')
  await createBundleTarGzip(src, tar)
  return new Uint8Array(await readFile(tar))
}

async function readTree(dir: string): Promise<Record<string, string>> {
  const m = await buildBrowserManifest(dir)
  const out: Record<string, string> = {}
  for (const rel of Object.keys(m).sort())
    out[rel] = await readFile(join(dir, rel), 'utf8')
  return out
}

/** 云端：V1 full（bundle 对应 V1）→ V2 delta → V3 delta，物化一直失败，bundle 停在 V1。 */
async function staleBundleCloud() {
  const store = new InMemorySyncStore()
  const api = createMockSyncApiClient(store)
  const contents = ['v1-prefs', 'v1-ls', 'v3-prefs', 'v2-new', 'v3-new']
  for (const c of contents)
    store.putObject('b1', sha(c), new TextEncoder().encode(c))
  store.putBundle('b1', await bundleOf({ 'Default/Preferences': 'v1-prefs', 'Local State': 'v1-ls', 'Gone': 'v1-gone' }))
  store.pushVersion(version(V1, null, 'full', { 'Default/Preferences': 'v1-prefs', 'Local State': 'v1-ls', 'Gone': 'v1-gone' }))
  store.pushVersion(version(V2, V1, 'delta', { 'Default/Preferences': 'v1-prefs', 'Local State': 'v1-ls', 'New': 'v2-new' }, ['Gone']))
  store.pushVersion(version(V3, V2, 'delta', { 'Default/Preferences': 'v3-prefs', 'Local State': 'v1-ls', 'New': 'v3-new' }))
  return { store, api }
}

describe('full pull reconciles a stale bundle against the head manifest', () => {
  it('bundle = V1, head = V3 → disk equals V3 and the shadow is the V3 manifest', async () => {
    const { api, store } = await staleBundleCloud()
    const dir = join(await tmp(), 'b1')
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).resolves.toBe('full')
    expect(await readTree(dir)).toEqual({ 'Default/Preferences': 'v3-prefs', 'Local State': 'v1-ls', 'New': 'v3-new' })
    const shadow = await loadLocalSyncState(dir)
    expect(shadow?.version).toBe(V3)
    expect(shadow?.files).toEqual(store.getVersion('b1', V3)!.files)
  })

  it('a missing object during reconciliation aborts without touching the directory', async () => {
    const { api } = await staleBundleCloud()
    const dir = join(await tmp(), 'b1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'keep'), 'local')
    vi.mocked(api.downloadSyncObject).mockImplementation(async () => null)
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).rejects.toBeInstanceOf(SyncIntegrityError)
    expect(await readTree(dir)).toEqual({ keep: 'local' })
    expect(await loadLocalSyncState(dir)).toBeNull()
  })

  it('head record fetch failure is thrown instead of skipping reconciliation', async () => {
    const { api } = await staleBundleCloud()
    const dir = join(await tmp(), 'b1')
    vi.mocked(api.getSyncVersion).mockRejectedValue(new Error('version fetch 503'))
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).rejects.toThrow(/503/)
  })
})

describe('delta chain compares against the working state', () => {
  it('V2 (X=h2) → V3 (X=h1) with local X=h1 ends at h1', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    for (const c of ['h1', 'h2'])
      store.putObject('b1', sha(c), new TextEncoder().encode(c))
    store.pushVersion(version(V1, null, 'full', { X: 'h1' }))
    store.pushVersion(version(V2, V1, 'delta', { X: 'h2' }))
    store.pushVersion(version(V3, V2, 'delta', { X: 'h1' }))

    const dir = join(await tmp(), 'b1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'X'), 'h1')
    await saveLocalSyncState(dir, {
      version: V1,
      lastFullVersion: V1,
      lastFullAt: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files: { X: entry('h1') },
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).resolves.toBe('delta')
    expect(await readFile(join(dir, 'X'), 'utf8')).toBe('h1')
  })
})

describe('upload policy above the materialize limit', () => {
  it('a delta request becomes full when the local manifest exceeds SERVER_MATERIALIZE_MAX_BYTES', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const dir = join(await tmp(), 'b1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'Local State'), 'x')
    const first = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i', browserDir: dir, mode: 'full' })
    expect(first.type).toBe('full')

    // 不真写 120 MiB：让 manifest 报告超限大小
    const manifestMod = await import('./browser-manifest.js')
    const real = await buildBrowserManifest(dir)
    vi.spyOn(manifestMod, 'buildBrowserManifest').mockResolvedValue({
      ...real,
      'Local State': { ...real['Local State']!, size: SERVER_MATERIALIZE_MAX_BYTES + 1 },
    })
    const next = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i', browserDir: dir, mode: 'delta' })
    expect(next.type).toBe('full')
  })
})
