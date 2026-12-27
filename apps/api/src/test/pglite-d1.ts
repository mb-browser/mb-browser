import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { openPgD1, PG_RESULT_PARSERS, type PgD1, type PgExecutor, type PgSession } from '../adapters/pg-d1.js'
import { applyPgMigrations } from '../adapters/pg-migrate.js'

/** 测试用：PGlite（进程内 WASM PostgreSQL）执行器 + migrations-pg 全部迁移。 */
export const PG_MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../migrations-pg')

export function readPgMigrations(dir = PG_MIGRATIONS_DIR) {
  return readdirSync(dir).filter(f => f.endsWith('.sql')).sort().map(name => ({ name, sql: readFileSync(join(dir, name), 'utf8') }))
}

export function pgliteExecutor(pg: PGlite): PgExecutor {
  const session = (q: Pick<PGlite, 'query' | 'exec'>): PgSession => ({
    query: async (sql, params) => {
      const r = await q.query<Record<string, unknown>>(sql, params)
      return { rows: r.rows, rowCount: r.affectedRows ?? null, command: commandOf(sql) }
    },
    exec: async (sql) => {
      await q.exec(sql)
    },
  })
  return {
    ...session(pg),
    transaction: fn => pg.transaction(tx => fn(session(tx))),
  }
}

/** PGlite 的 query 结果不带命令标签：按语句首词判断（只用于决定 meta.changes）。 */
function commandOf(sql: string): string {
  const m = sql.replace(/^(\s|--[^\n]*\n)+/, '').match(/^(WITH\b[\s\S]*?\)\s*)?(\w+)/i)
  return (m?.[2] ?? '').toUpperCase()
}

export async function createPgliteD1(): Promise<PgD1 & { pg: PGlite }> {
  const pg = await PGlite.create({ parsers: PG_RESULT_PARSERS as Record<number, (v: string) => unknown> })
  const executor = pgliteExecutor(pg)
  await applyPgMigrations(executor, readPgMigrations())
  return Object.assign(openPgD1(executor), { pg })
}
