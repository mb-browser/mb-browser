import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createPgSyncD1, initPgTemplate, type SyncRaw } from './pg-sync-d1.js'

/**
 * 路由级测试用的 D1 替身：内存 SQLite + 全部迁移，SQL 语义（ON CONFLICT / RETURNING / changes）真实。
 * 每个方法先让出一次事件循环，使 Promise.all 发起的并发请求能在 await 处交错——
 * 「先读后写」的竞态因此能在测试里复现，而单条原子语句不受影响（与 D1 一致）。
 */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../migrations')

function normalize(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === undefined)
    throw new Error('D1_TYPE_ERROR: undefined is not a supported bind value')
  if (typeof value === 'boolean')
    return value ? 1 : 0
  return value as string | number | null
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

export interface SqliteD1 extends D1Database {
  raw: DatabaseSync
}

/**
 * 测试库：默认 SQLite；`MB_TEST_DB=pg` 时换成 PGlite（ADR-025：整套 API 测试在两种库上各跑一遍）。
 * `raw` 是同步接口，两种模式形状相同；测试里直接写的 SQL 必须是两种方言通用的写法。
 */
export interface TestD1 extends D1Database {
  raw: SyncRaw
  dialect: 'sqlite' | 'pg'
}

export const TEST_DB_DIALECT: 'sqlite' | 'pg' = process.env.MB_TEST_DB === 'pg' ? 'pg' : 'sqlite'

if (TEST_DB_DIALECT === 'pg')
  await initPgTemplate()

export function createTestD1(): TestD1 {
  if (TEST_DB_DIALECT === 'pg')
    return createPgSyncD1()
  const d1 = createSqliteD1()
  return Object.assign(d1, { dialect: 'sqlite' as const }) as unknown as TestD1
}

export function createSqliteD1(): SqliteD1 {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  for (const file of readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort())
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))

  function statement(sql: string, params: unknown[] = []) {
    const returning = /\breturning\b/i.test(sql)
    const exec = () => {
      const stmt = db.prepare(sql)
      const args = params.map(normalize)
      if (returning || /^\s*(select|with|pragma)\b/i.test(sql)) {
        const rows = stmt.all(...args) as Record<string, unknown>[]
        return { rows, changes: returning ? rows.length : 0, lastRowId: 0 }
      }
      const info = stmt.run(...args)
      return { rows: [] as Record<string, unknown>[], changes: Number(info.changes), lastRowId: Number(info.lastInsertRowid) }
    }
    const meta = (r: ReturnType<typeof exec>) => ({ changes: r.changes, last_row_id: r.lastRowId, duration: 0, rows_read: 0, rows_written: r.changes })
    const api = {
      bind: (...values: unknown[]) => statement(sql, values),
      first: async (column?: string) => {
        await tick()
        const row = exec().rows[0] ?? null
        if (!row)
          return null
        return column ? (row[column] ?? null) : row
      },
      all: async () => {
        await tick()
        const r = exec()
        return { results: r.rows, success: true, meta: meta(r) }
      },
      run: async () => {
        await tick()
        const r = exec()
        return { results: r.rows, success: true, meta: meta(r) }
      },
      raw: async () => {
        await tick()
        return exec().rows.map(row => Object.values(row))
      },
      __exec: exec,
    }
    return api
  }

  const d1 = {
    raw: db,
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: Array<ReturnType<typeof statement>>) => {
      await tick()
      db.exec('BEGIN')
      try {
        const out = stmts.map((s) => {
          const r = s.__exec()
          return { results: r.rows, success: true, meta: { changes: r.changes } }
        })
        db.exec('COMMIT')
        return out
      }
      catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    exec: async (sql: string) => {
      await tick()
      db.exec(sql)
      return { count: 0, duration: 0 }
    },
  }
  return d1 as unknown as SqliteD1
}

/** 插入一个最小可用的用户与 Browser，返回 id。 */
export function seedUserAndBrowser(d1: TestD1, opts: { userId?: string, browserId?: string, role?: string } = {}) {
  const userId = opts.userId ?? 'u1'
  const browserId = opts.browserId ?? 'b1'
  const now = new Date().toISOString()
  d1.raw.prepare(`INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, 'x', ?, ?, ?) ON CONFLICT DO NOTHING`)
    .run(userId, userId, opts.role ?? 'user', now, now)
  d1.raw.prepare(`INSERT INTO browsers (id, name, storage_prefix, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .run(browserId, browserId, `browsers/${browserId}`, now, now)
  return { userId, browserId }
}
