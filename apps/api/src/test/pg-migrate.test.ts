import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'
import { applyPgMigrations } from '../adapters/pg-migrate.js'
import { pgliteExecutor } from './pglite-d1.js'

const MIGRATIONS = [
  { name: '0001_a.sql', sql: 'CREATE TABLE a (id INTEGER)' },
  { name: '0002_b.sql', sql: 'INSERT INTO a VALUES (1)' },
]

describe('applyPgMigrations', () => {
  // 启动 PGlite（WASM）在全量并行跑或慢的 CI runner 上会超过默认 5s
  it('two instances starting together apply each migration once', { timeout: 30_000 }, async () => {
    const pg = await PGlite.create()
    try {
      // 两份都在动手前读到「什么都没做」，第二份必须在锁里看到第一份已完成并跳过
      const [first, second] = await Promise.all([
        applyPgMigrations(pgliteExecutor(pg), MIGRATIONS),
        applyPgMigrations(pgliteExecutor(pg), MIGRATIONS),
      ])
      expect([...first.applied, ...second.applied].sort()).toEqual(['0001_a.sql', '0002_b.sql'])
      expect((await pg.query('SELECT COUNT(*)::int AS n FROM a')).rows).toEqual([{ n: 1 }])
      expect((await pg.query('SELECT name FROM d1_migrations ORDER BY name')).rows).toEqual([{ name: '0001_a.sql' }, { name: '0002_b.sql' }])
    }
    finally {
      await pg.close()
    }
  })
})
