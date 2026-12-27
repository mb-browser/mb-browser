import {
  LOG_EVENTS,
  shouldPersistLevel,
  type AppLogEntry,
  type AppLogListQuery,
  type AppLogListResponse,
  type LogContext,
  type LogError,
  type LogLevel,
  type LogRecord,
  type LogSink,
} from '@mb-browser/shared'
import { apiLogger } from './logger.js'
import { getAppSetting, setAppSetting } from './app-settings.js'
import type { ObjectStore } from '../ports/object-store.js'

export const APP_LOG_CTX_MAX_BYTES = 8192
export const APP_LOG_ERR_MAX_BYTES = 8192
export const APP_LOG_HOT_RETENTION_MS = 45 * 24 * 60 * 60 * 1000
export const APP_LOG_LIST_DEFAULT_LIMIT = 50
export const APP_LOG_LIST_MAX_LIMIT = 200
export const APP_LOG_ARCHIVE_PREFIX = 'backups/logs/'
export const APP_LOG_COLD_RETENTION_MONTHS = 12

const ARCHIVE_KEY_RE = /^backups\/logs\/(\d{4}-\d{2})\.jsonl\.gz$/

/** 上一个 UTC 自然月半开区间 [start, end) */
export function previousUtcMonth(now: Date): { yyyyMm: string, startIso: string, endIso: string } {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const start = new Date(Date.UTC(y, m - 1, 1))
  const end = new Date(Date.UTC(y, m, 1))
  const yyyy = start.getUTCFullYear()
  const mm = String(start.getUTCMonth() + 1).padStart(2, '0')
  return {
    yyyyMm: `${yyyy}-${mm}`,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  }
}

export function archiveObjectKey(yyyyMm: string): string {
  return `${APP_LOG_ARCHIVE_PREFIX}${yyyyMm}.jsonl.gz`
}

/** 冷库保留截止月（含）：now 往前 N 个自然月 */
export function coldArchiveCutoffYyyyMm(now: Date, months = APP_LOG_COLD_RETENTION_MONTHS): string {
  const total = now.getUTCFullYear() * 12 + now.getUTCMonth() - months
  const yyyy = Math.floor(total / 12)
  const mm = (total % 12) + 1
  return `${yyyy}-${String(mm).padStart(2, '0')}`
}

type AppLogArchiveRow = {
  id: string
  ts: string
  level: LogLevel
  name: string
  event: string | null
  msg: string
  trace_id: string | null
  user_id: string | null
  instance_id: string | null
  route: string | null
  status: number | null
  duration_ms: number | null
  ctx_json: string | null
  err_json: string | null
  browser_id: string | null
  created_at: string
}

/** 归档分页大小——按固定行数分片读取，不把整月行一次性读进内存。 */
export const APP_LOG_ARCHIVE_PAGE_SIZE = 2_000
/** `app_settings` 中记录「已归档到哪个月（含）」的键，值为 `YYYY-MM`。 */
export const APP_LOG_ARCHIVED_THROUGH_KEY = 'app_logs_archived_through'

function archiveLine(row: AppLogArchiveRow): string {
  const err = parseErrJson(row.err_json)
  return JSON.stringify({
    v: 2,
    // 补归档合并时按 id 去重；放在最前，复制旧归档时不必整行解析
    id: row.id,
    ts: row.ts,
    level: row.level,
    name: row.name,
    ...(row.event ? { event: row.event } : {}),
    msg: row.msg,
    ...(row.trace_id ? { traceId: row.trace_id } : {}),
    ...(row.user_id ? { userId: row.user_id } : {}),
    ...(row.instance_id ? { instanceId: row.instance_id } : {}),
    ...(row.route ? { route: row.route } : {}),
    ...(row.status != null ? { status: row.status } : {}),
    ...(row.duration_ms != null ? { durationMs: row.duration_ms } : {}),
    ctx: parseCtxJson(row.ctx_json),
    ...(err ? { err } : {}),
  })
}

/** 归档行的 id（archiveLine 把它写在最前）；旧格式的行没有 id，返回 null（无法去重，原样保留）。 */
function archivedLineId(line: string): string | null {
  const match = /^\{"v":2,"id":("(?:[^"\\]|\\.)*")/.exec(line)
  if (!match)
    return null
  try {
    return JSON.parse(match[1]!) as string
  }
  catch {
    return null
  }
}

