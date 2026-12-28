import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { applySqliteMigrations } from './migrate.js'
import { openSqliteD1 } from './sqlite-d1.js'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'mb-sqlite-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('sqlite D1 adapter', () => {
  it('implements first / all / run / raw with D1 result shapes', async () => {
    const db = openSqliteD1(':memory:')
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, flag INTEGER)')
    const ins = await db.prepare('INSERT INTO t (name, flag) VALUES (?, ?)').bind('a', true).run()
    expect(ins.meta.changes).toBe(1)
    expect(ins.meta.last_row_id).toBe(1)
    expect(await db.prepare('SELECT * FROM t WHERE id = ?').bind(1).first()).toEqual({ id: 1, name: 'a', flag: 1 })
    expect(await db.prepare('SELECT name FROM t').first('name')).toBe('a')
    expect(await db.prepare('SELECT * FROM t WHERE id = 9').first()).toBeNull()
    expect((await db.prepare('SELECT id FROM t').all()).results).toEqual([{ id: 1 }])
    expect(await db.prepare('SELECT id, name FROM t').raw()).toEqual([[1, 'a']])
    const ret = await db.prepare('UPDATE t SET name = ? RETURNING id').bind('b').run()
    expect(ret.results).toEqual([{ id: 1 }])
    expect(ret.meta.changes).toBe(1)
    db.close()
  })

  it('rejects undefined bindings like D1', async () => {
    const db = openSqliteD1(':memory:')
    await expect(db.prepare('SELECT ?').bind(undefined).first()).rejects.toThrow(/undefined/)
    db.close()
  })

  it('batch is atomic', async () => {
    const db = openSqliteD1(':memory:')
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    await expect(db.batch([
      db.prepare('INSERT INTO t (id) VALUES (1)'),
      db.prepare('INSERT INTO t (id) VALUES (1)'),
    ])).rejects.toThrow()
    expect((await db.prepare('SELECT COUNT(*) AS n FROM t').first<{ n: number }>())!.n).toBe(0)
    db.close()
  })

  it('a batch SQLite already rolled back keeps the original error', async () => {
    const db = openSqliteD1(':memory:')
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    // RAISE(ROLLBACK) 让 SQLite 自己结束事务，与 SQLITE_FULL 等错误的效果相同
    await db.exec(`CREATE TRIGGER t_guard BEFORE INSERT ON t WHEN NEW.id = 2 BEGIN SELECT RAISE(ROLLBACK, 'guard fired'); END`)
    await expect(db.batch([
      db.prepare('INSERT INTO t (id) VALUES (1)'),
      db.prepare('INSERT INTO t (id) VALUES (2)'),
    ])).rejects.toThrow(/guard fired/)
    expect((await db.prepare('SELECT COUNT(*) AS n FROM t').first<{ n: number }>())!.n).toBe(0)
    // 连接仍可用，下一个 batch 能正常开事务
    await db.batch([db.prepare('INSERT INTO t (id) VALUES (3)')])
    expect((await db.prepare('SELECT COUNT(*) AS n FROM t').first<{ n: number }>())!.n).toBe(1)
    db.close()
  })

  it('enforces foreign keys and uses WAL on files', async () => {
    const db = openSqliteD1(join(tempDir(), 'nested', 'db.sqlite'))
    expect(await db.prepare('PRAGMA journal_mode').first('journal_mode')).toBe('wal')
    expect(await db.prepare('PRAGMA foreign_keys').first('foreign_keys')).toBe(1)
    db.close()
  })
})

describe('sqlite migrations', () => {
  it('applies pending files once, in order, and records them in d1_migrations', () => {
    const dir = tempDir()
    writeFileSync(join(dir, '0001_a.sql'), 'CREATE TABLE a (id INTEGER);')
    writeFileSync(join(dir, '0002_b.sql'), 'INSERT INTO a VALUES (1);')
    const db = openSqliteD1(':memory:')
    expect(applySqliteMigrations(db.sqlite, dir).applied).toEqual(['0001_a.sql', '0002_b.sql'])
    expect(applySqliteMigrations(db.sqlite, dir).applied).toEqual([])
    writeFileSync(join(dir, '0003_bad.sql'), 'INSERT INTO a VALUES (2); INSERT INTO missing VALUES (1);')
    expect(() => applySqliteMigrations(db.sqlite, dir)).toThrow(/0003_bad\.sql/)
    // 失败的迁移整体回滚
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM a').get()).toEqual({ n: 1 })
    db.close()
  })

  it('a migration SQLite already rolled back reports its own error', () => {
    const dir = tempDir()
    writeFileSync(join(dir, '0001_a.sql'), `CREATE TABLE a (id INTEGER);
CREATE TRIGGER a_guard BEFORE INSERT ON a BEGIN SELECT RAISE(ROLLBACK, 'guard fired'); END;
INSERT INTO a VALUES (1);`)
    const db = openSqliteD1(':memory:')
    expect(() => applySqliteMigrations(db.sqlite, dir)).toThrow(/0001_a\.sql failed: .*guard fired/)
    expect(db.sqlite.isTransaction).toBe(false)
    db.close()
  })

  it('applies the real API migrations', () => {
    const db = openSqliteD1(':memory:')
    const result = applySqliteMigrations(db.sqlite, fileURLToPath(new URL('../../api/migrations', import.meta.url)))
    expect(result.applied.length).toBe(result.total)
    expect(result.total).toBeGreaterThan(20)
    db.close()
  })
})
