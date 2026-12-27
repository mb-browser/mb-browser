/**
 * 管理员强制释放 / 强制接管对原持有者是**终态**吊销。
 *
 * 吊销记录与删锁放在同一个 D1 batch 里，并且只记「被删掉那一行」的持有者：
 * - 续期失败时按 (browser_id, instance_id) 查这张表，区分「被吊销」与「自然过期」（可重新抢锁）；
 * - 不读异步写入的审计日志，审计落库前到达的续期也不会被误判成自然过期；
 * - 只认本实例的记录，针对别的持有者的吊销不会波及当前持有者。
 *
 * instance_id 每次启动随机生成，被吊销的实例永远不会被合法地重新使用，
 * 所以记录只需保留到原实例必然已经退出，由每日维护修剪。
 */

export type LockRevocationAction = 'lock_force_release' | 'force_takeover'

/** 吊销记录保留时长：远大于任何一次会话的存活时间。 */
export const LOCK_REVOCATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 删除 `holderInstanceId` 持有的锁并记下吊销，两条语句同一事务。
 * 返回 false 表示锁已不归该持有者（被释放 / 被他人接手），此时既不删锁也不记吊销。
 */
export async function revokeSyncLock(db: D1Database, input: {
  browserId: string
  holderInstanceId: string
  action: LockRevocationAction
  nowIso: string
}): Promise<boolean> {
  const [, deleted] = await db.batch([
    db.prepare(
      `INSERT INTO sync_lock_revocations (browser_id, instance_id, action, revoked_at)
       SELECT browser_id, holder_instance_id, ?, ?
       FROM sync_locks
       WHERE browser_id = ? AND holder_instance_id = ?
       ON CONFLICT (browser_id, instance_id) DO UPDATE SET action = excluded.action, revoked_at = excluded.revoked_at`,
    ).bind(input.action, input.nowIso, input.browserId, input.holderInstanceId),
    db.prepare('DELETE FROM sync_locks WHERE browser_id = ? AND holder_instance_id = ?')
      .bind(input.browserId, input.holderInstanceId),
  ])
  return ((deleted?.meta as { changes?: number } | undefined)?.changes ?? 0) > 0
}

export async function isSyncLockRevoked(db: D1Database, browserId: string, instanceId: string): Promise<boolean> {
  const row = await db.prepare(
    'SELECT 1 AS revoked FROM sync_lock_revocations WHERE browser_id = ? AND instance_id = ?',
  ).bind(browserId, instanceId).first<{ revoked: number }>()
  return Boolean(row)
}

export async function pruneSyncLockRevocations(db: D1Database, nowMs: number): Promise<number> {
  const cutoff = new Date(nowMs - LOCK_REVOCATION_RETENTION_MS).toISOString()
  const result = await db.prepare('DELETE FROM sync_lock_revocations WHERE revoked_at < ?').bind(cutoff).run()
  return (result.meta as { changes?: number } | undefined)?.changes ?? 0
}
