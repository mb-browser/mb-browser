/** Chromium userDataDir 下不参与同步 manifest 与 bundle 的路径段。 */
export const BROWSER_SYNC_EXCLUDE_SEGMENTS = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'ShaderCache',
  'GrShaderCache',
  'DawnCache',
  'DawnWebGPUCache',
  'GraphiteDawnCache',
  'Media Cache',
  'VideoDecodeStats',
  'Safe Browsing',
  'BrowserMetrics',
  'Crashpad',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  // 跨 OS 隔离出的密文 Cookie，不应再同步回去
  '.mb-cookie-quarantine',
  // 旧版本把代理内核配置（含节点凭据）放在 browserDir 内；现已移出，残留也绝不同步
  '.proxy-core',
])

export const BROWSER_SYNC_EXCLUDE_FILES = new Set([
  '.mb-sync-state.json',
  'DevToolsActivePort',
  // 便携包运行标记（package/launch.ts）
  '.mb-run',
  // 拉取未完成标记（sync/pull-pending.ts）
  '.mb-pull-pending',
  // Stop 时采集、尚未随版本提交的 storage-state（sync/pending-storage-state.ts；内容是 Cookie）
  '.mb-pending-storage-state.json',
])

/** 本地同步影子 / 拉取标记原子写的临时文件（`<name>.tmp-<uuid>`）。 */
const SYNC_STATE_TMP_RE = /^\.mb-(?:sync-state\.json|pull-pending|pending-storage-state\.json)\.tmp-/

/**
 * 唯一的同步排除判断：manifest 构建、全量 bundle 打包与解包、便携包导出共用（避免漂移）。
 * 路径相对 browserDir，接受 `\\` 与 `./` 前缀。
 */
export function shouldExcludeBrowserSyncPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')
  if (BROWSER_SYNC_EXCLUDE_FILES.has(normalized) || SYNC_STATE_TMP_RE.test(normalized))
    return true

  const parts = normalized.split('/')
  for (const part of parts) {
    if (BROWSER_SYNC_EXCLUDE_SEGMENTS.has(part))
      return true
  }
  return false
}
