import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { rollbackIfOpen } from './migrate.js'

/**
 * ADR-025：自建部署的 D1 适配。业务代码只用 D1 的 `prepare/bind/first/all/run/batch/exec`，
 * 这里在 node:sqlite 上实现同样的形状，API 代码不改。
 *
 * - node:sqlite 是同步 API：每条语句执行期间不会被别的请求打断，单条语句天然原子；
 * - `batch` 包成一个事务，与 D1 的原子语义一致；
 * - 绑定值规则与 D1 一致：undefined 报错，boolean 转 0/1。
 */

export interface SqliteD1 extends D1Database {
  /** 底层连接（迁移、备份、关闭用）。 */
  readonly sqlite: DatabaseSync
  close: () => void
}

function normalize(value: unknown): SQLInputValue {
  if (value === undefined)
    throw new Error('D1_TYPE_ERROR: Type \'undefined\' not supported for value \'undefined\'')
  if (typeof value === 'boolean')
    return value ? 1 : 0
  if (value instanceof ArrayBuffer)
    return new Uint8Array(value)
  return value as SQLInputValue
}

interface ExecResult {
  rows: Record<string, unknown>[]
  changes: number
  lastRowId: number
}

/** 有结果集的语句：SELECT / WITH / PRAGMA / VALUES，以及带 RETURNING 的写语句。 */
function returnsRows(sql: string): boolean {
  return /\breturning\b/i.test(sql) || /^\s*(?:select|with|pragma|values)\b/i.test(sql)
}

export function openSqliteD1(path: string): SqliteD1 {
  if (path !== ':memory:')
    mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  // WAL：读写不互相阻塞；busy_timeout 兜住备份等外部连接持锁的瞬间
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA synchronous = NORMAL')

  function statement(sql: string, params: unknown[] = []) {
    const exec = (): ExecResult => {
      const stmt = db.prepare(sql)
      const args = params.map(normalize)
      if (returnsRows(sql)) {
        const rows = stmt.all(...args) as Record<string, unknown>[]
        const writes = /\breturning\b/i.test(sql)
        return { rows, changes: writes ? rows.length : 0, lastRowId: 0 }
      }
      const info = stmt.run(...args)
      return { rows: [], changes: Number(info.changes), lastRowId: Number(info.lastInsertRowid) }
    }
    const meta = (r: ExecResult) => ({
      changes: r.changes,
      last_row_id: r.lastRowId,
      changed_db: r.changes > 0,
      duration: 0,
      rows_read: r.rows.length,
      rows_written: r.changes,
      size_after: 0,
    })
    return {
      bind: (...values: unknown[]) => statement(sql, values),
      first: async (column?: string) => {
        const row = exec().rows[0] ?? null
        if (!row)
          return null
        return column ? (row[column] ?? null) : row
      },
      all: async () => {
        const r = exec()
        return { results: r.rows, success: true, meta: meta(r) }
      },
      run: async () => {
        const r = exec()
        return { results: r.rows, success: true, meta: meta(r) }
      },
      raw: async (options?: { columnNames?: boolean }) => {
        const rows = exec().rows
        const values = rows.map(row => Object.values(row))
        return options?.columnNames && rows[0] ? [Object.keys(rows[0]), ...values] : values
      },
      __exec: exec,
      __meta: meta,
    }
  }

  type Statement = ReturnType<typeof statement>

  const d1 = {
    sqlite: db,
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: Statement[]) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const out = stmts.map((s) => {
          const r = s.__exec()
          return { results: r.rows, success: true, meta: s.__meta(r) }
        })
        db.exec('COMMIT')
        return out
      }
      catch (err) {
        rollbackIfOpen(db)
        throw err
      }
    },
    exec: async (sql: string) => {
      const t0 = Date.now()
      db.exec(sql)
      return { count: sql.split(';').filter(part => part.trim()).length, duration: Date.now() - t0 }
    },
    close: () => db.close(),
  }
  return d1 as unknown as SqliteD1
}
