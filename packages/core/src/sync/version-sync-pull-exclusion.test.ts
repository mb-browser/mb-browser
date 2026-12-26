import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assessForceUploadHint } from '../browser/force-upload-hint.js'
import { InMemorySyncStore } from '../test/in-memory-sync-store.js'
import { createMockSyncApiClient } from '../test/mock-sync-api.js'
import { pullBrowserSync, uploadBrowserSync } from './version-sync.js'

/** 旧客户端留在 manifest 里的排除路径（`.proxy-core/config.json` 含节点凭据）不得被拉回本机。 */
const roots: string[] = []
const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const SECRET_PATH = '.proxy-core/config.json'
const SECRET = '{"uuid":"node-credential"}'

afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true })
})

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

function version(id: string, parent: string | null, type: 'full' | 'delta', files: Record<string, string>): BrowserSyncVersion {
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
    files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, { hash: sha(v), size: Buffer.byteLength(v) }])),
    deleted: [],
    manifestSource: 'client',
  }
}

/** 模拟旧客户端推送：版本记录与对象直接写进假服务端。 */
function seed(store: InMemorySyncStore, v: BrowserSyncVersion, bodies: Record<string, string>): void {
  for (const body of Object.values(bodies))
    store.putObject('b1', sha(body), new TextEncoder().encode(body))
  store.pushVersion(v)
}

async function browserDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mb-rc5-'))
  roots.push(root)
  return join(root, 'b1')
}

describe('pull skips excluded paths', () => {
  it('full pull (reconcile) does not download or write an excluded path; the next upload drops it from the cloud', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const files = { 'Default/Preferences': 'p1', [SECRET_PATH]: SECRET }
    seed(store, version(V1, null, 'full', files), files)
    const dir = await browserDir()

    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).resolves.toBe('full')
    expect(await readFile(join(dir, 'Default/Preferences'), 'utf8')).toBe('p1')
    await expect(stat(join(dir, '.proxy-core'))).rejects.toThrow()
    expect(vi.mocked(api.downloadSyncObject).mock.calls.map(call => call[1])).not.toContain(sha(SECRET))
    // 目录是干净的：不应因为这条排除路径提示「强制上传」
    expect((await assessForceUploadHint(dir, store.getHead('b1'))).recommended).toBe(false)

    const pushed = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i1', browserDir: dir, mode: 'delta' })
    expect(pushed.deleted).toContain(SECRET_PATH)
    expect(Object.keys(pushed.files)).toEqual(['Default/Preferences'])
  })

  it('delta pull does not download or write an excluded path; the next upload drops it from the cloud', async () => {
    const store = new InMemorySyncStore()
    const api = createMockSyncApiClient(store)
    const v1Files = { 'Default/Preferences': 'p1' }
    seed(store, version(V1, null, 'full', v1Files), v1Files)
    const dir = await browserDir()
    await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })

    const v2Files = { 'Default/Preferences': 'p2', [SECRET_PATH]: SECRET }
    seed(store, version(V2, V1, 'delta', v2Files), v2Files)
    vi.mocked(api.downloadSyncObject).mockClear()

    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).resolves.toBe('delta')
    expect(await readFile(join(dir, 'Default/Preferences'), 'utf8')).toBe('p2')
    await expect(stat(join(dir, '.proxy-core'))).rejects.toThrow()
    expect(vi.mocked(api.downloadSyncObject).mock.calls.map(call => call[1])).toEqual([sha('p2')])
    expect((await assessForceUploadHint(dir, store.getHead('b1'))).recommended).toBe(false)

    const pushed = await uploadBrowserSync({ api, browserId: 'b1', instanceId: 'i1', browserDir: dir, mode: 'delta' })
    expect(pushed.deleted).toContain(SECRET_PATH)
    expect(Object.keys(pushed.files)).toEqual(['Default/Preferences'])
  })
})
