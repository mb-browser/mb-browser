export type ClientType = 'desktop' | 'cli' | 'admin' | 'api'
export type SessionAudience = 'admin' | 'client'

export interface SessionRow {
  id: string
  userId: string
  clientType: ClientType
  machineId: string
  audience: SessionAudience
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  revokedAt: string | null
}

export interface CreateSessionInput {
  userId: string
  clientType: ClientType
  machineId: string
  audience: SessionAudience
  ttlSeconds: number
}

function sqliteDateTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

/** 新登录替换同一 user + clientType + machineId 的旧会话；其它会话不受影响。 */
export async function createSession(db: D1Database, input: CreateSessionInput): Promise<SessionRow> {
  const id = crypto.randomUUID()
  const expiresAt = sqliteDateTime(Date.now() + input.ttlSeconds * 1000)
  const keyBinds = [input.userId, input.clientType, input.machineId] as const

  await db.batch([
    db.prepare(
      `DELETE FROM refresh_tokens
       WHERE session_id IN (
         SELECT id FROM sessions
         WHERE user_id = ? AND client_type = ? AND machine_id = ?
       )`,
    ).bind(...keyBinds),
    db.prepare(
      'DELETE FROM sessions WHERE user_id = ? AND client_type = ? AND machine_id = ?',
    ).bind(...keyBinds),
    db.prepare(
      `INSERT INTO sessions (id, user_id, client_type, machine_id, audience, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(id, input.userId, input.clientType, input.machineId, input.audience, expiresAt),
  ])

  return {
    id,
    userId: input.userId,
    clientType: input.clientType,
    machineId: input.machineId,
    audience: input.audience,
    createdAt: sqliteDateTime(Date.now()),
    lastSeenAt: sqliteDateTime(Date.now()),
    expiresAt,
    revokedAt: null,
  }
}

export async function getActiveSession(db: D1Database, sessionId: string): Promise<SessionRow | null> {
  return await db.prepare(
    `SELECT id,
            user_id AS userId,
            client_type AS clientType,
            machine_id AS machineId,
            audience,
            created_at AS createdAt,
            last_seen_at AS lastSeenAt,
            expires_at AS expiresAt,
            revoked_at AS revokedAt
     FROM sessions
     WHERE id = ? AND revoked_at IS NULL AND expires_at > datetime('now')`,
  )
    .bind(sessionId)
    .first<SessionRow>()
}

/** 每 5 分钟最多刷新一次 last_seen_at，避免每个请求都写 D1。 */
export async function touchSession(db: D1Database, sessionId: string): Promise<void> {
  await db.prepare(
    `UPDATE sessions SET last_seen_at = datetime('now')
     WHERE id = ? AND last_seen_at < datetime('now', '-5 minutes')`,
  ).bind(sessionId).run()
}

/**
 * refresh 成功时滑动续期——expires_at = min(now + ttl, created_at + maxAge)。
 * 已超过绝对上限返回 false（调用方按会话过期处理）。
 */
export async function extendSession(
  db: D1Database,
  sessionId: string,
  ttlSeconds: number,
  maxAgeSeconds: number,
): Promise<boolean> {
  const row = await db.prepare(
    `UPDATE sessions
     SET expires_at = MIN(datetime('now', ?), datetime(created_at, ?))
     WHERE id = ? AND revoked_at IS NULL
       AND datetime(created_at, ?) > datetime('now')
     RETURNING expires_at AS expiresAt`,
  )
    .bind(`+${Math.floor(ttlSeconds)} seconds`, `+${Math.floor(maxAgeSeconds)} seconds`, sessionId, `+${Math.floor(maxAgeSeconds)} seconds`)
    .first<{ expiresAt: string }>()
  return row !== null
}

export async function revokeSession(db: D1Database, sessionId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM refresh_tokens WHERE session_id = ?').bind(sessionId),
    db.prepare(
      `UPDATE sessions SET revoked_at = datetime('now')
       WHERE id = ? AND revoked_at IS NULL`,
    ).bind(sessionId),
  ])
}

/** 改密 / 禁用 / 删除用户时使用：撤销该用户全部端。 */
export async function revokeAllUserSessions(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
  ])
}
