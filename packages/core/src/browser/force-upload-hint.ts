import { hasLocalBrowserData } from './browser-restore.js'
import { buildBrowserManifest, diffManifests } from '../sync/browser-manifest.js'
import { loadLocalSyncState } from '../sync/local-sync-state.js'
import { readPullPending } from '../sync/pull-pending.js'
import { shouldExcludeBrowserSyncPath } from '../sync/exclude-paths.js'

export type ForceUploadReason
  = | 'local_dirty'
    | 'no_cloud_yet'
    | 'clean'
    | 'no_local_data'
    /** 上次拉取中断；强制上传会被拒，不推荐 */
    | 'pull_incomplete'

export interface ForceUploadHint {
  /** 建议显示「强制上传」：本机有未推上云的变更，或尚无云端 head。 */
  recommended: boolean
  reason: ForceUploadReason
  changedFiles: number
  uploadBytes: number
}

/**
 * 对比当前磁盘 manifest 与上次成功上传的 local sync state（及云端 head）。
 * 不扫描远端 object；仅本地哈希 + 可选 head 是否存在。
 */
export async function assessForceUploadHint(
  browserDir: string,
  head: { version: string } | null,
): Promise<ForceUploadHint> {
  if (!(await hasLocalBrowserData(browserDir))) {
    return {
      recommended: false,
      reason: 'no_local_data',
      changedFiles: 0,
      uploadBytes: 0,
    }
  }

  if (await readPullPending(browserDir)) {
    return {
      recommended: false,
      reason: 'pull_incomplete',
      changedFiles: 0,
      uploadBytes: 0,
    }
  }

  const local = await loadLocalSyncState(browserDir)
  const current = await buildBrowserManifest(browserDir)
  const diff = diffManifests(local?.files ?? null, current)
  // 影子里可能留有拉取时跳过的排除路径（等下次上传从云端删掉），不算本机变更
  const changedFiles = Object.keys(diff.added).length
    + Object.keys(diff.changed).length
    + diff.deleted.filter(relPath => !shouldExcludeBrowserSyncPath(relPath)).length

  if (changedFiles > 0) {
    return {
      recommended: true,
      reason: 'local_dirty',
      changedFiles,
      uploadBytes: diff.uploadBytes,
    }
  }

  if (!head && Object.keys(current).length > 0) {
    return {
      recommended: true,
      reason: 'no_cloud_yet',
      changedFiles: 0,
      uploadBytes: 0,
    }
  }

  return {
    recommended: false,
    reason: 'clean',
    changedFiles: 0,
    uploadBytes: 0,
  }
}
