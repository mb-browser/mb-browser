import { chunkedIn } from './d1-chunk.js'
import { LOG_EVENTS } from '@mb-browser/shared'
import type { AlertPayload } from './alerts.js'
import { getAppSetting } from './app-settings.js'
import type { ObjectStore } from '../ports/object-store.js'

/**
 * 删除 Browser 时清理 R2。
 * 只处理 Worker 绑定的 STORAGE（同步、bundle、快照、storage-state 都经由它，key 固定 `browsers/<id>/`）；
 * 若某存储目标配置了独立桶 / 非默认前缀，直连上传到那里的对象不在此清理范围内。
 */

/**
 * 兜底清扫的最小存活期：D1 已无该 Browser 且对象最后修改超过它才清理。
 * 24 小时 → 7 天。D1 按旧备份恢复 / 误绑空库时，留出足够的人工发现窗口。
 */
export const BROWSER_PURGE_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** app_settings 开关：值为 '0' / 'false' 时整步跳过；缺省视为开启。灾备恢复 D1 前先关闭。 */
export const ORPHAN_SWEEP_ENABLED_KEY = 'orphan_browser_sweep_enabled'
/** 孤儿占比超过它（且数量达到下限）视为 D1 异常而不是正常残留：不删除，只告警。 */
export const ORPHAN_SWEEP_MAX_RATIO = 0.2
export const ORPHAN_SWEEP_ANOMALY_MIN_COUNT = 5
const DEFAULT_SWEEP_MAX_BROWSERS = 20

function assertSafeBrowserId(browserId: string): void {
  if (!browserId || browserId.includes('/') || browserId.includes('..'))
    throw new Error(`Refusing to purge unsafe browser id: ${JSON.stringify(browserId)}`)
}

function browserPrefixes(browserId: string): string[] {
  return [`browsers/${browserId}/`, `extensions-staging/${browserId}/`]
}

/** 分页列出并按 ≤1000 个一批删除；返回删除数量。 */
export async function purgeBrowserObjects(bucket: ObjectStore, browserId: string): Promise<number> {
  assertSafeBrowserId(browserId)
  let deleted = 0
  for (const prefix of browserPrefixes(browserId)) {
    // 删除会改变列表，每轮都从头列直到为空
    for (;;) {
      const page = await bucket.list({ prefix, limit: 1000 })
      const keys = page.objects.map(obj => obj.key)
      if (keys.length === 0)
        break
      await bucket.delete(keys)
      deleted += keys.length
      if (!page.truncated && keys.length < 1000)
        break
    }
  }
  return deleted
}

async function latestUploadedMs(bucket: ObjectStore, prefix: string): Promise<number> {
  let latest = 0
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    for (const obj of page.objects)
      latest = Math.max(latest, obj.uploaded.getTime())
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return latest
}

interface PurgeLogger {
  info: (event: string, msg: string, ctx?: Record<string, unknown>) => void
  error: (event: string, msg: string, ctx?: Record<string, unknown>) => void
}

interface SweepLogger extends PurgeLogger {
  warn: (event: string, msg: string, ctx?: Record<string, unknown>) => void
}

export interface OrphanSweepResult {
  status: 'ok' | 'disabled' | 'skipped_empty_table' | 'skipped_anomaly'
  purged: string[]
  /** 扫描到的 `browsers/<id>/` 前缀数 */
  scanned: number
  /** 其中 D1 已无记录的数量（不论年龄） */
  orphans: number
}

export interface OrphanSweepOptions {
  maxBrowsers?: number
  /** 跳过清扫时的告警出口（由调用方接到 notifyAlert）；不传则只返回状态。 */
  alert?: (payload: AlertPayload) => Promise<unknown>
  log?: SweepLogger
}

function isSweepDisabled(value: string | null): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === '0' || normalized === 'false' || normalized === 'off'
}

/**
 * 每日兜底：列出 `browsers/` 一级前缀，对 D1 中已不存在、且最后修改超过存活期的 browserId 执行 purge。
 * 单次最多清理 maxBrowsers 个，剩余留给下次 Cron。
 *
 * 「D1 里没有」既可能是 Browser 已删除，也可能是 D1 本身不对
 * （按旧备份恢复、灾备换了空库、预发 Worker 误绑生产桶）。后者会把在用的数据当孤儿删掉，所以：
 * 开关关闭 → 跳过；browsers 表为空 → 跳过并告警；先扫完全部前缀，孤儿占比异常 → 不删只告警。
 */
