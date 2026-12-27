/**
 * 给其它入口（apps/server）实现 DatabaseBackup 用的公共件：端口类型、
 * 不备份的表清单、带时间戳前缀的生成 / 解析 / 清理。
 */
export type { DatabaseBackup, DatabaseBackupResult } from './ports/database-backup.js'
export {
  backupPrefixesOf,
  listAllKeys,
  pruneStampedBackups,
  stampedBackupPrefix,
  stampedBackupPrefixToMs,
} from './lib/backup-prefix.js'
export { D1_BACKUP_EXCLUDED } from './lib/d1-backup.js'
