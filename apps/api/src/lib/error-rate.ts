import { LOG_EVENTS } from '@mb-browser/shared'
import { getAppSetting, setAppSetting } from './app-settings.js'
import { alertEnv, notifyAlert } from './alerts.js'
import { apiLogger } from './logger.js'
import { collectErrorCounts } from './metrics.js'

export const ERROR_RATE_WINDOW_MS = 15 * 60 * 1000
export const ERROR_RATE_DEFAULT_THRESHOLD = 3
export const ERROR_RATE_COOLDOWN_MS = 60 * 60 * 1000
export const ERROR_RATE_LAST_ALERT_KEY = 'error_rate_alert_last_at'

export interface ErrorRateAlertResult {
  alerted: boolean
  reason: 'ok' | 'disabled' | 'below_threshold' | 'cooldown' | 'no_webhook' | 'webhook_failed'
  total?: number
}

function envValue(env: Env, key: string): string | undefined {
  const direct = (env as unknown as Record<string, unknown>)[key]
  if (typeof direct === 'string' && direct.trim())
    return direct.trim()
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  return proc?.env?.[key]?.trim() || undefined
}

function resolveThreshold(env: Env): number {
  const raw = envValue(env, 'ERROR_RATE_ALERT_THRESHOLD')
  if (raw === '0')
    return 0
  return parsePositiveInt(raw, ERROR_RATE_DEFAULT_THRESHOLD)
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw)
    return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function shouldAlertErrorRate(total: number, threshold: number): boolean {
  return threshold > 0 && total >= threshold
}

/**
 * 每 15 分钟统计窗口内 error 数；超过阈值且不在冷却期时发 webhook。
 * 没有配置 webhook 时不写冷却标记，便于后续配置后立即生效。
 */
export async function runErrorRateAlert(
  env: Env,
  nowMs: number = Date.now(),
): Promise<ErrorRateAlertResult> {
  const threshold = resolveThreshold(env)
  if (threshold <= 0)
    return { alerted: false, reason: 'disabled' }

  const since = new Date(nowMs - ERROR_RATE_WINDOW_MS).toISOString()
  const snapshot = await collectErrorCounts(env.DB, since)
  if (!shouldAlertErrorRate(snapshot.total, threshold))
    return { alerted: false, reason: 'below_threshold', total: snapshot.total }

  const lastAtRaw = await getAppSetting(env.DB, ERROR_RATE_LAST_ALERT_KEY)
  const lastAt = lastAtRaw ? Date.parse(lastAtRaw) : Number.NaN
  if (Number.isFinite(lastAt) && nowMs - lastAt < ERROR_RATE_COOLDOWN_MS)
    return { alerted: false, reason: 'cooldown', total: snapshot.total }

  const result = await notifyAlert(alertEnv(env), {
    kind: 'error_rate',
    title: 'Error rate alert',
    body: `${snapshot.total} error(s) in the last ${Math.round(ERROR_RATE_WINDOW_MS / 60_000)} min`,
    at: new Date(nowMs).toISOString(),
    ctx: {
      windowMinutes: Math.round(ERROR_RATE_WINDOW_MS / 60_000),
      total: snapshot.total,
      events: snapshot.top,
    },
  })

  if (!result.sent) {
    // skipped 才是“未配置 webhook”；投递失败不写冷却，下个窗口继续重试。
    if (result.skipped) {
      apiLogger.warn(LOG_EVENTS.errorRateAlert, 'error rate alert skipped (no webhook)', {
        total: snapshot.total,
        events: snapshot.top,
      })
      return { alerted: false, reason: 'no_webhook', total: snapshot.total }
    }
    apiLogger.warn(LOG_EVENTS.errorRateAlert, 'error rate alert delivery failed', {
      total: snapshot.total,
      events: snapshot.top,
    })
    return { alerted: false, reason: 'webhook_failed', total: snapshot.total }
  }

  await setAppSetting(env.DB, ERROR_RATE_LAST_ALERT_KEY, new Date(nowMs).toISOString())
  apiLogger.warn(LOG_EVENTS.errorRateAlert, 'error rate alert sent', {
    total: snapshot.total,
    events: snapshot.top,
  })
  return { alerted: true, reason: 'ok', total: snapshot.total }
}