/**
 * 返回的 rowCount 是本次新写入归档的行数；重试时已在归档里的行不计入。
 */
export async function archiveAppLogsMonth(
  db: D1Database,
  bucket: ObjectStore,
  yyyyMm: string,
  range: { startIso: string, endIso: string },
  options: { pageSize?: number } = {},
): Promise<{ ok: boolean, key: string, rowCount: number, error?: string }> {
  const key = archiveObjectKey(yyyyMm)
  const pageSize = options.pageSize ?? APP_LOG_ARCHIVE_PAGE_SIZE
  // gzip 流式写入：内存里只保留压缩后的字节，明文行按页生成后即丢弃
  const gzip = new CompressionStream('gzip')
  const writer = gzip.writable.getWriter()
  const compressed = new Response(gzip.readable).arrayBuffer()
  let rowCount = 0
  let scanned = 0
  // 旧归档里已有的行 id。上次「R2 写成功、D1 标记失败」后重试时，
  // D1 里仍是同一批行，不去重就会把它们再合并一次
  const archivedIds = new Set<string>()
  // 该月已有归档时先把旧内容写进新 gzip：本次只扫未归档的行，直接覆盖会丢掉已归档的（迟到行触发补归档时）
  let previousCopied = false
  const copyPreviousArchive = async () => {
    previousCopied = true
    const existing = await bucket.get(key)
    if (!existing)
      return
    const plain = new Response(await existing.arrayBuffer()).body!.pipeThrough(new DecompressionStream('gzip'))
    const reader = plain.getReader()
    const decoder = new TextDecoder()
    let tail = ''
    const collectIds = (text: string) => {
      const lines = (tail + text).split('\n')
      tail = lines.pop() ?? ''
      for (const line of lines) {
        const id = archivedLineId(line)
        if (id)
          archivedIds.add(id)
      }
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      collectIds(decoder.decode(value, { stream: true }))
      await writer.write(value)
    }
    collectIds(`${decoder.decode()}\n`)
  }
  try {
    const encoder = new TextEncoder()
    let cursor: { ts: string, id: string } | null = null
    for (;;) {
      const page: D1Result<AppLogArchiveRow> = cursor
        ? await db.prepare(
            `SELECT id, ts, level, name, event, msg, trace_id, user_id, instance_id,
                    route, status, duration_ms, ctx_json, err_json, browser_id, created_at
             FROM app_logs
             WHERE ts >= ? AND ts < ? AND archived_at IS NULL AND (ts > ? OR (ts = ? AND id > ?))
             ORDER BY ts ASC, id ASC
             LIMIT ?`,
          ).bind(range.startIso, range.endIso, cursor.ts, cursor.ts, cursor.id, pageSize).all<AppLogArchiveRow>()
        : await db.prepare(
            `SELECT id, ts, level, name, event, msg, trace_id, user_id, instance_id,
                    route, status, duration_ms, ctx_json, err_json, browser_id, created_at
             FROM app_logs
             WHERE ts >= ? AND ts < ? AND archived_at IS NULL
             ORDER BY ts ASC, id ASC
             LIMIT ?`,
          ).bind(range.startIso, range.endIso, pageSize).all<AppLogArchiveRow>()
      const rows = page.results ?? []
      if (rows.length > 0) {
        if (!previousCopied)
          await copyPreviousArchive()
        scanned += rows.length
        const fresh = rows.filter(row => !archivedIds.has(row.id))
        if (fresh.length > 0)
          await writer.write(encoder.encode(`${fresh.map(archiveLine).join('\n')}\n`))
        rowCount += fresh.length
        const last = rows[rows.length - 1]!
        cursor = { ts: last.ts, id: last.id }
      }
      if (rows.length < pageSize)
        break
    }

    if (scanned === 0) {
      // 无行时不覆盖已有 R2 对象，便于手动重跑
      await writer.abort().catch(() => {})
      await compressed.catch(() => {})
      return { ok: true, key, rowCount: 0 }
    }

    if (rowCount === 0) {
      // 全部行都已在归档里（重试）：归档不必重写，只补上次没做成的 D1 标记
      await writer.abort().catch(() => {})
      await compressed.catch(() => {})
    }
    else {
      await writer.close()
      const body = new Uint8Array(await compressed)
      await bucket.put(key, body, {
        httpMetadata: { contentType: 'application/gzip' },
      })
    }

    // 归档后只做标记，行留在热库直到超过 45 天（pruneHotAppLogs）。
    // 此前这里整月删除，每月 1 日一过昨天的日志就查不到了
    await db.prepare(
      `UPDATE app_logs SET archived_at = ? WHERE ts >= ? AND ts < ? AND archived_at IS NULL`,
    ).bind(new Date().toISOString(), range.startIso, range.endIso).run()

    return { ok: true, key, rowCount }
  }
  catch (err) {
    await writer.abort().catch(() => {})
    await compressed.catch(() => {})
    const error = err instanceof Error ? err.message : String(err)
    apiLogger.error(LOG_EVENTS.logArchiveFail, 'app_logs monthly archive failed', {
      yyyyMm,
      key,
      err,
    })
    return { ok: false, key, rowCount: 0, error }
  }
}

