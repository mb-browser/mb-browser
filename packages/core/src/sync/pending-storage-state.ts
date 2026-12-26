import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../fs/atomic-write.js'

/**
 * Stop 时采集的 storage-state 要随「将要 push 的版本」暂存，push 成功才提升为正式对象。
 * push 失败后它不能只留在内存里——强制上传、冲突处置「保留本机」、下次 Stop 的重试都要能带上它，
 * 否则新 head 推上去了，云端的 storage-state 却停在更早的会话（跨 OS 启动会注入旧登录态）。
 *
 * 文件在 browserDir 内、排除在同步之外，权限 0600（内容是 Cookie）。
 */
export const PENDING_STORAGE_STATE_FILENAME = '.mb-pending-storage-state.json'

export function pendingStorageStatePath(browserDir: string): string {
  return join(browserDir, PENDING_STORAGE_STATE_FILENAME)
}

export async function savePendingStorageState(browserDir: string, state: unknown): Promise<void> {
  await writeFileAtomic(pendingStorageStatePath(browserDir), JSON.stringify(state), { mode: 0o600 })
}

/** 没有或内容损坏都返回 null：它只是「把登录态带上」的优化，读不出来不能阻断 profile 的上传。 */
export async function readPendingStorageState(browserDir: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(pendingStorageStatePath(browserDir), 'utf8')) as unknown
  }
  catch {
    return null
  }
}

export async function clearPendingStorageState(browserDir: string): Promise<void> {
  await rm(pendingStorageStatePath(browserDir), { force: true })
}
