import type { BrowserSyncVersion } from './types.js'

/**
 * Worker 物化 bundle 的硬上限（放在 shared，两端共用）：
 * 服务端超过即放弃物化；客户端本地 manifest 总字节超过即一律走 full 上传，由客户端自己产出 bundle。
 */
export const SERVER_MATERIALIZE_MAX_BYTES = 120 * 1024 * 1024

/**
 * 版本内容是否以 bundle 为准：显式 `manifestSource: 'bundle'`，
 * 或旧服务端写入的「full 且 files 为空」恢复 / 克隆记录（真实 profile 不会是空 manifest）。
 */
export function isBundleManifestVersion(version: Pick<BrowserSyncVersion, 'type' | 'files' | 'manifestSource'>): boolean {
  if (version.manifestSource === 'bundle')
    return true
  if (version.manifestSource === 'client')
    return false
  return version.type === 'full' && Object.keys(version.files ?? {}).length === 0
}
