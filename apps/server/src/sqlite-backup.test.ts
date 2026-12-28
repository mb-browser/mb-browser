import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadServerConfig, type ServerConfig } from './config.js'
import { acquireDataDirLock, DataDirInUseError, isDataDirLocked } from './data-dir-lock.js'
import { runRestoreCommand } from './restore-command.js'
import { createObjectStore, createServerRuntime, type ServerRuntime } from './runtime.js'
import { SQLITE_BACKUP_ROOT, type SqliteBackupManifest } from './sqlite-backup.js'
import { listSqliteBackups, restoreSqliteBackup } from './sqlite-restore.js'

const MIGRATION_DIRS = {
  sqlite: fileURLToPath(new URL('../../api/migrations', import.meta.url)),
  postgres: fileURLToPath(new URL('../../api/migrations-pg', import.meta.url)),
}
let dataDir: string
let config: ServerConfig
let runtime: ServerRuntime | null

async function start(): Promise<ServerRuntime> {
  runtime = await createServerRuntime(config, MIGRATION_DIRS, () => {})
  return runtime
}

async function stop(): Promise<void> {
  await runtime?.close(1000)
  runtime = null
}

function setting(rt: ServerRuntime, key: string): string | null {
  const row = rt.sqlite!.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'mb-backup-'))
  config = loadServerConfig({
    JWT_SECRET: 'backup-test-jwt-secret-0123456789',
    CONFIG_ENCRYPTION_KEY: 'backup-test-config-key-0123456789',
    MB_DATA_DIR: dataDir,
  })
  runtime = null
})

