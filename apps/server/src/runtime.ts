import { app, runScheduledTask, type ScheduledTask } from '@mb-browser/api/app'
import { createBackgroundTracker, type BackgroundTracker } from './background.js'
import { limitRequestBody, payloadTooLarge } from './body-limit.js'
import { resolvePeerIp } from './client-ip.js'
import type { ServerConfig } from './config.js'
import { readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { DatabaseBackup } from '@mb-browser/api/backup-kit'
import type { ObjectStore } from '@mb-browser/api/object-store'
import { applyPgMigrations, openPgD1 } from '@mb-browser/api/pg-kit'
import { createFsObjectStore, type FsObjectStore } from './fs-object-store.js'
import { applySqliteMigrations, type MigrationResult } from './migrate.js'
import { createPgPoolExecutor } from './pg-executor.js'
import { sqliteSnapshotBackup } from './sqlite-backup.js'
import { openSqliteD1 } from './sqlite-d1.js'

/**
 * ADR-025：把 API 应用装配到 Node 资源上（SQLite + 本地目录），与 HTTP 监听解耦，
 * 便于测试直接调用 `fetch`。
 */

/** 对象存储适配器的唯一装配点（服务端运行与 restore 命令共用）。 */
export function createObjectStore(config: ServerConfig): FsObjectStore {
  return createFsObjectStore(config.storageDir)
}
/** 两种驱动的迁移目录（同名成对，见 apps/api/migrations/README.md）。 */
export interface MigrationDirs {
  sqlite: string
  postgres: string
}

/**
 * PostgreSQL 的备份交给数据库自身的工具（pg_dump / 托管快照 / PITR），不在进程内做：
 * 明确返回失败原因，而不是回退到按表导出（那套依赖 SQLite rowid）。
 */
export const externalPgBackup: DatabaseBackup = {
  managedExternally: true,
  run: async () => ({
    ok: false,
    prefix: '',
    tables: [],
    rowCounts: {},
    error: 'PostgreSQL backups are managed outside the server (pg_dump, provider snapshots or PITR); see docs/deployment.md',
  }),
  prune: async () => ({ deleted: 0 }),
}

interface OpenedDatabase {
  db: D1Database
  backup: DatabaseBackup
  migrations: MigrationResult
  sqlite: DatabaseSync | null
  close: () => Promise<void>
}

async function openDatabase(config: ServerConfig, dirs: MigrationDirs, storage: ObjectStore): Promise<OpenedDatabase> {
  if (config.database.driver === 'postgres') {
    const executor = createPgPoolExecutor(config.database.url, { max: config.database.poolMax })
    try {
      const files = readdirSync(dirs.postgres).filter(name => name.endsWith('.sql'))
      const migrations = await applyPgMigrations(executor, files.map(name => ({ name, sql: readFileSync(join(dirs.postgres, name), 'utf8') })))
      return { db: openPgD1(executor), backup: externalPgBackup, migrations, sqlite: null, close: () => executor.end() }
    }
    catch (err) {
      await executor.end().catch(() => {})
      throw err
    }
  }
  const db = openSqliteD1(config.database.path)
  try {
    const migrations = applySqliteMigrations(db.sqlite, dirs.sqlite)
    const backup = sqliteSnapshotBackup({ databasePath: config.database.path, store: storage, tmpDir: join(config.dataDir, 'tmp') })
    return { db, backup, migrations, sqlite: db.sqlite, close: async () => db.close() }
  }
  catch (err) {
    db.close()
    throw err
  }
}

export interface ServerRuntime {
  env: Env
  db: D1Database
  /** SQLite 驱动时的底层连接（测试 / 诊断用）；PostgreSQL 时为 null。 */
  sqlite: DatabaseSync | null
  background: BackgroundTracker
  migrations: MigrationResult
  /** socketAddress：TCP 对端地址；由 HTTP 层传入。 */
  fetch: (request: Request, socketAddress?: string) => Promise<Response>
  runTask: (task: ScheduledTask) => Promise<void>
  close: (timeoutMs: number) => Promise<boolean>
}

export async function createServerRuntime(config: ServerConfig, dirs: MigrationDirs, log: (level: 'info' | 'error', msg: string, extra?: unknown) => void): Promise<ServerRuntime> {
  // 端口装配：数据库是 D1 形状（SQLite 直连或 PostgreSQL 适配器），对象存储走 ObjectStore 端口，
  // 日备按驱动选实现（SQLite 整库快照 / PostgreSQL 外部工具）
  const storage = createObjectStore(config)
  const { db, backup, migrations, sqlite, close } = await openDatabase(config, dirs, storage)
  const env = {
    ...config.vars,
    DB: db,
    STORAGE: storage,
    DB_BACKUP: backup,
    RUNTIME: 'node',
    STORAGE_LOCAL: true,
  } as unknown as Env
  const background = createBackgroundTracker(err => log('error', 'background task failed', err))
  // 清理上次运行留下的旧正文（Windows 上当时仍被读、删不掉的那些）
  background.waitUntil(storage.sweep())

  return {
    env,
    db,
    sqlite,
    background,
    migrations,
    async fetch(request, socketAddress) {
      const limited = limitRequestBody(request, config.maxUploadBytes)
      if (limited instanceof Response)
        return limited
      const clientIp = resolvePeerIp(socketAddress, request.headers.get('X-Forwarded-For'), config.trustProxyHops, config.trustedProxies)
      const response = await app.fetch(limited.request, { ...env, CLIENT_IP: clientIp }, background as unknown as ExecutionContext)
      return limited.exceeded() ? payloadTooLarge(limited.limit) : response
    },
    async runTask(task) {
      await runScheduledTask(task, env, background)
    },
    async close(timeoutMs) {
      const drained = await background.drain(timeoutMs)
      await close()
      return drained
    },
  }
}
