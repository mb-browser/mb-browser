import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { saveLocalSyncState } from '../sync/local-sync-state.js'
import { assessForceUploadHint } from './force-upload-hint.js'

const dirs: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function tempBrowser(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mb-upload-hint-'))
  dirs.push(dir)
  await mkdir(join(dir, 'Default'), { recursive: true })
  await writeFile(join(dir, 'Default', 'Preferences'), '{"profile":{}}', 'utf8')
  return dir
}

describe('assessForceUploadHint', () => {
  it('recommends when local files exist but never uploaded', async () => {
    const dir = await tempBrowser()
    const hint = await assessForceUploadHint(dir, null)
    expect(hint.recommended).toBe(true)
    expect(hint.reason).toBe('local_dirty')
    expect(hint.changedFiles).toBeGreaterThan(0)
  })

  it('is clean when disk matches last sync state and cloud head exists', async () => {
    const dir = await tempBrowser()
    const first = await assessForceUploadHint(dir, null)
    expect(first.recommended).toBe(true)

    // 模拟上传成功后的快照
    const { buildBrowserManifest } = await import('../sync/browser-manifest.js')
    const files = await buildBrowserManifest(dir)
    await saveLocalSyncState(dir, {
      version: 'v1',
      lastFullVersion: 'v1',
      lastFullAt: new Date().toISOString(),
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files,
      updatedAt: new Date().toISOString(),
    })

    const hint = await assessForceUploadHint(dir, { version: 'v1' })
    expect(hint.recommended).toBe(false)
    expect(hint.reason).toBe('clean')
  })

  it('recommends when disk changed after last sync', async () => {
    const dir = await tempBrowser()
    const { buildBrowserManifest } = await import('../sync/browser-manifest.js')
    const files = await buildBrowserManifest(dir)
    await saveLocalSyncState(dir, {
      version: 'v1',
      lastFullVersion: 'v1',
      lastFullAt: new Date().toISOString(),
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      postponeFullDeltasRemaining: 0,
      files,
      updatedAt: new Date().toISOString(),
    })

    await writeFile(join(dir, 'Default', 'Cookies'), 'new-cookies', 'utf8')
    const hint = await assessForceUploadHint(dir, { version: 'v1' })
    expect(hint.recommended).toBe(true)
    expect(hint.reason).toBe('local_dirty')
  })

  it('is not recommended with empty dir', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-upload-hint-empty-'))
    dirs.push(dir)
    const hint = await assessForceUploadHint(dir, null)
    expect(hint.recommended).toBe(false)
    expect(hint.reason).toBe('no_local_data')
  })
})