function monthIndex(yyyyMm: string): number {
  const [y, m] = yyyyMm.split('-').map(Number)
  return y! * 12 + (m! - 1)
}

function monthFromIndex(index: number): { yyyyMm: string, startIso: string, endIso: string } {
  const y = Math.floor(index / 12)
  const m = index % 12
  return {
    yyyyMm: `${y}-${String(m + 1).padStart(2, '0')}`,
    startIso: new Date(Date.UTC(y, m, 1)).toISOString(),
    endIso: new Date(Date.UTC(y, m + 1, 1)).toISOString(),
  }
}

export interface PendingArchiveResult {
  ok: boolean
  archived: Array<{ yyyyMm: string, key: string, rowCount: number }>
  failed?: { yyyyMm: string, key: string, error: string }
  archivedThrough: string | null
}

/**
 * 每天检查并补归档所有「已结束、尚未归档」的自然月（不只在每月 1 日）。
 * 按月顺序进行；某月失败即停止，水位线不越过失败的月份，下次 Cron 重试。
 */
export async function archivePendingAppLogMonths(
  db: D1Database,
  bucket: ObjectStore,
  now: Date,
): Promise<PendingArchiveResult> {
  const prev = previousUtcMonth(now)
  const lastComplete = monthIndex(prev.yyyyMm)
  const watermark = await getAppSetting(db, APP_LOG_ARCHIVED_THROUGH_KEY)
  // 已归档的行还留在热库里，只看未归档的，否则每天都会把上个月重新归档一遍
  const oldest = await db.prepare(
    `SELECT MIN(ts) AS ts FROM app_logs WHERE ts < ? AND archived_at IS NULL`,
  ).bind(prev.endIso).first<{ ts: string | null }>()

  const candidates: number[] = []
  if (watermark && /^\d{4}-\d{2}$/.test(watermark))
    candidates.push(monthIndex(watermark) + 1)
  if (oldest?.ts)
    candidates.push(monthIndex(oldest.ts.slice(0, 7)))
  // 起点：水位线下一个月与最旧数据所在月中较早者（有早于水位线的迟到数据也要归档）
  let from = candidates.length > 0 ? Math.min(...candidates) : lastComplete

  const archived: PendingArchiveResult['archived'] = []
  let archivedThrough = watermark
  for (; from <= lastComplete; from++) {
    const month = monthFromIndex(from)
    const result = await archiveAppLogsMonth(db, bucket, month.yyyyMm, month)
    if (!result.ok) {
      return {
        ok: false,
        archived,
        failed: { yyyyMm: month.yyyyMm, key: result.key, error: result.error ?? 'unknown' },
        archivedThrough,
      }
    }
    archived.push({ yyyyMm: month.yyyyMm, key: result.key, rowCount: result.rowCount })
    if (!archivedThrough || monthIndex(archivedThrough) < from) {
      archivedThrough = month.yyyyMm
      await setAppSetting(db, APP_LOG_ARCHIVED_THROUGH_KEY, month.yyyyMm)
    }
  }
  return { ok: true, archived, archivedThrough }
}

/**
 * 删除热库中超过保留期（45 天）的日志。
 * 只删**已归档**的行，归档失败的数据不会被修剪掉；
 * 以行上的 archived_at 为准（原先按月份水位线判断，而归档成功时整月已被删掉，热库实际只留当月）。
 */
