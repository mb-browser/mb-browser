import { rm } from 'node:fs/promises'
import { isBundleManifestVersion } from '@mb-browser/shared'
import type { BrowserSyncHead, BrowserSyncVersion, LocalSyncState, SyncConflictInfo } from '@mb-browser/shared'
import { ApiHttpError, type ApiClient } from '../api/client.js'
import { buildBrowserManifest, diffManifests } from './browser-manifest.js'
import { shouldExcludeBrowserSyncPath } from './exclude-paths.js'
import { loadLocalSyncState, saveLocalSyncState } from './local-sync-state.js'
import { readPullPending } from './pull-pending.js'
import { resolveInsideBrowserDir } from './safe-path.js'

/** 首页/停止流程可识别的冲突错误；info 经 IPC 传给 renderer 做三选。 */
export class SyncConflictError extends Error {
  constructor(readonly info: SyncConflictInfo) {
    super('Sync conflict: local changes and remote head have diverged')
    this.name = 'SyncConflictError'
  }
}

/**
 * 影子版本落后于 head，但磁盘内容与 head 的 manifest 完全一致——
 * 是本机自己推的版本没记下来（响应丢失、影子写失败、两步之间崩溃），或另一端推了相同内容。
 * 把影子对齐到 head 并返回该版本记录；不一致、head 以 bundle 为准或记录已不存在时返回 null。
 * 读版本记录的网络 / 5xx 错误照常抛出。
 */
export async function adoptHeadIfIdentical(options: {
  api: Pick<ApiClient, 'getSyncVersion'>
  browserId: string
  browserDir: string
  head: BrowserSyncHead
  local: LocalSyncState
  current: BrowserSyncVersion['files']
}): Promise<BrowserSyncVersion | null> {
  const { api, browserId, browserDir, head, local, current } = options
  const record = await api.getSyncVersion(browserId, head.version).catch((err) => {
    if (err instanceof ApiHttpError && err.status === 404)
      return null
    throw err
  })
  if (!record || isBundleManifestVersion(record))
    return null

  const remote = Object.entries(record.files).filter(([relPath]) => !shouldExcludeBrowserSyncPath(relPath))
  if (remote.length !== Object.keys(current).length)
    return null
  for (const [relPath, entry] of remote) {
    if (current[relPath]?.hash !== entry.hash)
      return null
  }

  await saveLocalSyncState(browserDir, {
    version: head.version,
    lastFullVersion: head.lastFullVersion,
    lastFullAt: head.lastFullAt,
    deltaBytesSinceLastFull: head.deltaBytesSinceLastFull,
    deltaCountSinceLastFull: head.deltaCountSinceLastFull,
    postponeFullDeltasRemaining: local.postponeFullDeltasRemaining ?? 0,
    files: record.files,
    updatedAt: head.updatedAt,
  })
  return record
}

/**
 * 检测「本地有未上传修改，且 head 已前进」：
 * - 无云端 / 版本相同 → 无冲突（版本相同不扫描目录）
 * - 无本地 baseline：本机目录为空 → 无冲突；有数据 → 冲突（基线未知，不能默默覆盖）
 * - 有拉取未完成标记 → 无冲突（下一步的拉取会强制全量对账到 head）
 * - 仅当本地 manifest 相对 baseline 有变更才算冲突；纯落后于云端只需 pull
 * - 传了 api：本地有变更但磁盘与 head 一致时对齐影子，不算冲突
 */
export async function detectSyncConflict(
  browserDir: string,
  head: BrowserSyncHead | null,
  browserId?: string,
  api?: Pick<ApiClient, 'getSyncVersion'>,
): Promise<SyncConflictInfo | null> {
  if (!head)
    return null

  // 未完成的拉取留下的差异不是用户修改，不能交给用户选「保留本机」
  if (await readPullPending(browserDir))
    return null

  const local = await loadLocalSyncState(browserDir)
  if (!local) {
    // 本机有数据却没有基线（影子丢失 / 损坏、旧版本遗留、手工拷入）：无法判断它与云端的先后，
    // 直接全量拉取会不加提示地覆盖它。交给用户三选；localVersion 为 null 表示「基线未知」。
    // 目录还不存在（新机器第一次打开）等同于没有数据
    const untracked = await buildBrowserManifest(browserDir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR')
        return {}
      throw err
    })
    const untrackedFiles = Object.keys(untracked).length
    if (untrackedFiles === 0)
      return null
    return {
      browserId,
      localVersion: null,
      headVersion: head.version,
      changedFiles: untrackedFiles,
      uploadBytes: diffManifests({}, untracked).uploadBytes,
    }
  }
  if (local.version === head.version)
    return null

  const current = await buildBrowserManifest(browserDir)
  const diff = diffManifests(local.files, current)
  const changedFiles = Object.keys(diff.added).length + Object.keys(diff.changed).length
  if (changedFiles === 0)
    return null

  if (api && await adoptHeadIfIdentical({ api, browserId: browserId ?? head.browserId, browserDir, head, local, current }))
    return null

  return {
    browserId,
    localVersion: local.version,
    headVersion: head.version,
    changedFiles,
    uploadBytes: diff.uploadBytes,
  }
}

/**
 * 删除同步范围内、但不在目标 manifest 中的本地文件。
 * 用于「保留云端」后不残留本地增量（否则下次上传会再次带回）。
 * 只遍历 manifest 已排除缓存后的范围，不会碰 Chromium 运行时文件。
 */
export async function pruneToManifest(
  browserDir: string,
  targetFiles: Record<string, { hash: string, size: number }>,
): Promise<string[]> {
  const current = await buildBrowserManifest(browserDir)
  const removed: string[] = []
  for (const relPath of Object.keys(current)) {
    if (targetFiles[relPath])
      continue
    // 本地遍历得到的路径本就在目录内；语法不合规（如 Linux 上含反斜杠）的文件跳过而非中止
    let target: string
    try {
      target = resolveInsideBrowserDir(browserDir, relPath)
    }
    catch {
      continue
    }
    await rm(target, { force: true }).catch(() => {})
    removed.push(relPath)
  }
  return removed
}
