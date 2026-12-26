import type {
  AdminMessage,
  AdminMessageInput,
  AdminMessageKind,
  AdminMessageStatus,
  UserInboxMessage,
} from '@mb-browser/shared'

export const ADMIN_MESSAGE_KINDS = new Set<AdminMessageKind>(['delete', 'edit', 'assign', 'other'])
export const ADMIN_MESSAGE_STATUSES = new Set<AdminMessageStatus>(['open', 'read', 'resolved'])
export const ADMIN_MESSAGE_MAX_BODY = 2000

export interface ValidatedAdminMessageInput {
  kind: AdminMessageKind
  body: string
}

export function validateAdminMessageInput(
  input: Partial<AdminMessageInput> | null | undefined,
): { ok: true, value: ValidatedAdminMessageInput } | { ok: false, error: string } {
  const kind = input?.kind ?? 'other'
  if (!ADMIN_MESSAGE_KINDS.has(kind))
    return { ok: false, error: 'Invalid message kind' }

  const body = typeof input?.body === 'string' ? input.body.trim() : ''
  if (!body)
    return { ok: false, error: 'Message body is required' }
  if (body.length > ADMIN_MESSAGE_MAX_BODY)
    return { ok: false, error: `Message body must be at most ${ADMIN_MESSAGE_MAX_BODY} characters` }

  return { ok: true, value: { kind, body } }
}

export function rowToAdminMessage(row: Record<string, unknown>): AdminMessage {
  return {
    id: row.id as string,
    browserId: (row.browser_id as string | null) ?? null,
    browserName: row.browser_name as string,
    fromUserId: (row.from_user_id as string | null) ?? null,
    fromUsername: row.from_username as string,
    kind: row.kind as AdminMessageKind,
    body: row.body as string,
    status: row.status as AdminMessageStatus,
    createdAt: row.created_at as string,
    readAt: (row.read_at as string | null) ?? null,
    readByUserId: (row.read_by_user_id as string | null) ?? null,
    resolvedAt: (row.resolved_at as string | null) ?? null,
    resolvedByUserId: (row.resolved_by_user_id as string | null) ?? null,
    replyBody: (row.reply_body as string | null) ?? null,
    repliedAt: (row.replied_at as string | null) ?? null,
    repliedByUserId: (row.replied_by_user_id as string | null) ?? null,
    userReadAt: (row.user_read_at as string | null) ?? null,
  }
}

export async function listAdminMessages(
  db: D1Database,
  options: { status?: AdminMessageStatus, limit?: number } = {},
): Promise<AdminMessage[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
  const binds: unknown[] = []
  let where = ''
  if (options.status) {
    where = 'WHERE status = ?'
    binds.push(options.status)
  }
  binds.push(limit)
  const { results } = await db.prepare(
    `SELECT * FROM admin_messages ${where} ORDER BY created_at DESC LIMIT ?`,
  ).bind(...binds).all()
  return ((results ?? []) as Record<string, unknown>[]).map(rowToAdminMessage)
}

export async function getAdminMessage(
  db: D1Database,
  id: string,
): Promise<AdminMessage | null> {
  const row = await db.prepare('SELECT * FROM admin_messages WHERE id = ?').bind(id).first()
  return row ? rowToAdminMessage(row as Record<string, unknown>) : null
}

export async function updateAdminMessageStatus(
  db: D1Database,
  id: string,
  status: 'read' | 'resolved',
  adminUserId: string,
): Promise<AdminMessage | null> {
  const now = new Date().toISOString()
  if (status === 'resolved') {
    await db.prepare(
      `UPDATE admin_messages
       SET status = ?,
           read_at = COALESCE(read_at, ?),
           read_by_user_id = COALESCE(read_by_user_id, ?),
           resolved_at = ?,
           resolved_by_user_id = ?
       WHERE id = ?`,
    ).bind(status, now, adminUserId, now, adminUserId, id).run()
  }
  else {
    await db.prepare(
      `UPDATE admin_messages
       SET status = ?,
           read_at = COALESCE(read_at, ?),
           read_by_user_id = COALESCE(read_by_user_id, ?)
       WHERE id = ?`,
    ).bind(status, now, adminUserId, id).run()
  }
  return getAdminMessage(db, id)
}

/** Admin 回复用户留言：清空用户已读时间，使回复重新计入未读。 */
export async function replyToAdminMessage(
  db: D1Database,
  id: string,
  body: string,
  adminUserId: string,
): Promise<AdminMessage | null> {
  const now = new Date().toISOString()
  await db.prepare(
    `UPDATE admin_messages
     SET reply_body = ?,
         replied_at = ?,
         replied_by_user_id = ?,
         user_read_at = NULL,
         status = 'resolved',
         read_at = COALESCE(read_at, ?),
         read_by_user_id = COALESCE(read_by_user_id, ?),
         resolved_at = ?,
         resolved_by_user_id = ?
     WHERE id = ?`,
  ).bind(body, now, adminUserId, now, adminUserId, now, adminUserId, id).run()
  return getAdminMessage(db, id)
}

export async function listUserInbox(
  db: D1Database,
  userId: string,
  limit = 50,
): Promise<UserInboxMessage[]> {
  const capped = Math.min(Math.max(limit, 1), 200)
  const { results } = await db.prepare(
    `SELECT * FROM admin_messages
     WHERE from_user_id = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  ).bind(userId, capped).all()
  return ((results ?? []) as Record<string, unknown>[]).map((row) => {
    const message = rowToAdminMessage(row)
    const unread = Boolean(
      message.replyBody
      && (!message.userReadAt || (message.repliedAt != null && message.userReadAt < message.repliedAt)),
    )
    return { ...message, unread }
  })
}

export async function countUserUnreadReplies(
  db: D1Database,
  userId: string,
): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM admin_messages
     WHERE from_user_id = ?
       AND reply_body IS NOT NULL
       AND (user_read_at IS NULL OR user_read_at < replied_at)`,
  ).bind(userId).first<{ n: number }>()
  return row?.n ?? 0
}

/** 打开收件箱后把当前用户的所有未读回复标记为已读，返回更新条数。 */
export async function markUserInboxRead(
  db: D1Database,
  userId: string,
): Promise<number> {
  const now = new Date().toISOString()
  const result = await db.prepare(
    `UPDATE admin_messages
     SET user_read_at = ?
     WHERE from_user_id = ?
       AND reply_body IS NOT NULL
       AND (user_read_at IS NULL OR user_read_at < replied_at)`,
  ).bind(now, userId).run()
  return result.meta.changes ?? 0
}
