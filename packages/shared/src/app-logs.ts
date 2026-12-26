import type { LogContext, LogError, LogLevel } from './logger.js'

export interface AppLogEntry {
  id: string
  ts: string
  level: LogLevel
  name: string
  event: string | null
  msg: string
  traceId: string | null
  userId: string | null
  instanceId: string | null
  route: string | null
  status: number | null
  durationMs: number | null
  ctx: LogContext
  err: LogError | null
  browserId: string | null
}

export interface AppLogListQuery {
  level?: LogLevel
  event?: string
  traceId?: string
  userId?: string
  browserId?: string
  q?: string
  from?: string
  to?: string
  limit?: number
  beforeTs?: string
  beforeId?: string
}

export interface AppLogListResponse {
  items: AppLogEntry[]
  nextCursor: { beforeTs: string, beforeId: string } | null
}

export interface AppLogArchiveItem {
  yyyyMm: string
  key: string
  size: number
}

export interface AppLogArchiveRunResult {
  ok: boolean
  key: string
  yyyyMm: string
  rowCount: number
  error?: string
}

/** Desktop 用户同意后上传的诊断包（R2 client-logs/）。 */
export interface ClientLogUpload {
  key: string
  size: number
  uploadedAt: string
  reason: string | null
  userId: string | null
  machineId: string | null
  appVersion: string | null
  platform: string | null
}

export interface ClientLogUploadListResponse {
  items: ClientLogUpload[]
}

export interface ClientLogUploadResponse {
  ok: boolean
  key: string
  bytes: number
}
