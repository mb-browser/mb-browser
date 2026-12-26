import type { SyncFailureReportResult, SyncPhase } from '@mb-browser/shared'
import { deleteAppSetting, getAppSetting, setAppSetting } from './app-settings.js'
import { alertEnv, notifyAlert } from './alerts.js'
import { insertSyncLog, isoNow } from './sync-log.js'

/** 连续失败达到该次数后告警。 */
export const SYNC_FAIL_ALERT_THRESHOLD = 3
/** 判断「连续失败」时只回看最近这么多次同步事件。 */
const CONSECUTIVE_SCAN_LIMIT = 20
const MAX_DETAIL_LENGTH = 500
/** 每个 (Browser, 用户) 每个窗口最多接受这么多条失败上报；正常客户端一次 Stop 最多报一条。 */
export const SYNC_FAIL_REPORT_WINDOW_MS = 10 * 60_000
export const SYNC_FAIL_REPORT_MAX = 20

const SYNC_PHASES: ReadonlySet<string> = new Set<SyncPhase>([
  'closing_browser',
  'saving_session',
  'waiting_process',
  'packing_bundle',
  'uploading_bundle',
  'releasing_lock',
  'done',
])

/** 客户端只上报合法 SyncPhase；未知值按 unknown 处理，避免脏字符串进 sync_log。 */
export function normalizeSyncFailurePhase(value: unknown): SyncPhase | 'unknown' {
  return typeof value === 'string' && SYNC_PHASES.has(value)
    ? value as SyncPhase
    : 'unknown'
}

/**
 * 告警去重标记：同一段连续失败只告警一次，成功上传后由 clearSyncFailureAlert 清除。
 * 未配置 webhook 时也会置位，避免每次失败都重复尝试。
 */
function alertKey(browserId: string): string {
  return `sync_fail_alert:${browserId}`
}

/**
 * 以最近一次 push 成功为分界，数出其后连续的 sync_fail 条数。
 * 分界只认 push 写的 `sync_full_v*` / `sync_delta_v*`。Stop 先上传 storage-state（也记 `upload`）
 * 再推数据，把任意 upload 当成功会让每一轮失败都从 1 数起，告警永远到不了阈值。
 */
export async function countConsecutiveSyncFailures(
  db: D1Database,
  browserId: string,
): Promise<number> {
  const { results } = await db.prepare(
    `SELECT action FROM sync_log
     WHERE browser_id = ?
       AND (action = 'sync_fail'
            OR (action = 'upload' AND (detail LIKE 'sync_full_v%' OR detail LIKE 'sync_delta_v%')))
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  ).bind(browserId, CONSECUTIVE_SCAN_LIMIT).all<{ action: string }>()

  let count = 0
  for (const row of results ?? []) {
    if (row.action !== 'sync_fail')
      break
    count += 1
  }
  return count
}

export async function clearSyncFailureAlert(db: D1Database, browserId: string): Promise<void> {
  await deleteAppSetting(db, alertKey(browserId))
}

export interface RecordSyncFailureInput {
  browserId: string
  instanceId: string
  phase: SyncPhase | 'unknown'
  message: string
}

/** 写 sync_log 并在连续失败达到阈值时告警；返回连续失败次数供客户端展示。 */
export async function recordSyncFailure(
  db: D1Database,
  env: Env,
  input: RecordSyncFailureInput,
): Promise<SyncFailureReportResult> {
  // 先截断再用。原文来自客户端，长度不受控，会原样进 sync_log 之外的告警 webhook
  const message = input.message.slice(0, MAX_DETAIL_LENGTH).trim() || 'unknown'
  const detail = `${input.phase}: ${message}`.slice(0, MAX_DETAIL_LENGTH)
  await insertSyncLog(db, input.browserId, input.instanceId, 'sync_fail', detail)

  const consecutiveFailures = await countConsecutiveSyncFailures(db, input.browserId)
  if (consecutiveFailures < SYNC_FAIL_ALERT_THRESHOLD)
    return { ok: true, consecutiveFailures, alerted: false }

  const alreadyAlerted = await getAppSetting(db, alertKey(input.browserId))
  if (alreadyAlerted)
    return { ok: true, consecutiveFailures, alerted: false }

  const at = isoNow()
  await setAppSetting(db, alertKey(input.browserId), at)
  const result = await notifyAlert(alertEnv(env), {
    kind: 'sync_fail',
    title: `Browser sync failed ${consecutiveFailures} times in a row`,
    body: `browser=${input.browserId} instance=${input.instanceId} phase=${input.phase} ${message}`,
    at,
    ctx: {
      browserId: input.browserId,
      instanceId: input.instanceId,
      phase: input.phase,
      consecutiveFailures,
      message,
    },
  })

  return { ok: true, consecutiveFailures, alerted: result.sent }
}
