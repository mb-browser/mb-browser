import type {
  AdminAuditEntry,
  AdminAuditSource,
  BrowserAccessAction,
  BrowserAccessAuditEntry,
} from '@mb-browser/shared'

export interface RecordBrowserAccessAuditInput {
  browserId: string | null
  browserName: string
  action: BrowserAccessAction
  actorUserId: string
  actorUsername: string
  fromUserId?: string | null
  fromUsername?: string | null
  toUserId?: string | null
  toUsername?: string | null
  details?: Record<string, unknown> | null
}

export async function recordBrowserAccessAudit(
  db: D1Database,
  input: RecordBrowserAccessAuditInput,
): Promise<void> {
  await db.prepare(
    `INSERT INTO browser_access_audit
       (id, browser_id, browser_name, action, actor_user_id, actor_username,
        from_user_id, from_username, to_user_id, to_username, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    input.browserId,
    input.browserName,
    input.action,
    input.actorUserId,
    input.actorUsername,
    input.fromUserId ?? null,
    input.fromUsername ?? null,
    input.toUserId ?? null,
    input.toUsername ?? null,
    input.details ? JSON.stringify(input.details) : null,
    new Date().toISOString(),
  ).run()
}

export function rowToBrowserAccessAudit(row: Record<string, unknown>): BrowserAccessAuditEntry {
  let details: Record<string, unknown> | null = null
  const raw = row.details_json as string | null
  if (raw) {
    try {
      details = JSON.parse(raw) as Record<string, unknown>
    }
    catch {
      details = null
    }
  }
  return {
    id: row.id as string,
    browserId: (row.browser_id as string | null) ?? null,
    browserName: (row.browser_name as string | null) ?? '',
    action: row.action as BrowserAccessAction,
    actorUserId: row.actor_user_id as string,
    actorUsername: (row.actor_username as string | null) ?? '',
    fromUserId: (row.from_user_id as string | null) ?? null,
    fromUsername: (row.from_username as string | null) ?? null,
    toUserId: (row.to_user_id as string | null) ?? null,
    toUsername: (row.to_username as string | null) ?? null,
    details,
    createdAt: row.created_at as string,
  }
}

export async function listBrowserAccessAudit(
  db: D1Database,
  browserId: string,
  limit = 50,
): Promise<BrowserAccessAuditEntry[]> {
  const capped = Math.min(Math.max(limit, 1), 200)
  const { results } = await db.prepare(
    `SELECT * FROM browser_access_audit
     WHERE browser_id = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  ).bind(browserId, capped).all()
  return ((results ?? []) as Record<string, unknown>[]).map(rowToBrowserAccessAudit)
}

export async function listAdminAudit(
  db: D1Database,
  options: { action?: string, browserId?: string, limit?: number } = {},
): Promise<BrowserAccessAuditEntry[]> {
  const capped = Math.min(Math.max(options.limit ?? 100, 1), 200)
  const where: string[] = []
  const binds: unknown[] = []
  if (options.action) {
    where.push('action = ?')
    binds.push(options.action)
  }
  if (options.browserId) {
    where.push('browser_id = ?')
    binds.push(options.browserId)
  }
  binds.push(capped)
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const { results } = await db.prepare(
    `SELECT * FROM browser_access_audit
     ${whereClause}
     ORDER BY created_at DESC
     LIMIT ?`,
  ).bind(...binds).all()
  return ((results ?? []) as Record<string, unknown>[]).map(rowToBrowserAccessAudit)
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw)
    return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  }
  catch {
    return null
  }
}

function rowToMetadataAuditEntry(row: Record<string, unknown>, source: 'metadata' | 'config'): AdminAuditEntry {
  const changedFields = row.changed_fields_json
    ? JSON.parse(row.changed_fields_json as string) as string[]
    : []
  return {
    id: row.id as string,
    source,
    browserId: (row.browser_id as string | null) ?? null,
    browserName: (row.browser_name as string | null) ?? '',
    action: row.action as string,
    actorUserId: (row.user_id as string | null) ?? null,
    actorUsername: (row.username as string | null) ?? '',
    fromUsername: null,
    toUsername: null,
    details: {
      changedFields,
      before: parseJsonRecord(row.before_json),
      after: parseJsonRecord(row.after_json),
      client: (row.client as string | null) ?? null,
      instanceId: (row.instance_id as string | null) ?? null,
    },
    createdAt: row.created_at as string,
  }
}

export class InvalidAuditCursorError extends Error {
  constructor() {
    super('Invalid audit cursor')
    this.name = 'InvalidAuditCursorError'
  }
}

/**
 * 排序与游标用的时间表达式。metadata / config 审计历史上有 `YYYY-MM-DD HH:MM:SS`
 * （列默认值）与 ISO 两种写法，直接按字符串比会把同一天内的前者全排在后者之后；统一成 ISO 毫秒。
 * access 审计与 sync_log 一直显式写 ISO，直接用列本身，能走 created_at 索引。
 */