export async function pruneHotAppLogs(db: D1Database, nowMs: number): Promise<{ deleted: number }> {
  const cutoff = new Date(nowMs - APP_LOG_HOT_RETENTION_MS).toISOString()
  const result = await db.prepare(
    `DELETE FROM app_logs WHERE archived_at IS NOT NULL AND ts < ?`,
  ).bind(cutoff).run()
  return { deleted: result.meta.changes ?? 0 }
}

export async function pruneColdAppLogArchives(
  bucket: ObjectStore,
  now: Date,
): Promise<{ deleted: number }> {
  const cutoff = coldArchiveCutoffYyyyMm(now)
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: APP_LOG_ARCHIVE_PREFIX, cursor, limit: 1000 })
    for (const obj of page.objects)
      keys.push(obj.key)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  let deleted = 0
  for (const key of keys) {
    const m = key.match(ARCHIVE_KEY_RE)
    if (!m)
      continue
    const yyyyMm = m[1]!
    if (yyyyMm < cutoff) {
      await bucket.delete(key)
      deleted++
    }
  }
  return { deleted }
}

export async function listAppLogArchives(
  bucket: ObjectStore,
): Promise<Array<{ yyyyMm: string, key: string, size: number }>> {
  const items: Array<{ yyyyMm: string, key: string, size: number }> = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: APP_LOG_ARCHIVE_PREFIX, cursor, limit: 1000 })
    for (const obj of page.objects) {
      const m = obj.key.match(ARCHIVE_KEY_RE)
      if (!m)
        continue
      items.push({ yyyyMm: m[1]!, key: obj.key, size: obj.size })
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  items.sort((a, b) => b.yyyyMm.localeCompare(a.yyyyMm))
  return items
}

export interface AppLogFilterParts {
  sql: string
  binds: unknown[]
}

/** 纯函数：根据查询拼 WHERE 片段（不含 WHERE 关键字） */
export function buildAppLogFilters(query: AppLogListQuery): AppLogFilterParts {
  const clauses: string[] = []
  const binds: unknown[] = []

  if (query.level) {
    clauses.push('level = ?')
    binds.push(query.level)
  }
  if (query.event) {
    clauses.push('event = ?')
    binds.push(query.event)
  }
  if (query.traceId) {
    clauses.push('trace_id = ?')
    binds.push(query.traceId)
  }
  if (query.userId) {
    clauses.push('user_id = ?')
    binds.push(query.userId)
  }
  if (query.browserId) {
    clauses.push('browser_id = ?')
    binds.push(query.browserId)
  }
  if (query.q) {
    clauses.push('LOWER(msg) LIKE LOWER(?)')
    binds.push(`%${query.q}%`)
  }
  if (query.from) {
    clauses.push('ts >= ?')
    binds.push(query.from)
  }
  if (query.to) {
    clauses.push('ts <= ?')
    binds.push(query.to)
  }
  if (query.beforeTs && query.beforeId) {
    clauses.push('(ts < ? OR (ts = ? AND id < ?))')
    binds.push(query.beforeTs, query.beforeTs, query.beforeId)
  }

  return {
    sql: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1',
    binds,
  }
}

function parseCtxJson(raw: string | null): LogContext {
  if (!raw)
    return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as LogContext
    return {}
  }
  catch {
    return {}
  }
}

function parseErrJson(raw: string | null): LogError | null {
  if (!raw)
    return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as LogError
  }
  catch {
    // 旧行/手工数据可能不是合法 JSON
  }
  return null
}

