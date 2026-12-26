import type { DesktopCrashKind, DesktopCrashReport, LogContext } from '@mb-browser/shared'
import { insertAppLog } from './app-logs.js'

export const DESKTOP_CRASH_KINDS: readonly DesktopCrashKind[] = [
  'uncaught_exception',
  'unhandled_rejection',
  'render_process_gone',
  'child_process_gone',
  'previous_crash',
]

export const DESKTOP_CRASH_MESSAGE_MAX_CHARS = 1_000
export const DESKTOP_CRASH_STACK_MAX_CHARS = 8_000
const DESKTOP_CRASH_SHORT_MAX_CHARS = 128
/** 客户端时间可被伪造：只接受「最近 30 天」到「未来 5 分钟」，其余用服务端时间。 */
export const DESKTOP_CRASH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const DESKTOP_CRASH_MAX_FUTURE_MS = 5 * 60 * 1000

function shortText(value: unknown, max = DESKTOP_CRASH_SHORT_MAX_CHARS): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

/** Electron crash id 只允许安全字符，避免拿去做 LIKE 通配。 */
function crashId(value: unknown): string | undefined {
  const id = shortText(value)
  return id && /^[\w-]+$/.test(id) ? id : undefined
}

/** 服务端白名单归一化：客户端可能被篡改，不能直接把 body 写进 D1。 */
export function normalizeDesktopCrashReport(
  input: Partial<DesktopCrashReport> | null,
  nowMs: number = Date.now(),
): DesktopCrashReport | null {
  if (!input)
    return null
  if (!DESKTOP_CRASH_KINDS.includes(input.kind as DesktopCrashKind))
    return null

  const message = shortText(input.message, DESKTOP_CRASH_MESSAGE_MAX_CHARS)
  if (!message)
    return null

  const parsedAt = typeof input.occurredAt === 'string' ? Date.parse(input.occurredAt) : Number.NaN
  const occurredAt = Number.isFinite(parsedAt)
    && parsedAt <= nowMs + DESKTOP_CRASH_MAX_FUTURE_MS
    && parsedAt >= nowMs - DESKTOP_CRASH_MAX_AGE_MS
    ? new Date(parsedAt).toISOString()
    : new Date(nowMs).toISOString()

  return {
    kind: input.kind as DesktopCrashKind,
    message,
    stack: shortText(input.stack, DESKTOP_CRASH_STACK_MAX_CHARS),
    processType: shortText(input.processType, 32),
    reason: shortText(input.reason, 64),
    exitCode: typeof input.exitCode === 'number' && Number.isInteger(input.exitCode)
      ? input.exitCode
      : undefined,
    crashId: crashId(input.crashId),
    appVersion: shortText(input.appVersion, 64) ?? 'unknown',
    electronVersion: shortText(input.electronVersion, 64),
    platform: shortText(input.platform, 32) ?? 'unknown',
    arch: shortText(input.arch, 32) ?? 'unknown',
    machineId: shortText(input.machineId),
    occurredAt,
  }
}

/**
 * Electron 的 lastCrashReport 每次启动都会返回同一条，客户端无法清除。
 * 只对 previous_crash 按 crashId 去重，其余类型每次都记。
 */
export async function isDuplicateDesktopCrash(
  db: D1Database,
  report: DesktopCrashReport,
): Promise<boolean> {
  if (report.kind !== 'previous_crash' || !report.crashId)
    return false

  const row = await db.prepare(
    `SELECT id FROM app_logs
     WHERE name = 'desktop' AND msg = 'crash:previous_crash' AND ctx_json LIKE ?
     LIMIT 1`,
  ).bind(`%${report.crashId}%`).first()
  return row != null
}

export async function recordDesktopCrash(
  db: D1Database,
  report: DesktopCrashReport,
  userId: string,
): Promise<void> {
  const ctx: LogContext = {
    kind: report.kind,
    processType: report.processType,
    reason: report.reason,
    exitCode: report.exitCode,
    crashId: report.crashId,
    appVersion: report.appVersion,
    electronVersion: report.electronVersion,
    platform: report.platform,
    arch: report.arch,
    machineId: report.machineId,
    stack: report.stack,
    userId,
  }

  await insertAppLog(db, {
    ts: report.occurredAt,
    level: 'error',
    name: 'desktop',
    msg: `crash:${report.kind}`,
    ctx,
  })
}
