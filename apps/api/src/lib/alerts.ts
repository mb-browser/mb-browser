import { LOG_EVENTS } from '@mb-browser/shared'
import { apiLogger } from './logger.js'

export type AlertKind =
  | 'heartbeat_stale'
  | 'sync_fail'
  | 'materialize_fail'
  | 'd1_backup_fail'
  | 'log_archive_fail'
  | 'error_rate'
  /** 每日维护某一步抛错 */
  | 'cron_step_fail'
  /** 孤儿前缀清扫因 D1 状态可疑而跳过 */
  | 'orphan_sweep_skipped'
  /** 同一账号在窗口内跨 IP 登录失败达到阈值（只告警，不拒绝登录） */
  | 'login_attack'

export interface AlertPayload {
  kind: AlertKind
  title: string
  body: string
  at: string
  ctx: Record<string, unknown>
}

/** 可选 webhook；未配置时跳过，避免本地/无告警环境崩 cron。 */
export async function notifyAlert(
  env: { ALERT_WEBHOOK_URL?: string },
  payload: AlertPayload,
): Promise<{ sent: boolean, skipped: boolean }> {
  const url = env.ALERT_WEBHOOK_URL?.trim()
  if (!url) {
    apiLogger.warn(LOG_EVENTS.alertSkipped, 'alert skipped, no webhook', { kind: payload.kind })
    return { sent: false, skipped: true }
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      apiLogger.error(LOG_EVENTS.alertWebhookNon2xx, 'alert webhook non-2xx', {
        kind: payload.kind,
        status: res.status,
      })
      return { sent: false, skipped: false }
    }
    return { sent: true, skipped: false }
  }
  catch (err) {
    apiLogger.error(LOG_EVENTS.alertWebhookFail, 'alert webhook failed', {
      kind: payload.kind,
      err,
    })
    return { sent: false, skipped: false }
  }
}

export function alertEnv(env: Env): { ALERT_WEBHOOK_URL?: string } {
  return env as Env & { ALERT_WEBHOOK_URL?: string }
}
