import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSyncHead, BrowserSyncVersion } from '@mb-browser/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApiClient } from '../api/client.js'
import { buildBrowserManifest } from './browser-manifest.js'
import { createBundleTarGzip } from './bundle-tar.js'
import { saveLocalSyncState } from './local-sync-state.js'
import { executeUploadWithPolicy, pullBrowserSync } from './version-sync.js'

/**
 * Admin 快照恢复 / 克隆写入的 full 版本 files 为空，内容以 bundle 为准。
 * 客户端不得把空 files 当作目标 manifest 清空本地。
 */
const roots: string[] = []
const V1 = '11111111-1111-4111-8111-111111111111'
const RESTORE = '33333333-3333-4333-8333-333333333333'

async function tmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true })
    await writeFile(join(dir, rel), body)
  }
}

async function readTree(dir: string): Promise<Record<string, string>> {
  const manifest = await buildBrowserManifest(dir)
  const out: Record<string, string> = {}
  for (const rel of Object.keys(manifest).sort())
    out[rel] = await readFile(join(dir, rel), 'utf8')
  return out
}

const BUNDLE_FILES = { 'Default/Preferences': 'restored-prefs', 'Local State': 'restored-ls' }

function restoreRecord(overrides: Partial<BrowserSyncVersion> = {}): BrowserSyncVersion {
  return {
    version: RESTORE,
    parentVersion: V1,
    type: 'full',
    browserId: 'b1',
    lastFullVersion: RESTORE,
    lastFullAt: '2026-01-02T00:00:00.000Z',
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    uploadedBytes: 100,
    createdAt: '2026-01-02T00:00:00.000Z',
    files: {},
    deleted: [],
    manifestSource: 'bundle',
    ...overrides,
  }
}

async function fakeApi(record: BrowserSyncVersion) {
  const src = await tmp('mb-bundle-src-')
  await writeTree(src, BUNDLE_FILES)
  const tarPath = join(await tmp('mb-bundle-tar-'), 'b.tar.gz')
  await createBundleTarGzip(src, tarPath)
  const bundle = await readFile(tarPath)

  const pushed: BrowserSyncVersion[] = []
  let head: BrowserSyncHead = {
    browserId: 'b1',
    version: record.version,
    type: 'full',
    lastFullVersion: record.version,
    lastFullAt: record.lastFullAt,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    updatedAt: record.createdAt,
  }
  const versions = new Map<string, BrowserSyncVersion>([[record.version, record]])
  const api = {
    getSyncHead: async () => head,
    getSyncVersion: async (_b: string, v: string) => {
      const r = versions.get(v)
      if (!r)
        throw new Error(`version ${v} not found`)
      return r
    },
    // bundle 为准的 head 要求 bundle 标记的版本就是 head
    getSyncStatus: async () => ({ bundleVersion: record.version }),
    requestDownloadCredentials: async () => ({ mode: 'worker_proxy', objects: {} }),
    requestUploadCredentials: async () => ({ mode: 'worker_proxy', objects: {} }),
    downloadBundle: async () => bundle.buffer.slice(bundle.byteOffset, bundle.byteOffset + bundle.byteLength),
    uploadBundle: async () => {},
    uploadBundleStaging: async () => ({ ok: true, size: 0 }),
    uploadSyncObject: async () => {},
    downloadSyncObject: async () => null,
    pushSyncVersion: async (_b: string, v: BrowserSyncVersion) => {
      pushed.push(v)
      versions.set(v.version, v)
      head = { ...head, version: v.version, type: v.type }
    },
  } as unknown as ApiClient
  return { api, pushed }
}

async function browserDirWithShadow(): Promise<string> {
  const root = await tmp('mb-d2-')
  const dir = join(root, 'profiles', 'b1')
  await writeTree(dir, { 'Default/Preferences': 'mine', 'Cookies': 'local-cookies' })
  await mkdir(join(dir, 'Cache'), { recursive: true })
  await writeFile(join(dir, 'Cache', 'data_0'), 'cache')
  await saveLocalSyncState(dir, {
    version: V1,
    lastFullVersion: V1,
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 0,
    postponeFullDeltasRemaining: 0,
    files: await buildBrowserManifest(dir),
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  return dir
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('pull of a bundle-sourced head', () => {
  it('with a local shadow: directory ends up equal to the bundle, not empty', async () => {
    const dir = await browserDirWithShadow()
    const { api } = await fakeApi(restoreRecord())
    expect(await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })).toBe('full')
    expect(await readTree(dir)).toEqual(BUNDLE_FILES)
    // 排除路径不动
    expect(await readFile(join(dir, 'Cache', 'data_0'), 'utf8')).toBe('cache')
  })

  it('without a local shadow: directory ends up equal to the bundle', async () => {
    const root = await tmp('mb-d2-fresh-')
    const dir = join(root, 'profiles', 'b1')
    await mkdir(dir, { recursive: true })
    const { api } = await fakeApi(restoreRecord({ parentVersion: null }))
    await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })
    expect(await readTree(dir)).toEqual(BUNDLE_FILES)
  })

  it('treats legacy restore records (full + empty files, no manifestSource) the same way', async () => {
    const dir = await browserDirWithShadow()
    const legacy = restoreRecord()
    delete legacy.manifestSource
    const { api } = await fakeApi(legacy)
    await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })
    expect(await readTree(dir)).toEqual(BUNDLE_FILES)
  })

  it('the next Stop upload is a full version with a non-empty manifest', async () => {
    const dir = await browserDirWithShadow()
    const { api, pushed } = await fakeApi(restoreRecord())
    await pullBrowserSync({ api, browserId: 'b1', browserDir: dir })
    await writeFile(join(dir, 'Default', 'Preferences'), 'edited-after-restore')
    await executeUploadWithPolicy({ api, browserId: 'b1', instanceId: 'i1', browserDir: dir })
    expect(pushed).toHaveLength(1)
    expect(pushed[0]!.type).toBe('full')
    expect(Object.keys(pushed[0]!.files).sort()).toEqual(['Default/Preferences', 'Local State'])
  })
})
