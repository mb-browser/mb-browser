import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSyncHead } from '@mb-browser/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { buildBrowserManifest } from './browser-manifest.js'
import { saveLocalSyncState } from './local-sync-state.js'
import { detectSyncConflict, pruneToManifest } from './sync-conflict.js'

const dirs: string[] = []

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mb-conflict-'))
  dirs.push(dir)
  return dir
}

function makeHead(version: string): BrowserSyncHead {
  return {
    browserId: 'b1',
    version,
    type: 'delta',
    lastFullVersion: 'v-full',
    lastFullAt: null,
    deltaBytesSinceLastFull: 0,
    deltaCountSinceLastFull: 1,
    updatedAt: '2026-11-21T10:00:00.000Z',
  }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('detectSyncConflict', () => {
  it('returns null without a local baseline when the directory has no synced files', async () => {
    const dir = await makeDir()
    expect(await detectSyncConflict(dir, makeHead('v2'))).toBeNull()
    // 目录不存在同样不算冲突（新机器第一次打开）
    expect(await detectSyncConflict(join(dir, 'missing'), makeHead('v2'))).toBeNull()
  })

  it('reports a conflict with an unknown baseline when local data exists without a sync state', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'Cookies'), 'abc')
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), '{}')
    expect(await detectSyncConflict(dir, makeHead('v2'), 'b1')).toEqual({
      browserId: 'b1',
      localVersion: null,
      headVersion: 'v2',
      changedFiles: 2,
      uploadBytes: 5,
    })
  })

  it('ignores untracked local data when there is no remote head', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'Cookies'), 'abc')
    expect(await detectSyncConflict(dir, null)).toBeNull()
  })

  it('returns null when local version equals head (no need to scan files)', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'Cookies'), 'changed-locally')
    const manifest = await buildBrowserManifest(dir)
    await saveLocalSyncState(dir, {
      version: 'v2',
      lastFullVersion: 'v2',
      lastFullAt: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files: manifest,
      updatedAt: '2026-11-21T10:00:00.000Z',
    })
    expect(await detectSyncConflict(dir, makeHead('v2'))).toBeNull()
  })

  it('returns null when head advanced but local files are clean', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'Cookies'), 'a')
    const manifest = await buildBrowserManifest(dir)
    await saveLocalSyncState(dir, {
      version: 'v1',
      lastFullVersion: 'v1',
      lastFullAt: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files: manifest,
      updatedAt: '2026-11-21T10:00:00.000Z',
    })
    expect(await detectSyncConflict(dir, makeHead('v2'))).toBeNull()
  })

  it('reports a conflict when local files changed and head advanced', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'Cookies'), 'a')
    const manifest = await buildBrowserManifest(dir)
    await saveLocalSyncState(dir, {
      version: 'v1',
      lastFullVersion: 'v1',
      lastFullAt: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files: manifest,
      updatedAt: '2026-11-21T10:00:00.000Z',
    })
    await writeFile(join(dir, 'Cookies'), 'b')
    await writeFile(join(dir, 'new-file'), 'x')

    const conflict = await detectSyncConflict(dir, makeHead('v2'), 'b1')
    expect(conflict).toMatchObject({
      browserId: 'b1',
      localVersion: 'v1',
      headVersion: 'v2',
    })
    expect(conflict?.changedFiles).toBeGreaterThanOrEqual(2)
  })
})

describe('pruneToManifest', () => {
  it('removes sync-scope files missing from the target manifest but keeps excluded caches', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'Cookies'), 'target')
    await writeFile(join(dir, 'stale.txt'), 'stale')
    await mkdir(join(dir, 'Cache'), { recursive: true })
    await writeFile(join(dir, 'Cache', 'data.bin'), 'cache')

    const target = await buildBrowserManifest(dir)
    const staleEntry = target['stale.txt']
    expect(staleEntry).toBeTruthy()
    delete target['stale.txt']

    const removed = await pruneToManifest(dir, target)
    expect(removed).toContain('stale.txt')
    await expect(stat(join(dir, 'stale.txt'))).rejects.toThrow()
    expect(await readFile(join(dir, 'Cookies'), 'utf8')).toBe('target')
    // 缓存目录不在同步范围，必须保留
    expect(await readFile(join(dir, 'Cache', 'data.bin'), 'utf8')).toBe('cache')
  })
})
