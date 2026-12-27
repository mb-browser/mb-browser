import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'
import { PG_RESULT_PARSERS } from '../adapters/pg-d1.js'
import { applyPgMigrations } from '../adapters/pg-migrate.js'
import { pgliteExecutor, readPgMigrations } from './pglite-d1.js'

/**
 * ADR-025 P4：0027 把 cloudflare_accounts 换成 storage_targets。用迁移前的真实结构灌数据，
 * 再跑 0027，确认已有部署的配置被正确换算（两种方言各跑一遍）。
 */
const SQLITE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../migrations')
const TARGET = '0027_storage_targets.sql'

const SEED = [
  `INSERT INTO cloudflare_accounts (id, name, account_id, r2_bucket, r2_endpoint, r2_prefix, access_key_id, secret_access_key, is_default, use_worker_proxy, status, created_at, updated_at)
   VALUES ('prod', 'Prod R2', 'abc123', 'mb-prod', NULL, 'team/', 'enc:ak', 'enc:sk', 0, 0, 'active', '2026-01-01', '2026-01-02')`,
  `INSERT INTO cloudflare_accounts (id, name, account_id, r2_bucket, r2_endpoint, r2_prefix, access_key_id, secret_access_key, is_default, use_worker_proxy, status, created_at, updated_at)
   VALUES ('custom', 'Custom endpoint', 'ignored', 'b2', 'https://s3.example.test', 'browsers/', '', '', 0, 1, 'disabled', '2026-01-01', '2026-01-01')`,
  `INSERT INTO browsers (id, name, r2_prefix, created_at, updated_at) VALUES ('b1', 'b1', 'browsers/b1/', '', '')`,
  `INSERT INTO app_settings (key, value, updated_at) VALUES ('d1_backup_last_at', '2026-12-01T03:00:00.000Z', ''), ('d1_backup_last_ok', '1', '')`,
]

const TARGETS_SQL = 'SELECT id, name, endpoint, region, bucket, prefix, access_key_id, secret_access_key, upload_mode, is_default, status FROM storage_targets ORDER BY id'
const EXPECTED_TARGETS = [
  { id: 'custom', name: 'Custom endpoint', endpoint: 'https://s3.example.test', region: 'auto', bucket: 'b2', prefix: 'browsers/', access_key_id: '', secret_access_key: '', upload_mode: 'proxy', is_default: 0, status: 'disabled' },
  { id: 'local-default', name: 'Local (server proxy)', endpoint: null, region: 'auto', bucket: 'mb-browsers', prefix: 'browsers/', access_key_id: '', secret_access_key: '', upload_mode: 'proxy', is_default: 1, status: 'active' },
  { id: 'prod', name: 'Prod R2', endpoint: 'https://abc123.r2.cloudflarestorage.com', region: 'auto', bucket: 'mb-prod', prefix: 'team/', access_key_id: 'enc:ak', secret_access_key: 'enc:sk', upload_mode: 'direct', is_default: 0, status: 'active' },
]

describe('migration 0027 storage_targets', () => {
  it('converts existing accounts, browser prefixes and backup keys on SQLite', () => {
    const db = new DatabaseSync(':memory:')
    const files = readdirSync(SQLITE_DIR).filter(f => f.endsWith('.sql')).sort()
    for (const f of files.filter(f => f < TARGET))
      db.exec(readFileSync(join(SQLITE_DIR, f), 'utf8'))
    for (const sql of SEED)
      db.exec(sql)
    db.exec(readFileSync(join(SQLITE_DIR, TARGET), 'utf8'))

    expect(db.prepare(TARGETS_SQL).all().map(r => ({ ...r }))).toEqual(EXPECTED_TARGETS)
    expect({ ...db.prepare('SELECT storage_prefix FROM browsers WHERE id = ?').get('b1') }).toEqual({ storage_prefix: 'browsers/b1/' })
    expect(db.prepare(`SELECT key FROM app_settings WHERE key LIKE '%backup_last%' ORDER BY key`).all().map(r => r.key)).toEqual(['db_backup_last_at', 'db_backup_last_ok'])
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'cloudflare_accounts'`).get()).toBeUndefined()
    db.close()
  })

  // 启动 PGlite（WASM）并跑完全部迁移，慢的 CI runner 上会超过默认 5s
  it('converts the same data on PostgreSQL', { timeout: 30_000 }, async () => {
    const pg = await PGlite.create({ parsers: PG_RESULT_PARSERS as Record<number, (v: string) => unknown> })
    try {
      const executor = pgliteExecutor(pg)
      const all = readPgMigrations()
      await applyPgMigrations(executor, all.filter(m => m.name < TARGET))
      for (const sql of SEED)
        await pg.exec(sql)
      await applyPgMigrations(executor, all.filter(m => m.name <= TARGET))

      expect((await pg.query(TARGETS_SQL)).rows).toEqual(EXPECTED_TARGETS)
      expect((await pg.query(`SELECT storage_prefix FROM browsers WHERE id = 'b1'`)).rows).toEqual([{ storage_prefix: 'browsers/b1/' }])
      expect((await pg.query<{ key: string }>(`SELECT key FROM app_settings WHERE key LIKE '%backup_last%' ORDER BY key`)).rows.map(r => r.key)).toEqual(['db_backup_last_at', 'db_backup_last_ok'])
      expect((await pg.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'cloudflare_accounts'`)).rows).toEqual([])
    }
    finally {
      await pg.close()
    }
  })
})
