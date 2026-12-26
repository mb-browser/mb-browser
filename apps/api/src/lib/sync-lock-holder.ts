import type { SyncLock } from '@mb-browser/shared'
import { insertSyncLog } from './sync-log.js'
import { isSyncLockRevoked } from './sync-lock-revocations.js'

/** 客户端固定发 600；隐式获取没有请求体，也用它。 */
export const DEFAULT_LOCK_TTL_SECONDS = 600
const MAX_INSTANCE_ID_LENGTH = 200

export function rowToSyncLock(row: Record<string, unknown>): SyncLock {
  return {
    browserId: row.browser_id as string,
    holderInstanceId: row.holder_instance_id as string,
    acquiredAt: row.acquired_at as string,
    expiresAt: row.expires_at as string,
  }
}

/**
 * 单条语句抢锁。只有「锁已过期」或「本实例且用户一致（或旧行未绑定）」时才覆盖，
 * RETURNING 有行即抢到；并发 acquire 由 D1 串行执行，只可能有一个成功。
 * expires_at 存的是 ISO 字符串，比较用绑定的 ISO now（同格式字符串可直接比较）。
 * acquire 路由与写入路径的隐式获取共用这一条语句，避免出现第二套先读后写的判定。
 * 被管理员吊销的实例在同一条语句里就被排除（吊销记录与删锁同事务写入），
 * 调用方事先的 isSyncLockRevoked 只用于给出 lock_revoked 错误码，不承担互斥。
 */
export async function tryAcquireSyncLock(
  db: D1Database,
  input: { browserId: string, instanceId: string, userId: string, nowIso: string, expiresAt: string },
): Promise<SyncLock | null> {
  const { results } = await db.prepare(
    `INSERT INTO sync_locks (browser_id, holder_instance_id, acquired_at, expires_at, holder_user_id, renewed_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?3
     WHERE NOT EXISTS (
       SELECT 1 FROM sync_lock_revocations WHERE browser_id = ?1 AND instance_id = ?2
     )
     ON CONFLICT(browser_id) DO UPDATE SET
       holder_instance_id = excluded.holder_instance_id,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at,
       holder_user_id = excluded.holder_user_id,
       renewed_at = excluded.renewed_at
     WHERE sync_locks.expires_at <= ?3
        OR (sync_locks.holder_instance_id = excluded.holder_instance_id
            AND (sync_locks.holder_user_id IS NULL OR sync_locks.holder_user_id = excluded.holder_user_id))
     RETURNING browser_id, holder_instance_id, acquired_at, expires_at`,
  ).bind(input.browserId, input.instanceId, input.nowIso, input.expiresAt, input.userId).all<Record<string, unknown>>()
  const row = results?.[0]
  return row ? rowToSyncLock(row) : null
}

/**
 * 写同步数据（push / bundle / sync 对象）要求调用方是该 Browser 当前未过期锁的持有者。
 * Admin 恢复 / 克隆走服务端内部函数，不经过这里。
 * 锁带 holder_user_id：已绑定的锁还要求用户一致；未绑定的旧行只校验实例。
 */
export async function isSyncLockHolder(
  db: D1Database,
  browserId: string,
  instanceId: string | undefined,
  userId?: string,
): Promise<boolean> {
  if (!instanceId)
    return false
  const row = await db.prepare('SELECT * FROM sync_locks WHERE browser_id = ?')
    .bind(browserId)
    .first<{ holder_instance_id: string, expires_at: string, holder_user_id?: string | null }>()
  if (!row || row.holder_instance_id !== instanceId)
    return false
  if (Date.parse(row.expires_at) <= Date.now())
    return false
  // 服务端持有的锁不属于任何客户端，即使有人照抄了 holder_instance_id
  if (row.holder_user_id === SERVER_LOCK_USER_ID)
    return false
  if (userId && row.holder_user_id && row.holder_user_id !== userId)
    return false
  return true
}

/** 服务端操作持锁时写入的 holder_user_id；不是任何真实用户的 id。 */
export const SERVER_LOCK_USER_ID = '@server'
/** 服务端锁的 TTL：Worker 被杀时锁最多残留这么久（Admin 也可强制释放）。 */
export const SERVER_LOCK_TTL_SECONDS = 300

export type ServerLockOp = 'restore' | 'clone' | 'snapshot'

/**
 * 恢复 / 克隆 / 手动快照期间以服务端身份持有同步锁，客户端这段时间抢不到锁、
 * 也写不了同步数据。只在「无锁 / 锁已过期」时成功；返回持有者标识供释放，抢不到返回 null。
 * renewed_at 写成到期时间：stale 抢占按 renewed_at 判定，服务端不续期，不能被当成离线持有者夺走。
 */
export async function acquireServerSyncLock(
  db: D1Database,
  browserId: string,
  op: ServerLockOp,
  nowMs: number = Date.now(),
): Promise<string | null> {
  const holder = `server:${op}:${crypto.randomUUID()}`
  const nowIso = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + SERVER_LOCK_TTL_SECONDS * 1000).toISOString()
  const { results } = await db.prepare(
    `INSERT INTO sync_locks (browser_id, holder_instance_id, acquired_at, expires_at, holder_user_id, renewed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?4)
     ON CONFLICT(browser_id) DO UPDATE SET
       holder_instance_id = excluded.holder_instance_id,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at,
       holder_user_id = excluded.holder_user_id,
       renewed_at = excluded.renewed_at
     WHERE sync_locks.expires_at <= ?3
     RETURNING browser_id`,
  ).bind(browserId, holder, nowIso, expiresAt, SERVER_LOCK_USER_ID).all<Record<string, unknown>>()
  return results?.[0] ? holder : null
}

export async function releaseServerSyncLock(db: D1Database, browserId: string, holder: string): Promise<void> {
  await db.prepare('DELETE FROM sync_locks WHERE browser_id = ? AND holder_instance_id = ?')
    .bind(browserId, holder)
    .run()
}

/**
 * 写入路径的持锁校验。调用方已持锁 → 通过；否则用 acquire 的同一条原子语句
 * 为调用方隐式获取——旧客户端上传失败后在 finally 里释放了锁，重试时不会重新 acquire。
 * 语句本身只在「无锁 / 锁已过期」时成功，他人持有的未过期锁照旧拒绝；
 * 调用方本来就有权 acquire，所以不扩大权限。旧客户端淘汰后可回退为 isSyncLockHolder。
 * 被管理员吊销的实例不得经此隐式拿回锁（与 `/lock/acquire` 的兜底一致）。
 */
export async function ensureSyncLockHolder(
  db: D1Database,
  browserId: string,
  instanceId: string | undefined,
  userId: string | undefined,
): Promise<boolean> {
  if (await isSyncLockHolder(db, browserId, instanceId, userId))
    return true
  if (!instanceId || instanceId.length > MAX_INSTANCE_ID_LENGTH || !userId)
    return false
  if (await isSyncLockRevoked(db, browserId, instanceId))
    return false
  const now = Date.now()
  const lock = await tryAcquireSyncLock(db, {
    browserId,
    instanceId,
    userId,
    nowIso: new Date(now).toISOString(),
    expiresAt: new Date(now + DEFAULT_LOCK_TTL_SECONDS * 1000).toISOString(),
  })
  if (!lock)
    return false
  // 审计用：隐式获取在 sync_log 里可与显式 acquire 区分；写失败不影响放行
  await insertSyncLog(db, browserId, instanceId, 'lock_acquire', 'implicit').catch(() => {})
  return true
}
