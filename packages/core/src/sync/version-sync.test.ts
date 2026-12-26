import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApiClient } from '../api/client.js'
import { saveLocalSyncState } from './local-sync-state.js'
import { resolveInsideBrowserDir, SyncIntegrityError } from './safe-path.js'
import { pullBrowserSync } from './version-sync.js'

const roots: string[] = []
const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

async function makeBrowserDir(): Promise<{ root: string, browserDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'mb-pull-'))
  roots.push(root)
  const browserDir = join(root, 'profiles', 'b1')
  await mkdir(browserDir, { recursive: true })
  await saveLocalSyncState(browserDir, {
    version: V1,
    lastFullVersion: V1,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    postponeFullDeltasRemaining: 0,
    files: {},
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  return { root, browserDir }
}

function fakeApi(version: Partial<BrowserSyncVersion>, objects: Record<string, string>): ApiClient {
  const head: BrowserSyncHead = {
    browserId: 'b1',
    version: V2,
    type: 'delta',
    lastFullVersion: V1,
    lastFullAt: null,
    deltaBytesSinceLastFull: 1,
    deltaCountSinceLastFull: 1,
    updatedAt: '2026-01-02T00:00:00.000Z',
  }
  const record: BrowserSyncVersion = {
    version: V2,
    parentVersion: V1,
    type: 'delta',
    browserId: 'b1',
    lastFullVersion: V1,
    lastFullAt: null,
    deltaBytesSinceLastFull: 1,
    deltaCountSinceLastFull: 1,
    uploadedBytes: 1,
    createdAt: head.updatedAt,
    files: {},
    deleted: [],
    ...version,
  }
  return {
    getSyncHead: async () => head,
    getSyncVersion: async (_id: string, v: string) => {
      if (v !== V2)
        throw new Error('not found')
      return record
    },
    downloadSyncObject: async (_id: string, hash: string) => {
      const body = objects[hash]
      return body === undefined ? null : new TextEncoder().encode(body).buffer
    },
  } as unknown as ApiClient
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('resolveInsideBrowserDir', () => {
  it('resolves safe paths inside the dir', () => {
    // resolve：Windows 上结果带盘符，期望值也要按同样方式解析
    expect(resolveInsideBrowserDir('/data/b1', 'Default/Preferences')).toBe(resolve('/data/b1', 'Default', 'Preferences'))
  })

  it.each(['../x', 'a/../../x', '/etc/passwd', 'C:/x', 'a\\b', ''])('throws SyncIntegrityError for %j', (p) => {
    expect(() => resolveInsideBrowserDir('/data/b1', p)).toThrow(SyncIntegrityError)
  })
})

describe('pullBrowserSync integrity', () => {
  it('refuses to write outside browserDir for a ../ file key', async () => {
    const { root, browserDir } = await makeBrowserDir()
    const api = fakeApi({ files: { '../../evil': { hash: sha256('pwn'), size: 3 } } }, { [sha256('pwn')]: 'pwn' })
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir })).rejects.toThrow(SyncIntegrityError)
    await expect(stat(join(root, 'evil'))).rejects.toThrow()
  })

  it('refuses to delete outside browserDir for a ../ deleted entry', async () => {
    const { root, browserDir } = await makeBrowserDir()
    await writeFile(join(root, 'keep.txt'), 'keep')
    const api = fakeApi({ deleted: ['../../keep.txt'] }, {})
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir })).rejects.toThrow(SyncIntegrityError)
    expect(await readFile(join(root, 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('aborts on hash mismatch without overwriting the target', async () => {
    const { browserDir } = await makeBrowserDir()
    await mkdir(join(browserDir, 'Default'), { recursive: true })
    await writeFile(join(browserDir, 'Default', 'Preferences'), 'orig')
    const api = fakeApi({ files: { 'Default/Preferences': { hash: sha256('good'), size: 4 } } }, { [sha256('good')]: 'evil' })
    await expect(pullBrowserSync({ api, browserId: 'b1', browserDir })).rejects.toThrow(SyncIntegrityError)
    expect(await readFile(join(browserDir, 'Default', 'Preferences'), 'utf8')).toBe('orig')
  })

  it('applies a legitimate delta', async () => {
    const { browserDir } = await makeBrowserDir()
    const api = fakeApi({ files: { 'Default/Preferences': { hash: sha256('good'), size: 4 } } }, { [sha256('good')]: 'good' })
    expect(await pullBrowserSync({ api, browserId: 'b1', browserDir })).toBe('delta')
    expect(await readFile(join(browserDir, 'Default', 'Preferences'), 'utf8')).toBe('good')
  })
})
