import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createPgliteD1 } from './pglite-d1.js'
import { createSqliteD1 } from './sqlite-d1.js'

/**
 * ADR-025：migrations/（SQLite / D1）与 migrations-pg/（PostgreSQL）全部应用后，
 * 表、列（顺序、可空、有无默认值）、主键、唯一约束、具名索引（列、唯一、是否部分索引）必须一致。
 * 新增迁移只改了一边时这里会失败。
 */

interface Column { name: string, notNull: boolean, hasDefault: boolean }
interface Index { columns: string, unique: boolean, partial: boolean }
interface Schema {
  tables: Record<string, Column[]>
  primaryKeys: Record<string, string>
  /** 每张表的唯一约束（含主键）列组合，排序后比较。 */
  uniques: Record<string, string[]>
  /** 具名索引（idx_*）。 */
  indexes: Record<string, Index & { table: string }>
}

const IGNORED_TABLES = new Set(['d1_migrations'])

function sqliteSchema(): Schema {
  const db = createSqliteD1().raw
  const schema: Schema = { tables: {}, primaryKeys: {}, uniques: {}, indexes: {} }
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>)
    .map(r => r.name).filter(n => !IGNORED_TABLES.has(n))
  for (const table of tables) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string, notnull: number, dflt_value: string | null, pk: number }>
    schema.tables[table] = info.map(c => ({ name: c.name, notNull: c.notnull === 1 || c.pk > 0, hasDefault: c.dflt_value !== null }))
    schema.primaryKeys[table] = info.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name).join(',')
    const uniques: string[] = []
    for (const idx of db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string, unique: number, partial: number, origin: string }>) {
      const columns = (db.prepare(`PRAGMA index_info(${idx.name})`).all() as Array<{ seqno: number, name: string }>)
        .sort((a, b) => a.seqno - b.seqno).map(c => c.name).join(',')
      if (idx.origin !== 'c')
        uniques.push(columns)
      else
        schema.indexes[idx.name] = { table, columns, unique: idx.unique === 1, partial: idx.partial === 1 }
    }
    if (schema.primaryKeys[table] && !uniques.includes(schema.primaryKeys[table]!))
      uniques.push(schema.primaryKeys[table]!)
    schema.uniques[table] = uniques.sort()
  }
  return schema
}

async function pgSchema(): Promise<Schema> {
  const { pg } = await createPgliteD1()
  const schema: Schema = { tables: {}, primaryKeys: {}, uniques: {}, indexes: {} }
  const columns = await pg.query<{ table_name: string, column_name: string, is_nullable: string, column_default: string | null }>(
    `SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
  )
  for (const c of columns.rows) {
    if (IGNORED_TABLES.has(c.table_name))
      continue
    ;(schema.tables[c.table_name] ??= []).push({ name: c.column_name, notNull: c.is_nullable === 'NO', hasDefault: c.column_default !== null })
  }
  // 索引：pg_index 给出列序、唯一、谓词、是否主键 / 约束支撑的索引
  const indexes = await pg.query<{ table: string, index: string, columns: string, unique: boolean, partial: boolean, primary: boolean, constraint: boolean }>(
    `SELECT t.relname AS table, i.relname AS index,
            (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
               FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum) AS columns,
            ix.indisunique AS unique, ix.indpred IS NOT NULL AS partial, ix.indisprimary AS primary,
            EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid) AS constraint
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'`,
  )
  for (const table of Object.keys(schema.tables))
    schema.uniques[table] = []
  for (const r of indexes.rows) {
    if (IGNORED_TABLES.has(r.table))
      continue
    if (r.primary)
      schema.primaryKeys[r.table] = r.columns
    if (r.constraint)
      schema.uniques[r.table]!.push(r.columns)
    else
      schema.indexes[r.index] = { table: r.table, columns: r.columns, unique: !!r.unique, partial: !!r.partial }
  }
  for (const table of Object.keys(schema.uniques))
    schema.uniques[table]!.sort()
  for (const table of Object.keys(schema.tables))
    schema.primaryKeys[table] ??= ''
  return schema
}

describe('schema parity: migrations/ vs migrations-pg/', () => {
  it('tables, columns, keys and indexes match', async () => {
    const [lite, pg] = [sqliteSchema(), await pgSchema()]
    expect(Object.keys(pg.tables).sort()).toEqual(Object.keys(lite.tables).sort())
    for (const table of Object.keys(lite.tables))
      expect({ table, columns: pg.tables[table] }).toEqual({ table, columns: lite.tables[table] })
    expect(pg.primaryKeys).toEqual(lite.primaryKeys)
    expect(pg.uniques).toEqual(lite.uniques)
    expect(pg.indexes).toEqual(lite.indexes)
  }, 60_000)

  it('both sides record the same migration names', async () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
    const names = (dir: string) => readdirSync(join(root, dir)).filter(f => f.endsWith('.sql')).sort()
    expect(names('migrations-pg')).toEqual(names('migrations'))
  })
})
