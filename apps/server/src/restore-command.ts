import type { ServerConfig } from './config.js'
import { acquireDataDirLock, DataDirInUseError } from './data-dir-lock.js'
import { createObjectStore } from './runtime.js'
import { listSqliteBackups, RestoreError, restoreSqliteBackup } from './sqlite-restore.js'

/**
 * `mb-server restore --list` / `mb-server restore [latest | <backup-prefix>]`。
 * 只在服务端停止时执行：恢复全程持有数据目录锁，锁被别的进程持有就拒绝；
 * 先查再做会留窗口，期间启动的服务端会和恢复同时动数据库。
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
  let lock
  try {
    lock = acquireDataDirLock(config.lockPath)
  }
  catch (err) {
    if (err instanceof DataDirInUseError)
      throw new RestoreError(`server is running${err.holder ? ` (${err.holder})` : ''}; stop it before restoring`)
    throw err
  }
  const target = args[0] && args[0] !== 'latest' ? args[0] : undefined
  let result
  try {
    result = await restoreSqliteBackup({ store, databasePath: config.databasePath, prefix: target })
  }
  finally {
    lock.release()
  }
  out(`restored ${result.prefix} (${result.manifest.createdAt}) into ${config.databasePath}`)
  if (result.previousPath)
    out(`previous database kept at ${result.previousPath}`)
  out('start the server normally; pending migrations are applied on startup')
}
