/**
 * 启动前拉取失败。启动必须中止（不能以空白 / 陈旧 profile 继续，否则 Stop 会把它推成新 head）。
 * code 经 IPC 透传给 renderer。
 */
export class SyncPullFailedError extends Error {
  readonly code = 'sync_pull_failed'

  constructor(readonly cause: unknown) {
    super(`Sync pull failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'SyncPullFailedError'
  }
}