function extractString(ctx: LogContext, key: string): string | null {
  const value = ctx[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function extractNumber(ctx: LogContext, key: string): number | null {
  const value = ctx[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** err_json 超限时保留 preview，避免单行撑爆 D1。 */
export function serializeLogErr(err: LogError | undefined): string | null {
  if (!err)
    return null
  const raw = JSON.stringify(err)
  if (raw.length <= APP_LOG_ERR_MAX_BYTES)
    return raw
  const truncated = JSON.stringify({ truncated: true, preview: raw.slice(0, 8000) })
  return truncated.length <= APP_LOG_ERR_MAX_BYTES ? truncated : raw.slice(0, APP_LOG_ERR_MAX_BYTES)
}

function clampLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)
    return APP_LOG_LIST_DEFAULT_LIMIT
  return Math.min(Math.floor(limit), APP_LOG_LIST_MAX_LIMIT)
}

export async function listAppLogs(
  db: D1Database,
  query: AppLogListQuery,
): Promise<AppLogListResponse> {
  const limit = clampLimit(query.limit)
  const { sql: whereSql, binds } = buildAppLogFilters(query)
  const rows = await db.prepare(
    `SELECT id, ts, level, name, event, msg, trace_id, user_id, instance_id,
            route, status, duration_ms, ctx_json, err_json, browser_id
     FROM app_logs
     WHERE ${whereSql}
     ORDER BY ts DESC, id DESC
     LIMIT ?`,
  ).bind(...binds, limit + 1).all<{
    id: string
    ts: string
    level: LogLevel
    name: string
    event: string | null
    msg: string
    trace_id: string | null
    user_id: string | null
    instance_id: string | null
    route: string | null
    status: number | null
    duration_ms: number | null
    ctx_json: string | null
    err_json: string | null
    browser_id: string | null
  }>()

  const rawItems = rows.results ?? []
  const hasMore = rawItems.length > limit
  const slice = hasMore ? rawItems.slice(0, limit) : rawItems
  const items: AppLogEntry[] = slice.map(row => ({
    id: row.id,
    ts: row.ts,
    level: row.level,
    name: row.name,
    event: row.event,
    msg: row.msg,
    traceId: row.trace_id,
    userId: row.user_id,
    instanceId: row.instance_id,
    route: row.route,
    status: row.status,
    durationMs: row.duration_ms,
    ctx: parseCtxJson(row.ctx_json),
    err: parseErrJson(row.err_json),
    browserId: row.browser_id,
  }))

  const last = items[items.length - 1]
  return {
    items,
    nextCursor: hasMore && last
      ? { beforeTs: last.ts, beforeId: last.id }
      : null,
  }
}

/** 序列化 ctx；超限则截断到 ≤8192 字节 */
export function serializeLogCtx(ctx: LogContext): string {
  const raw = JSON.stringify(ctx ?? {})
  if (raw.length <= APP_LOG_CTX_MAX_BYTES)
    return raw
  // 优先结构化 truncated 标记；仍超限则硬截断
  const truncated = JSON.stringify({ truncated: true, preview: raw.slice(0, 8000) })
  if (truncated.length <= APP_LOG_CTX_MAX_BYTES)
    return truncated
  return raw.slice(0, APP_LOG_CTX_MAX_BYTES)
}

export function extractBrowserId(ctx: LogContext): string | null {
  const id = ctx.browserId
  return typeof id === 'string' && id.length > 0 ? id : null
}

export async function insertAppLog(db: D1Database, record: LogRecord): Promise<void> {
  const id = crypto.randomUUID()
  const createdAt = new Date().toISOString()
  const ctxJson = serializeLogCtx(record.ctx)
  const browserId = extractBrowserId(record.ctx)
  await db.prepare(
    `INSERT INTO app_logs (
       id, ts, level, name, event, msg, trace_id, user_id, instance_id,
       route, status, duration_ms, ctx_json, err_json, browser_id, created_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    record.ts,
    record.level,
    record.name,
    record.event ?? null,
    record.msg,
    record.traceId ?? extractString(record.ctx, 'traceId'),
    extractString(record.ctx, 'userId'),
    extractString(record.ctx, 'instanceId'),
    extractString(record.ctx, 'route'),
    extractNumber(record.ctx, 'status'),
    record.durationMs ?? extractNumber(record.ctx, 'durationMs'),
    ctxJson,
    serializeLogErr(record.err),
    browserId,
    createdAt,
  ).run()
}

export function createD1PersistSink(
  db: D1Database,
  waitUntil: (p: Promise<unknown>) => void,
  persistLevels?: readonly LogLevel[],
  maxRecords = 20,
): LogSink {
  let persisted = 0
  return (record) => {
    if (!shouldPersistLevel(record.level, persistLevels))
      return
    if (persisted >= maxRecords)
      return
    persisted += 1
    waitUntil(
      insertAppLog(db, record).catch((err) => {
        console.error(JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          name: 'api',
          msg: 'app_logs insert failed',
          ctx: { error: err instanceof Error ? err.message : String(err) },
        }))
      }),
    )
  }
}
