import { orderedId } from './ordered-id.js'

/** ISO-8601 UTC，与 heartbeat / metrics 字符串比较对齐。 */
export function isoNow(date: Date = new Date()): string {
  return date.toISOString()
}

/** 写入 sync_log；显式 created_at，避免 DEFAULT datetime('now') 与 ISO 窗口比较失效。 */
export async function insertSyncLog(
  db: D1Database,
  browserId: string,
  instanceId: string,
  action: string,
  detail: string | null,
  createdAt: string = isoNow(),
): Promise<void> {
  // ADR-018：INSERT ... SELECT 同时取 browser_name 快照，避免每次同步多一次 SELECT。
  // id 按生成顺序递增：同一毫秒的多行靠 `ORDER BY created_at, id` 保持插入顺序（不依赖 rowid）。
  // Browser 不存在时不写入（与原 FK 行为一致）。
  await db.prepare(
    `INSERT INTO sync_log (id, browser_id, browser_name, instance_id, action, detail, created_at)
     SELECT ?, b.id, b.name, ?, ?, ?, ?
     FROM browsers b
     WHERE b.id = ?`,
  ).bind(orderedId(), instanceId, action, detail, createdAt, browserId).run()
}
