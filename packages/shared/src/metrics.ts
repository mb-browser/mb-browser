/** Admin 可观测性聚合（最小实现）。 */
export interface AdminErrorEventCount {
  /** 稳定事件名；旧日志无 event 时回退 logger name。 */
  event: string
  count: number
}

/** 基于 sync_log 的 lock_acquire → 下一条 lock_release 会话时长。 */
export interface SyncSessionDurationStats {
  count: number
  p50Ms: number | null
  p95Ms: number | null
}

export interface AdminMetrics {
  activeInstanceCount: number
  staleHeartbeatCount: number
  syncFailCount24h: number
  errorCount24h: number
  topErrorEvents24h: AdminErrorEventCount[]
  syncSessionDuration: SyncSessionDurationStats
  lastDbBackupAt: string | null
  lastDbBackupOk: boolean | null
}