export const DELTA_BYTES_FULL_THRESHOLD = 20 * 1024 * 1024
export const MAX_DELTA_COUNT_SINCE_FULL = 120
export const FULL_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const POSTPONE_FULL_MAX_DELTAS = 10
export const MAX_DELTA_CHAIN_DEPTH = 30
/** Worker 物化硬上限（定义在 shared，两端共用） */
export { SERVER_MATERIALIZE_MAX_BYTES } from '@mb-browser/shared'
/** 接近物化上限时强制客户端全量，忽略 postpone */
export const FORCE_FULL_BEFORE_MATERIALIZE_BYTES = 80 * 1024 * 1024

export type SyncTransferMode = 'full' | 'delta'

export type UploadSyncPlan
  = | { mode: 'full', reason: string }
    | { mode: 'delta', reason: string }
    | { mode: 'prompt_full', reason: string, allowPostpone: true }

export type PullSyncPlan
  = | { mode: 'full', reason: string }
    | { mode: 'delta', reason: string }

export interface UploadPolicyInput {
  hasLocalBaseline: boolean
  isManualSnapshot: boolean
  lastFullAtMs: number | null
  nowMs?: number
  deltaBytesSinceLastFull: number
  deltaCountSinceLastFull: number
  postponeFullDeltasRemaining: number
}

export interface PullPolicyInput {
  hasLocalBaseline: boolean
  hasCompleteVersionChain: boolean
  pendingPullBytes: number
  deltaChainDepth: number
}

function daysSince(ms: number | null, nowMs: number): number {
  if (ms == null)
    return Number.POSITIVE_INFINITY
  return (nowMs - ms) / (24 * 60 * 60 * 1000)
}

/**
 * 在 Stop/同步前决定上传模式（ADR-006）。
 */
export function evaluateUploadPlan(input: UploadPolicyInput): UploadSyncPlan {
  const nowMs = input.nowMs ?? Date.now()

  if (!input.hasLocalBaseline)
    return { mode: 'full', reason: 'no_local_baseline' }

  if (input.isManualSnapshot)
    return { mode: 'full', reason: 'manual_history_snapshot' }

  // 接近 Worker 物化上限：强制全量，不可 postpone
  if (input.deltaBytesSinceLastFull >= FORCE_FULL_BEFORE_MATERIALIZE_BYTES) {
    return { mode: 'full', reason: 'approach_server_materialize_limit' }
  }

  const staleByAge = daysSince(input.lastFullAtMs, nowMs) >= 30
  const staleByBytes = input.deltaBytesSinceLastFull > DELTA_BYTES_FULL_THRESHOLD
  const staleByCount = input.deltaCountSinceLastFull >= MAX_DELTA_COUNT_SINCE_FULL

  if (staleByAge || staleByBytes || staleByCount) {
    const parts: string[] = []
    if (staleByAge)
      parts.push('30_days_since_full')
    if (staleByBytes)
      parts.push('delta_bytes_over_20mb')
    if (staleByCount)
      parts.push(`delta_count_${MAX_DELTA_COUNT_SINCE_FULL}`)

    if (input.postponeFullDeltasRemaining > 0) {
      return {
        mode: 'delta',
        reason: `postponed_full_${input.postponeFullDeltasRemaining}_remaining`,
      }
    }

    return {
      mode: 'prompt_full',
      reason: parts.join(','),
      allowPostpone: true,
    }
  }

  return { mode: 'delta', reason: 'within_thresholds' }
}

/** 用户在全量备份提示上点「稍后」之后。 */
export function nextPostponeFullDeltasRemaining(current: number): number {
  if (current > 0)
    return current - 1
  return POSTPONE_FULL_MAX_DELTAS
}

/**
 * 在 Start/恢复前决定拉取模式（ADR-006）；安全时优先增量。
 */
export function evaluatePullPlan(input: PullPolicyInput): PullSyncPlan {
  if (!input.hasLocalBaseline)
    return { mode: 'full', reason: 'no_local_baseline' }

  if (!input.hasCompleteVersionChain)
    return { mode: 'full', reason: 'incomplete_version_chain' }

  if (input.deltaChainDepth > MAX_DELTA_CHAIN_DEPTH)
    return { mode: 'full', reason: 'chain_depth_over_limit' }

  if (input.pendingPullBytes > DELTA_BYTES_FULL_THRESHOLD)
    return { mode: 'full', reason: 'pending_pull_over_20mb' }

  return { mode: 'delta', reason: 'incremental_pull' }
}
