import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

/**
 * ADR-025：启动时应用 SQLite 迁移。记录表与 wrangler 同名同结构（`d1_migrations`），
 * 从 D1 导出的库搬到自建也能接着迁移；每个文件一个事务，失败即中止启动。
 */
export interface MigrationResult {
  applied: string[]
  total: number
}

/**
 * 出错后回滚，但不能盖掉原始错误：SQLITE_FULL、SQLITE_IOERR 等错误会让 SQLite 自己回滚，
 * 此时再执行 ROLLBACK 会抛 "no transaction is active"。
 */
export function rollbackIfOpen(db: DatabaseSync): void {
  if (!db.isTransaction)
    return
  try {
    db.exec('ROLLBACK')
  }
  catch {
    // 回滚失败时保留调用方手里的原始错误
  }
}

export function applySqliteMigrations(db: DatabaseSync, dir: string): MigrationResult {
  db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
  const done = new Set(
    (db.prepare('SELECT name FROM d1_migrations').all() as Array<{ name: string }>).map(row => row.name),
  )
  const files = readdirSync(dir).filter(name => name.endsWith('.sql')).sort()
  const applied: string[] = []
  for (const name of files) {
    if (done.has(name))
      continue
    const sql = readFileSync(join(dir, name), 'utf8')
    db.exec('BEGIN')
    try {
      db.exec(sql)
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name)
      db.exec('COMMIT')
    }
    catch (err) {
      rollbackIfOpen(db)
      throw new Error(`migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }
    applied.push(name)
  }
  return { applied, total: files.length }
}
