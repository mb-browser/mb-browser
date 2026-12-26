import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LocalSyncState, BrowserSyncVersion } from '@mb-browser/shared'
import { writeFileAtomic } from '../fs/atomic-write.js'

export const LOCAL_SYNC_STATE_FILENAME = '.mb-sync-state.json'

export function localSyncStatePath(browserDir: string): string {
  return join(browserDir, LOCAL_SYNC_STATE_FILENAME)
}

/**
 * 文件不存在或内容损坏 → null（无基线）。
 * 其余读错误（EBUSY / EACCES 等）抛出——当成「无基线」会弹「基线未知」冲突框，
 * 用户选「保留云端」就丢掉未同步的改动，而影子其实还在。
 */
export async function loadLocalSyncState(browserDir: string): Promise<LocalSyncState | null> {
  let raw: string
  try {
    raw = await readFile(localSyncStatePath(browserDir), 'utf8')
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // ENOTDIR：browserDir 本身还不存在 / 不是目录
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return null
    throw err
  }
  try {
    return JSON.parse(raw) as LocalSyncState
  }
  catch {
    return null
  }
}

export async function saveLocalSyncState(browserDir: string, state: LocalSyncState): Promise<void> {
  // 临时文件 → fsync → rename，写到一半崩溃不会留下损坏的影子（损坏 = 读成 null = 无基线）
  await writeFileAtomic(localSyncStatePath(browserDir), `${JSON.stringify(state, null, 2)}\n`)
}

export function manifestFromSyncState(state: LocalSyncState | null): BrowserSyncVersion['files'] | null {
  if (!state)
    return null
  return state.files
}
