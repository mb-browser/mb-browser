import type {
  AdminErrorEventCount,
  AdminMetrics,
  SyncSessionDurationStats,
} from '@mb-browser/shared'
import { DB_BACKUP_LAST_AT_KEY, DB_BACKUP_LAST_OK_KEY } from './database-backup.js'
import { getAppSetting } from './app-settings.js'

/** 活跃实例超过此时长未心跳则视为 stale。 */
export const STALE_HEARTBEAT_MS = 120_000
export const METRICS_WINDOW_MS = 24 * 60 * 60 * 1000

export function isHeartbeatStale(lastHeartbeatAt: string, nowMs: number): boolean {
  const at = Date.parse(lastHeartbeatAt)
  if (!Number.isFinite(at))
    return true
  return nowMs - at >= STALE_HEARTBEAT_MS
}

/** nearest-rank 百分位；空数组返回 null。 */
export function percentile(sortedValues: readonly number[], p: number): number | null {
  if (sortedValues.length === 0)
    return null
  const ratio = Math.min(1, Math.max(0, p))
  const index = Math.max(0, Math.min(sortedValues.length - 1, Math.ceil(ratio * sortedValues.length) - 1))
  return sortedValues[index]!
}

/** 按 event 聚合 error；旧行 event 为空时回退 logger name。 */
export async function collectErrorCounts(
  db: D1Database,
  sinceIso: string,
): Promise<{ total: number, top: AdminErrorEventCount[] }> {
  const totalRow = await db.prepare(
    `SELECT COUNT(*) AS n FROM app_logs
     WHERE level = 'error' AND ts >= ?`,
  ).bind(sinceIso).first<{ n: number }>()

  const { results } = await db.prepare(
    `SELECT COALESCE(event, name) AS event, COUNT(*) AS n
     FROM app_logs
     WHERE level = 'error' AND ts >= ?
     GROUP BY COALESCE(event, name)
     ORDER BY n DESC
     LIMIT 5`,
  ).bind(sinceIso).all<{ event: string, n: number }>()

  return {
    total: Number(totalRow?.n ?? 0),
    top: (results ?? []).map(row => ({ event: row.event, count: Number(row.n) })),
  }
}

/**
 * 同步会话时长：按时间顺序把同一 browser/instance 的 lock_acquire 与
 * 下一条 lock_release 配对。重复 acquire 会丢弃上一段未释放的会话，
 * 避免把多次 acquire 都配到同一个 release 造成重复计数。
 * 这是「锁持有到释放」的近似，不等于纯上传耗时；用于分布趋势。
 */
export async function collectSyncSessionDurations(
  db: D1Database,
  sinceIso: string,
): Promise<SyncSessionDurationStats> {
  const { results } = await db.prepare(
    `SELECT browser_id, instance_id, action, created_at, id
     FROM (
       SELECT browser_id, instance_id, action, created_at, id
       FROM sync_log
       WHERE action IN ('lock_acquire', 'lock_release')
         AND created_at >= ?
       ORDER BY created_at DESC, id DESC
       LIMIT 2000
     )
     ORDER BY browser_id, instance_id, created_at, id`,
  ).bind(sinceIso).all<{
    browser_id: string
    instance_id: string
    action: string
    created_at: string
  }>()

  const open = new Map<string, number>()
  const durations: number[] = []
  for (const row of results ?? []) {
    const at = Date.parse(row.created_at)
    if (!Number.isFinite(at))
      continue
    const key = `${row.browser_id}\n${row.instance_id}`
    if (row.action === 'lock_acquire') {
      open.set(key, at)
      continue
    }
    if (row.action !== 'lock_release')
      continue
    const startedAt = open.get(key)
    if (startedAt === undefined)
      continue
    open.delete(key)
    if (at >= startedAt)
      durations.push(at - startedAt)
  }
  durations.sort((a, b) => a - b)

  return {
    count: durations.length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
  }
}

export async function collectAdminMetrics(
  db: D1Database,
  nowMs: number = Date.now(),
): Promise<AdminMetrics> {
  const staleBefore = new Date(nowMs - STALE_HEARTBEAT_MS).toISOString()
  const since24h = new Date(nowMs - METRICS_WINDOW_MS).toISOString()

  const activeRow = await db.prepare(
    `SELECT COUNT(*) AS n FROM instances
     WHERE status NOT IN ('stopped', 'error')`,
  ).first<{ n: number }>()

  const staleRow = await db.prepare(
    `SELECT COUNT(*) AS n FROM instances
     WHERE status NOT IN ('stopped', 'error')
       AND last_heartbeat_at < ?`,
  ).bind(staleBefore).first<{ n: number }>()

  // 目前失败 action 仅 materialize_fail（Task 6 起写入）；LIKE 兼容未来 *fail* / *error*
  const failRow = await db.prepare(
    `SELECT COUNT(*) AS n FROM sync_log
     WHERE created_at >= ?
       AND (action LIKE '%fail%' OR action LIKE '%error%')`,
  ).bind(since24h).first<{ n: number }>()

  const errors = await collectErrorCounts(db, since24h)
  const syncSessionDuration = await collectSyncSessionDurations(db, since24h)

  const lastAt = await getAppSetting(db, DB_BACKUP_LAST_AT_KEY)
  const lastOkRaw = await getAppSetting(db, DB_BACKUP_LAST_OK_KEY)
  const lastDbBackupOk = lastOkRaw == null ? null : lastOkRaw === '1'

  return {
    activeInstanceCount: Number(activeRow?.n ?? 0),
    staleHeartbeatCount: Number(staleRow?.n ?? 0),
    syncFailCount24h: Number(failRow?.n ?? 0),
    errorCount24h: errors.total,
    topErrorEvents24h: errors.top,
    syncSessionDuration,
    lastDbBackupAt: lastAt,
    lastDbBackupOk,
  }
}