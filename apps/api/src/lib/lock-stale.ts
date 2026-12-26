/** 锁持有者心跳超过该阈值即视为离线（force 接管的条件之一）。 */
export const STALE_HEARTBEAT_MS = 90_000

/** 依据心跳时间与实例状态判断是否 stale；无心跳记录视为 stale。 */
export function isStaleHeartbeat(
  lastHeartbeatAt: string | null | undefined,
  status: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!lastHeartbeatAt)
    return true
  const lastHeartbeat = new Date(lastHeartbeatAt).getTime()
  if (Number.isNaN(lastHeartbeat) || nowMs - lastHeartbeat > STALE_HEARTBEAT_MS)
    return true
  return status === 'stopped' || status === 'error'
}

/**
 * 判断锁持有者是否已离线：
 * - 锁带 renewed_at 时以它为准——持有者每个心跳周期都会续期，
 *   距今超过 STALE_HEARTBEAT_MS 才算 stale（实例心跳与锁续期是两条链路，以锁自身为准）
 * - renewed_at 为空的旧行沿用实例心跳：实例行不存在 / 心跳过期 / 已 stopped|error → stale
 */
export async function isStaleLockHolder(
  db: D1Database,
  holderInstanceId: string,
  renewedAt?: string | null,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (renewedAt) {
    const renewed = Date.parse(renewedAt)
    return Number.isNaN(renewed) || nowMs - renewed > STALE_HEARTBEAT_MS
  }
  const row = await db.prepare(
    'SELECT last_heartbeat_at, status FROM instances WHERE id = ?',
  ).bind(holderInstanceId).first()

  if (!row)
    return true

  return isStaleHeartbeat(
    row.last_heartbeat_at as string | null,
    row.status as string | null,
    nowMs,
  )
}
