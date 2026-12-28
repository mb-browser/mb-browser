import { hostname } from 'node:os'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/**
 * 数据目录锁：同一数据目录只允许一个服务端进程（ADR-025 只承诺单实例），restore 也靠它确认服务已停。
 *
 * 用操作系统文件锁而不是 pid 文件：容器里主进程都是 pid 1，pid 存活判断在共享卷上会误判。
 * 实现借用 SQLite：单独的锁库 `server.lock` 以 `locking_mode=EXCLUSIVE` 完成一次写事务后，
 * 连接会一直持有排他锁（POSIX fcntl / Windows LockFileEx），别的进程（包括共享同一卷的其它容器）
 * 连读都会失败；持有进程退出或崩溃时由内核释放，不会留下需要手工清理的陈旧锁。
 * 网络文件系统（NFS 等）上的文件锁不可靠，数据目录不应放在上面。
 */

export class DataDirInUseError extends Error {
  constructor(path: string, readonly holder: string | null) {
    super(`data directory is in use by another server process${holder ? ` (${holder})` : ''}: ${path}; stop it first`)
    this.name = 'DataDirInUseError'
  }
}

function isLockedError(err: unknown): boolean {
  return /database is locked|SQLITE_BUSY/i.test(err instanceof Error ? err.message : String(err))
}

/** 持有者说明（仅用于报错信息；锁本身以文件锁为准）。 */
function holderInfo(path: string): string | null {
  try {
    return readFileSync(`${path}.holder`, 'utf8').trim() || null
  }
  catch {
    return null
  }
}

export interface DataDirLock {
  release: () => void
}

export function acquireDataDirLock(path: string): DataDirLock {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('PRAGMA locking_mode = EXCLUSIVE')
    db.exec('BEGIN EXCLUSIVE')
    db.exec('CREATE TABLE IF NOT EXISTS lock_holder (pid INTEGER, host TEXT, started_at TEXT)')
    db.exec('DELETE FROM lock_holder')
    db.prepare('INSERT INTO lock_holder VALUES (?, ?, ?)').run(process.pid, hostname(), new Date().toISOString())
    db.exec('COMMIT')
  }
  catch (err) {
    db.close()
    if (isLockedError(err))
      throw new DataDirInUseError(path, holderInfo(path))
    throw err
  }
  const holder = `pid ${process.pid} on ${hostname()}`
  try {
    writeFileSync(`${path}.holder`, `${holder}\n`)
  }
  catch {
    // 说明文件只是辅助信息
  }
  let released = false
  return {
    release() {
      if (released)
        return
      released = true
      rmSync(`${path}.holder`, { force: true })
      db.close()
    },
  }
}

/** 是否有别的连接 / 进程持有锁。锁库不存在视为未锁。 */
export function isDataDirLocked(path: string): boolean {
  let db: DatabaseSync
  try {
    db = new DatabaseSync(path, { readOnly: true })
  }
  catch {
    return false
  }
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.prepare('SELECT count(*) FROM sqlite_master').get()
    return false
  }
  catch (err) {
    if (isLockedError(err))
      return true
    throw err
  }
  finally {
    db.close()
  }
}

/** 报错用：当前持有者说明。 */
export function dataDirLockHolder(path: string): string | null {
  return holderInfo(path)
}