// created_at 有两种历史格式：'YYYY-MM-DD HH:MM:SS'（DEFAULT datetime('now')）与 ISO（应用写入，含或不含毫秒）。
// 统一成 'YYYY-MM-DDTHH:MM:SS.sssZ' 再排序；只用两种方言都有的字符串函数
const NORMALIZED_TS = `(SUBSTR(REPLACE(created_at, ' ', 'T'), 1, 19)
  || CASE WHEN SUBSTR(created_at, 20, 1) = '.' THEN SUBSTR(created_at, 20, 4) ELSE '.000' END
  || 'Z')`

const AUDIT_TABLES: Record<AdminAuditSource, { table: string, ts: string }> = {
  access: { table: 'browser_access_audit', ts: 'created_at' },
  metadata: { table: 'browser_metadata_audit', ts: NORMALIZED_TS },
  config: { table: 'browser_config_audit', ts: NORMALIZED_TS },
  sync: { table: 'sync_log', ts: 'created_at' },
}

const CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\|([\w-]{1,64})$/

function auditCursor(entry: AdminAuditEntry): string {
  return `${entry.createdAt}|${entry.id}`
}

function auditRowToEntry(source: AdminAuditSource, row: Record<string, unknown>): AdminAuditEntry {
  // 响应里的时间也用归一后的值：页面排序、游标与展示是同一个字符串
  const normalized = { ...row, created_at: row.audit_ts as string }
  if (source === 'metadata' || source === 'config')
    return rowToMetadataAuditEntry(normalized, source)
  if (source === 'access') {
    const entry = rowToBrowserAccessAudit(normalized)
    return {
      id: entry.id,
      source: 'access',
      browserId: entry.browserId,
      browserName: entry.browserName,
      action: entry.action,
      actorUserId: entry.actorUserId,
      actorUsername: entry.actorUsername,
      fromUsername: entry.fromUsername,
      toUsername: entry.toUsername,
      details: entry.details,
      createdAt: entry.createdAt,
    }
  }
  return {
    id: row.id as string,
    source: 'sync',
    browserId: (row.browser_id as string | null) ?? null,
    browserName: (row.browser_name as string | null) ?? '',
    action: row.action as string,
    actorUserId: null,
    actorUsername: (row.instance_id as string | null) ?? '',
    fromUsername: null,
    toUsername: null,
    details: {
      instanceId: (row.instance_id as string | null) ?? null,
      detail: (row.detail as string | null) ?? null,
    },
    createdAt: normalized.created_at,
  }
}

export interface AdminAuditPageOptions {
  source?: AdminAuditSource | 'all'
  action?: string
  browserId?: string
  limit?: number
  /** 上一页返回的 nextCursor：只取严格早于它的记录。 */
  before?: string
}

/**
 * Admin 全局操作日志：归属 + 元数据 + 配置 + 同步/锁/接管，按时间倒序合并。
 * action / browserId 筛选与游标下推到每张表的 SQL。原先每表先取最近 200 条再在内存里筛，
 * sync_log 一次同步写多条，稍早的记录按 browserId 查会直接变成空结果。
 * 每张表各取 limit + 1 条即可保证合并后的前 limit 条正确；多出的那一条用来判断是否还有下一页。
 */
export async function listAdminOperationsAuditPage(
  db: D1Database,
  options: AdminAuditPageOptions = {},
): Promise<{ entries: AdminAuditEntry[], nextCursor: string | null }> {
  const capped = Math.min(Math.max(options.limit ?? 100, 1), 200)
  const sources: AdminAuditSource[] = options.source && options.source !== 'all'
    ? [options.source]
    : ['access', 'metadata', 'config', 'sync']

  let cursor: { ts: string, id: string } | null = null
  if (options.before) {
    const match = CURSOR_RE.exec(options.before)
    if (!match)
      throw new InvalidAuditCursorError()
    cursor = { ts: match[1]!, id: match[2]! }
  }

  const entries: AdminAuditEntry[] = []
  for (const source of sources) {
    const { table, ts } = AUDIT_TABLES[source]
    const where: string[] = []
    const binds: unknown[] = []
    if (options.action) {
      where.push('action = ?')
      binds.push(options.action)
    }
    if (options.browserId) {
      where.push('browser_id = ?')
      binds.push(options.browserId)
    }
    if (cursor) {
      // 时间相同按 id 倒序，跨表也是同一套全序，翻页不会漏掉或重复同一毫秒内的记录
      where.push(`(${ts} < ? OR (${ts} = ? AND id < ?))`)
      binds.push(cursor.ts, cursor.ts, cursor.id)
    }
    const { results } = await db.prepare(
      `SELECT *, ${ts} AS audit_ts FROM ${table}
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY audit_ts DESC, id DESC
       LIMIT ?`,
    ).bind(...binds, capped + 1).all()
    for (const row of (results ?? []) as Record<string, unknown>[])
      entries.push(auditRowToEntry(source, row))
  }

  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  const page = entries.slice(0, capped)
  return {
    entries: page,
    nextCursor: entries.length > capped ? auditCursor(page[page.length - 1]!) : null,
  }
}

export async function listAdminOperationsAudit(
  db: D1Database,
  options: AdminAuditPageOptions = {},
): Promise<AdminAuditEntry[]> {
  return (await listAdminOperationsAuditPage(db, options)).entries
}