afterEach(async () => {
  await stop()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('sqlite snapshot backup', () => {
  it('daily task writes a scrubbed, verifiable snapshot and records status', async () => {
    const rt = await start()
    rt.sqlite!.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('drill_marker', 'v1', '2026-01-01')`).run()
    rt.sqlite!.prepare(`INSERT INTO rate_limit_buckets (bucket_key, window_started_at, count) VALUES ('ip:1', 0, 3)`).run()
    await rt.runTask('daily')

    const backups = await listSqliteBackups(rt.env.STORAGE)
    expect(backups).toHaveLength(1)
    const manifest = backups[0]!.manifest!
    expect(manifest).toMatchObject({ format: 'sqlite-snapshot', ok: true, file: 'mb-browser.sqlite.gz' })
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.clearedTables).toEqual(expect.arrayContaining(['sessions', 'refresh_tokens', 'rate_limit_buckets']))
    expect(manifest.tables).toContain('users')
    expect(manifest.tables).not.toContain('sessions')
    expect(manifest.lastMigration).toMatch(/\.sql$/)
    expect(setting(rt, 'db_backup_last_ok')).toBe('1')
    expect(setting(rt, 'db_backup_last_at')).toBe(manifest.createdAt)
    // 没有落到通用的 JSON 导出
    expect((await rt.env.STORAGE.list({ prefix: 'backups/d1/' })).objects).toHaveLength(0)
    expect(existsSync(join(dataDir, 'tmp')) ? (await import('node:fs')).readdirSync(join(dataDir, 'tmp')) : []).toEqual([])
  })

  it('failure leaves an ok:false manifest and no snapshot', async () => {
    const rt = await start()
    // 临时目录被一个同名文件占住，VACUUM INTO 写不进去
    writeFileSync(join(dataDir, 'tmp'), 'not a dir')
    await rt.runTask('daily')
    const [entry] = await listSqliteBackups(rt.env.STORAGE)
    expect(entry!.manifest).toMatchObject({ ok: false })
    expect(await rt.env.STORAGE.head(`${entry!.prefix}mb-browser.sqlite.gz`)).toBeNull()
    expect(setting(rt, 'db_backup_last_ok')).toBe('0')
  })

  it('prunes snapshots past the retention window only', async () => {
    const rt = await start()
    const store = rt.env.STORAGE
    await store.put(`${SQLITE_BACKUP_ROOT}2000-01-01T03-00-00-000Z/manifest.json`, '{}')
    await store.put(`${SQLITE_BACKUP_ROOT}manual-keep/manifest.json`, '{}')
    await rt.runTask('daily')
    expect(await store.head(`${SQLITE_BACKUP_ROOT}2000-01-01T03-00-00-000Z/manifest.json`)).toBeNull()
    expect(await store.head(`${SQLITE_BACKUP_ROOT}manual-keep/manifest.json`)).not.toBeNull()
  })
})

describe('restore drill', () => {
  it('backup → change → restore brings the data back and the server starts on it', async () => {
    let rt = await start()
    rt.sqlite!.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('drill_marker', 'v1', '2026-01-01')`).run()
    await rt.runTask('daily')
    rt.sqlite!.prepare(`UPDATE app_settings SET value = 'v2' WHERE key = 'drill_marker'`).run()
    await stop()

    const lines: string[] = []
    await runRestoreCommand(config, ['latest'], line => lines.push(line))
    expect(lines.join('\n')).toMatch(/previous database kept at .*pre-restore-/)
    expect(isDataDirLocked(config.lockPath)).toBe(false)

    rt = await start()
    expect(setting(rt, 'drill_marker')).toBe('v1')
    expect(rt.migrations.applied).toEqual([])
    expect(rt.sqlite!.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const health = await rt.fetch(new Request('http://mb.test/health'))
    expect((await health.json() as { checks: Record<string, boolean> }).checks).toMatchObject({ database: true, storage: true, migrations: true })
  })

  it('refuses while the server holds the data directory', async () => {
    const rt = await start()
    await rt.runTask('daily')
    await stop()
    // 持有数据目录锁即视为服务端在运行（文件锁对同进程的其它连接同样生效）
    const lock = acquireDataDirLock(config.lockPath)
    try {
      expect(isDataDirLocked(config.lockPath)).toBe(true)
      await expect(runRestoreCommand(config, [], () => {})).rejects.toThrow(/server is running \(pid \d+ on /)
      expect(() => acquireDataDirLock(config.lockPath)).toThrow(DataDirInUseError)
    }
    finally {
      lock.release()
    }
    expect(isDataDirLocked(config.lockPath)).toBe(false)
  })

  it('rejects a corrupted snapshot without touching the current database', async () => {
    const rt = await start()
    await rt.runTask('daily')
    await stop()
    const store = createObjectStore(config)
    const [entry] = await listSqliteBackups(store)
    const manifest = entry!.manifest!
    await store.put(`${entry!.prefix}manifest.json`, JSON.stringify({ ...manifest, sha256: '0'.repeat(64) } satisfies SqliteBackupManifest))
    await expect(restoreSqliteBackup({ store, databasePath: config.databasePath })).rejects.toThrow(/checksum mismatch/)
    // 经命令恢复失败时同样要放开数据目录锁，否则服务端起不来
    await expect(runRestoreCommand(config, ['latest'], () => {})).rejects.toThrow(/checksum mismatch/)
    expect(isDataDirLocked(config.lockPath)).toBe(false)
    const db = new DatabaseSync(config.databasePath)
    expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
    db.close()
    expect((await import('node:fs')).readdirSync(dataDir).filter(n => n.includes('.restore-') || n.includes('pre-restore'))).toEqual([])
  })

  it('latest skips failed backups', async () => {
    const store = createObjectStore(config)
    await store.put(`${SQLITE_BACKUP_ROOT}2026-01-02T03-00-00-000Z/manifest.json`, JSON.stringify({ format: 'sqlite-snapshot', version: 1, createdAt: 'x', ok: false, error: 'disk full' }))
    await expect(restoreSqliteBackup({ store, databasePath: config.databasePath })).rejects.toThrow(/no successful backup/)
    await expect(restoreSqliteBackup({ store, databasePath: config.databasePath, prefix: `${SQLITE_BACKUP_ROOT}2026-01-02T03-00-00-000Z` })).rejects.toThrow(/disk full/)
  })
})

describe('data dir lock across processes', () => {
  it('a second process cannot take the lock; it frees when the holder dies', async () => {
    const { spawn } = await import('node:child_process')
    const lockPath = join(dataDir, 'server.lock')
    const script = `
      const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync(${JSON.stringify(lockPath)})
      db.exec('PRAGMA busy_timeout = 0'); db.exec('PRAGMA locking_mode = EXCLUSIVE')
      db.exec('BEGIN EXCLUSIVE'); db.exec('CREATE TABLE IF NOT EXISTS t(x)'); db.exec('COMMIT')
      console.log('locked'); setInterval(() => {}, 1000)`
    const holder = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>(resolve => holder.stdout!.once('data', () => resolve()))
    try {
      expect(isDataDirLocked(lockPath)).toBe(true)
      expect(() => acquireDataDirLock(lockPath)).toThrow(DataDirInUseError)
    }
    finally {
      // 模拟崩溃：SIGKILL 不给进程任何清理机会，锁由内核释放
      holder.kill('SIGKILL')
      await new Promise(r => holder.once('exit', r))
    }
    expect(isDataDirLocked(lockPath)).toBe(false)
    acquireDataDirLock(lockPath).release()
  })
})
