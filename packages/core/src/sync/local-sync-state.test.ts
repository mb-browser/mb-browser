import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectSyncConflict } from './sync-conflict.js'
import { loadLocalSyncState, localSyncStatePath } from './local-sync-state.js'

/** 读不到影子 ≠ 没有影子。 */
describe('loadLocalSyncState distinguishes "absent" from "unreadable"', () => {
  const roots: string[] = []

  afterEach(async () => {
    for (const r of roots.splice(0))
      await rm(r, { recursive: true, force: true })
  })

  async function tmp(): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), 'mb-shadow-'))
    roots.push(d)
    return d
  }

  it('missing file or missing directory → null', async () => {
    const dir = await tmp()
    expect(await loadLocalSyncState(dir)).toBeNull()
    expect(await loadLocalSyncState(join(dir, 'nope'))).toBeNull()
  })

  it('corrupt JSON → null (no usable baseline)', async () => {
    const dir = await tmp()
    await writeFile(localSyncStatePath(dir), '{"version": ')
    expect(await loadLocalSyncState(dir)).toBeNull()
  })

  it('read error other than ENOENT → throws, and is not reported as a baseline-unknown conflict', async () => {
    const dir = await tmp()
    await mkdir(join(dir, 'Default'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Preferences'), 'unsynced')
    // 用目录占位让 readFile 以 EISDIR 失败（代替 EBUSY / EACCES，root 下 chmod 不生效）
    await mkdir(localSyncStatePath(dir))
    await expect(loadLocalSyncState(dir)).rejects.toMatchObject({ code: 'EISDIR' })

    const head = {
      browserId: 'b1',
      version: 'v2',
      type: 'full' as const,
      lastFullVersion: 'v2',
      lastFullAt: null,
      deltaBytesSinceLastFull: 0,
      deltaCountSinceLastFull: 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    await expect(detectSyncConflict(dir, head, 'b1')).rejects.toMatchObject({ code: 'EISDIR' })
  })
})
