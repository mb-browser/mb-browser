import { getAppSetting, setAppSetting } from './app-settings.js'
import { d1JsonBackup } from './d1-backup.js'
import type { DatabaseBackup, DatabaseBackupResult } from '../ports/database-backup.js'
import type { ObjectStore } from '../ports/object-store.js'

/** 最近一次数据库备份的状态（健康检查 / 指标读取）。 */
export const DB_BACKUP_LAST_AT_KEY = 'db_backup_last_at'
export const DB_BACKUP_LAST_OK_KEY = 'db_backup_last_ok'

interface BackupEnv {
  DB: D1Database
  STORAGE: ObjectStore
  DB_BACKUP?: DatabaseBackup
}

/** 入口注入了专用实现（如 SQLite 快照）就用它；否则用对任何 D1 形状的库都成立的表级 JSON 导出。 */
export function databaseBackupOf(env: BackupEnv): DatabaseBackup {
  return env.DB_BACKUP ?? d1JsonBackup(env.DB, env.STORAGE)
}

export async function runDatabaseBackup(env: BackupEnv, now: Date = new Date()): Promise<DatabaseBackupResult> {
  const result = await databaseBackupOf(env).run(now)
  try {
    if (result.ok)
      await setAppSetting(env.DB, DB_BACKUP_LAST_AT_KEY, now.toISOString())
    await setAppSetting(env.DB, DB_BACKUP_LAST_OK_KEY, result.ok ? '1' : '0')
  }
  catch (err) {
    // 备份本身已成功时，状态写失败要让调用方知道（否则健康检查会一直报备份过期）
    if (result.ok)
      return { ...result, ok: false, error: `backup written but status not recorded: ${err instanceof Error ? err.message : String(err)}` }
  }
  return result
}

export function pruneDatabaseBackups(env: BackupEnv, nowMs: number = Date.now()): Promise<{ deleted: number }> {
  return databaseBackupOf(env).prune(nowMs)
}

export async function getDatabaseBackupStatus(db: D1Database): Promise<{ lastAt: string | null, lastOk: boolean | null }> {
  const lastAt = await getAppSetting(db, DB_BACKUP_LAST_AT_KEY)
  const lastOkRaw = await getAppSetting(db, DB_BACKUP_LAST_OK_KEY)
  return { lastAt, lastOk: lastOkRaw == null ? null : lastOkRaw === '1' }
}
