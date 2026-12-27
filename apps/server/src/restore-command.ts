import type { ServerConfig } from './config.js'
import { dataDirLockHolder, isDataDirLocked } from './data-dir-lock.js'
import { createObjectStore } from './runtime.js'
import { listSqliteBackups, RestoreError, restoreSqliteBackup } from './sqlite-restore.js'

/**
 * `mb-server restore --list` / `mb-server restore [latest | <backup-prefix>]`。
 * 只在服务端停止时执行：数据目录锁被别的进程持有就拒绝。
 */
export async function runRestoreCommand(config: ServerConfig, args: string[], out: (line: string) => void): Promise<void> {
  if (config.database.driver !== 'sqlite')
    throw new RestoreError('restore only handles SQLite snapshots; restore PostgreSQL with pg_restore / your provider (see docs/deployment.md)')
  const store = createObjectStore(config)
  if (args[0] === '--list') {
    const entries = await listSqliteBackups(store)
    if (entries.length === 0)
      out('no backups found')
    for (const { prefix, manifest } of entries)
      out(`${prefix}\t${manifest?.ok ? 'ok' : 'failed'}\t${manifest?.bytes ?? '-'} bytes\t${manifest?.lastMigration ?? '-'}`)
    return
  }
  if (isDataDirLocked(config.lockPath)) {
    const holder = dataDirLockHolder(config.lockPath)
    throw new RestoreError(`server is running${holder ? ` (${holder})` : ''}; stop it before restoring`)
  }
  const target = args[0] && args[0] !== 'latest' ? args[0] : undefined
  const result = await restoreSqliteBackup({ store, databasePath: config.databasePath, prefix: target })
  out(`restored ${result.prefix} (${result.manifest.createdAt}) into ${config.databasePath}`)
  if (result.previousPath)
    out(`previous database kept at ${result.previousPath}`)
  out('start the server normally; pending migrations are applied on startup')
}