export async function sweepOrphanBrowserPrefixes(
  bucket: ObjectStore,
  db: D1Database,
  nowMs: number,
  options: OrphanSweepOptions = {},
): Promise<OrphanSweepResult> {
  const maxBrowsers = options.maxBrowsers ?? DEFAULT_SWEEP_MAX_BROWSERS
  const skipped = async (
    status: 'skipped_empty_table' | 'skipped_anomaly',
    reason: string,
    body: string,
    counts: { scanned: number, orphans: number },
  ): Promise<OrphanSweepResult> => {
    options.log?.warn(LOG_EVENTS.browserOrphanSweepSkip, 'orphan browser sweep skipped', { reason, ...counts })
    await options.alert?.({
      kind: 'orphan_sweep_skipped',
      title: 'Orphan browser sweep skipped',
      body,
      at: new Date(nowMs).toISOString(),
      ctx: { reason, ...counts },
    })
    return { status, purged: [], ...counts }
  }

  if (isSweepDisabled(await getAppSetting(db, ORPHAN_SWEEP_ENABLED_KEY))) {
    options.log?.warn(LOG_EVENTS.browserOrphanSweepSkip, 'orphan browser sweep skipped', { reason: 'disabled' })
    return { status: 'disabled', purged: [], scanned: 0, orphans: 0 }
  }

  const total = await db.prepare('SELECT COUNT(*) AS n FROM browsers').first<{ n: number }>()
  if (!total || Number(total.n) === 0) {
    return skipped(
      'skipped_empty_table',
      'empty_browsers_table',
      'The browsers table is empty, so every R2 prefix would look orphaned. Nothing was deleted; check the D1 binding.',
      { scanned: 0, orphans: 0 },
    )
  }

  // 占比必须基于整次扫描：边扫边删会在看到全貌之前就删掉排在前面的前缀
  const orphans: string[] = []
  let scanned = 0
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: 'browsers/', delimiter: '/', cursor, limit: 50 }) // D1 单语句绑定参数上限 100
    const ids = (page.delimitedPrefixes ?? [])
      .map(p => p.slice('browsers/'.length, -1))
      .filter(id => id && !id.includes('/'))
    scanned += ids.length

    if (ids.length > 0) {
      const rows = await chunkedIn<{ id: string }>(db, ids, (placeholders, chunk) =>
        db.prepare(`SELECT id FROM browsers WHERE id IN (${placeholders})`).bind(...chunk))
      const existing = new Set(rows.map(row => row.id))
      for (const id of ids) {
        if (!existing.has(id))
          orphans.push(id)
      }
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  if (orphans.length >= ORPHAN_SWEEP_ANOMALY_MIN_COUNT && orphans.length > scanned * ORPHAN_SWEEP_MAX_RATIO) {
    return skipped(
      'skipped_anomaly',
      'orphan_ratio',
      `${orphans.length} of ${scanned} browser prefixes have no D1 row. Nothing was deleted; verify D1 before re-enabling.`,
      { scanned, orphans: orphans.length },
    )
  }

  const purged: string[] = []
  for (const id of orphans) {
    if (purged.length >= maxBrowsers)
      break
    if (nowMs - await latestUploadedMs(bucket, `browsers/${id}/`) < BROWSER_PURGE_MIN_AGE_MS)
      continue
    const deleted = await purgeBrowserObjects(bucket, id)
    purged.push(id)
    // 每次实际删除都留痕，便于事后追查
    options.log?.info(LOG_EVENTS.browserPurge, 'orphan browser prefix purged', { browserId: id, deleted, orphanSweep: true })
  }

  return { status: 'ok', purged, scanned, orphans: orphans.length }
}

/** 供 waitUntil 使用：永不 reject，失败记 error 日志（由每日兜底清扫收敛）。 */
export async function purgeBrowserObjectsLogged(bucket: ObjectStore, browserId: string, log: PurgeLogger): Promise<void> {
  try {
    const deleted = await purgeBrowserObjects(bucket, browserId)
    log.info(LOG_EVENTS.browserPurge, 'browser objects purged', { browserId, deleted })
  }
  catch (err) {
    log.error(LOG_EVENTS.browserPurgeFail, 'browser objects purge failed', { browserId, err })
  }
}
