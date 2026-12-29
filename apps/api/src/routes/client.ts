import { Hono } from 'hono'
import { LOG_EVENTS, type ClientConfig, type ClientLogUploadResponse, type DesktopCrashReport } from '@mb-browser/shared'
import { getDefaultStorageTarget } from '../lib/storage-targets.js'
import { BROWSER_OBJECT_ROOT } from '../lib/sync-keys.js'
import {
  CLIENT_LOG_MAX_BYTES,
  CLIENT_LOG_MAX_PER_DAY,
  CLIENT_LOG_WINDOW_MS,
  clientLogKey,
  exceedsClientLogBodyLimit,
  isZipBundle,
} from '../lib/client-logs.js'
import {
  isDuplicateDesktopCrash,
  normalizeDesktopCrashReport,
  recordDesktopCrash,
} from '../lib/desktop-crash.js'
import { requestLog } from '../lib/request-log.js'
import { consumeD1Bucket } from '../lib/rate-limit.js'

type AppEnv = {
  Bindings: Env
  Variables: {
    authUser?: { sub: string, username: string, role: string }
  }
}

export const DESKTOP_CRASH_WINDOW_MS = 60_000
export const DESKTOP_CRASH_MAX_PER_WINDOW = 30

export const clientRouter = new Hono<AppEnv>()

clientRouter.get('/config', async (c) => {
  const target = await getDefaultStorageTarget(c.env.DB)
  const config: ClientConfig = {
    version: 1,
    storage: target ? { name: target.name, bucket: target.bucket, prefix: BROWSER_OBJECT_ROOT, uploadMode: target.upload_mode } : null,
  }
  return c.json(config)
})

/**
 * Desktop 崩溃上报。崩溃可能发生在 token 失效前后，
 * 客户端只做 best-effort；这里按用户做轻量限流，防止崩溃循环打爆 D1。
 */
clientRouter.post('/crash', async (c) => {
  const user = c.get('authUser')
  if (!user)
    return c.json({ error: 'Unauthorized' }, 401)

  const decision = await consumeD1Bucket(
    c.env.DB,
    `desktop_crash:${user.sub}`,
    Date.now(),
    DESKTOP_CRASH_WINDOW_MS,
    DESKTOP_CRASH_MAX_PER_WINDOW,
  )
  if (!decision.allowed) {
    c.header('Retry-After', String(decision.retryAfterSeconds))
    return c.json({ error: 'Too many crash reports' }, 429)
  }

  const body = await c.req.json<Partial<DesktopCrashReport>>().catch(() => null)
  const report = normalizeDesktopCrashReport(body)
  if (!report)
    return c.json({ error: 'Invalid crash report' }, 400)

  if (await isDuplicateDesktopCrash(c.env.DB, report))
    return c.json({ ok: true, deduped: true })

  await recordDesktopCrash(c.env.DB, report, user.sub)
  return c.json({ ok: true, deduped: false })
})

function formText(form: FormData | null, name: string, max = 128): string | null {
  const value = form?.get(name)
  if (typeof value !== 'string')
    return null
  // R2 customMetadata 只保留可打印 ASCII；同时避免把换行带进下载文件名。
  const trimmed = value.replace(/[^\x20-\x7E]/g, '').trim()
  return trimmed ? trimmed.slice(0, max) : null
}

function normalizeReason(value: string | null): 'crash' | 'manual' | 'unknown' {
  return value === 'crash' || value === 'manual' ? value : 'unknown'
}

/**
 * 用户显式同意后的诊断包上传。文件是应用日志 + meta 的 zip，
 * 不含 profile/cookies/token；按用户 5 次/24h 限流，R2 保留 30 天。
 */
clientRouter.post('/logs', async (c) => {
  const user = c.get('authUser')
  if (!user)
    return c.json({ error: 'Unauthorized' }, 401)

  if (exceedsClientLogBodyLimit(c.req.header('content-length')))
    return c.json({ error: 'Diagnostics bundle too large' }, 413)

  const form = await c.req.formData().catch(() => null)
  const file = form?.get('file')
  if (!(file instanceof File) || file.size === 0)
    return c.json({ error: 'file is required' }, 400)
  if (file.size > CLIENT_LOG_MAX_BYTES)
    return c.json({ error: 'Diagnostics bundle too large' }, 413)
  const data = await file.arrayBuffer().catch(() => null)
  if (!data)
    return c.json({ error: 'Failed to read diagnostics bundle' }, 400)
  if (!isZipBundle(data))
    return c.json({ error: 'Diagnostics bundle must be a zip file' }, 400)

  // 校验通过后才扣配额，避免坏请求白耗每日 5 次额度。
  const decision = await consumeD1Bucket(
    c.env.DB,
    `desktop_logs:${user.sub}`,
    Date.now(),
    CLIENT_LOG_WINDOW_MS,
    CLIENT_LOG_MAX_PER_DAY,
  )
  if (!decision.allowed) {
    c.header('Retry-After', String(decision.retryAfterSeconds))
    return c.json({ error: 'Too many diagnostics uploads' }, 429)
  }

  const reason = normalizeReason(formText(form, 'reason', 16))
  const customMetadata: Record<string, string> = {
    userId: user.sub,
    reason,
  }
  const machineId = formText(form, 'machineId', 128)
  const appVersion = formText(form, 'appVersion', 64)
  const platform = formText(form, 'platform', 32)
  if (machineId)
    customMetadata.machineId = machineId
  if (appVersion)
    customMetadata.appVersion = appVersion
  if (platform)
    customMetadata.platform = platform

  const now = new Date()
  const key = clientLogKey(user.sub, now, crypto.randomUUID().slice(0, 8))
  await c.env.STORAGE.put(key, data, {
    httpMetadata: { contentType: 'application/zip' },
    customMetadata,
  })

  requestLog(c).info(LOG_EVENTS.clientLogsUpload, 'client diagnostics uploaded', {
    userId: user.sub,
    bytes: data.byteLength,
    reason,
  })

  const response: ClientLogUploadResponse = { ok: true, key, bytes: data.byteLength }
  return c.json(response)
})
