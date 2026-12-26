import { getAppSetting } from './app-settings.js'
import { pruneSyncLockRevocations } from './sync-lock-revocations.js'
import { pruneOAuthFlows } from './oauth-flow.js'

/** 心跳超过此时长仍为 running 的实例视为已崩溃，由每日 Cron 置为 stopped。 */
export const INSTANCE_STALE_STOP_MS = 24 * 60 * 60 * 1000
/** 已停止实例保留 30 天后删除。 */
export const STOPPED_INSTANCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** `app_settings` 键：sync_log / takeover_requests 保留天数（默认 180，范围 7–3650）。 */
export const RUNTIME_RETENTION_DAYS_KEY = 'runtime_retention_days'
export const RUNTIME_RETENTION_DEFAULT_DAYS = 180
/** 限流桶与登录计数在窗口、锁定都过期这么久之后删除（留一天便于排查）。 */
export const LIMITER_ROW_GRACE_MS = 24 * 60 * 60 * 1000
const RUNTIME_RETENTION_MIN_DAYS = 7
const RUNTIME_RETENTION_MAX_DAYS = 3650

export async function getRuntimeRetentionDays(db: D1Database): Promise<number> {
  const raw = Number(await getAppSetting(db, RUNTIME_RETENTION_DAYS_KEY))
  if (!Number.isFinite(raw) || raw <= 0)
    return RUNTIME_RETENTION_DEFAULT_DAYS
  return Math.min(RUNTIME_RETENTION_MAX_DAYS, Math.max(RUNTIME_RETENTION_MIN_DAYS, Math.floor(raw)))
}

export interface RuntimePruneResult {
  instancesStopped: number
  instancesDeleted: number
  syncLogDeleted: number
  takeoverRequestsDeleted: number
  rateLimitBucketsDeleted: number
  loginLockoutsDeleted: number
  /** 7 天前的锁吊销记录 */
  lockRevocationsDeleted: number
  /** ADR-023：过期的 OAuth state / 一次性登录码 */
  oauthFlowsDeleted: number
  retentionDays: number
}

/**
 * 运行时表的每日清理。审计表（*_audit）保留期由用户决定，这里默认不删。
 * 同时清理过期的限流桶与登录计数。
 */
export async function pruneRuntimeTables(db: D1Database, nowMs: number): Promise<RuntimePruneResult> {
  const now = new Date(nowMs).toISOString()
  const staleCutoff = new Date(nowMs - INSTANCE_STALE_STOP_MS).toISOString()
  const stopped = await db.prepare(
    `UPDATE instances SET status = 'stopped', updated_at = ?
     WHERE status NOT IN ('stopped', 'error') AND last_heartbeat_at < ?`,
  ).bind(now, staleCutoff).run()

  const stoppedCutoff = new Date(nowMs - STOPPED_INSTANCE_RETENTION_MS).toISOString()
  const deleted = await db.prepare(
    `DELETE FROM instances
     WHERE status IN ('stopped', 'error') AND updated_at < ? AND last_heartbeat_at < ?`,
  ).bind(stoppedCutoff, stoppedCutoff).run()

  const retentionDays = await getRuntimeRetentionDays(db)
  const retentionCutoff = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString()
  const syncLog = await db.prepare(
    `DELETE FROM sync_log WHERE created_at < ?`,
  ).bind(retentionCutoff).run()
  const takeovers = await db.prepare(
    `DELETE FROM takeover_requests WHERE created_at < ?`,
  ).bind(retentionCutoff).run()

  // 这两张表按请求方可控的键（IP、用户名）插入，没有清理就只增不减。
  // 所有限流窗口都远短于一天，过期一天以上的行不再影响任何判定。
  const limiterCutoff = nowMs - LIMITER_ROW_GRACE_MS
  const buckets = await db.prepare(
    `DELETE FROM rate_limit_buckets WHERE window_started_at < ?`,
  ).bind(limiterCutoff).run()
  // 0017 之前的行没有 window_started_at：未锁定或锁已过期的同样可删
  const lockouts = await db.prepare(
    `DELETE FROM login_lockouts
     WHERE (locked_until IS NULL OR locked_until < ?1)
       AND (window_started_at IS NULL OR window_started_at < ?1)`,
  ).bind(limiterCutoff).run()

  const lockRevocationsDeleted = await pruneSyncLockRevocations(db, nowMs)
  const oauthFlowsDeleted = await pruneOAuthFlows(db, nowMs)

  return {
    instancesStopped: stopped.meta.changes ?? 0,
    instancesDeleted: deleted.meta.changes ?? 0,
    syncLogDeleted: syncLog.meta.changes ?? 0,
    takeoverRequestsDeleted: takeovers.meta.changes ?? 0,
    rateLimitBucketsDeleted: buckets.meta.changes ?? 0,
    loginLockoutsDeleted: lockouts.meta.changes ?? 0,
    lockRevocationsDeleted,
    oauthFlowsDeleted,
    retentionDays,
  }
}
