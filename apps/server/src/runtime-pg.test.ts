import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadServerConfig, ServerConfigError } from './config.js'
import { runRestoreCommand } from './restore-command.js'
import { createServerRuntime, type ServerRuntime } from './runtime.js'
import { RestoreError } from './sqlite-restore.js'

// Desktop / CLI 发出的请求都带协议版本（client audience 必需）
const CLIENT_PROTOCOL = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) }

/**
 * ADR-025：PostgreSQL 驱动端到端——node-postgres 连接池经线协议连到 PGlite（进程内 WASM PostgreSQL），
 * 走真实的启动迁移、类型解析与 D1 适配。PGlite 只有一个底层连接，所以连接池设为 1，避免事务交叉。
 */
const MIGRATION_DIRS = {
  sqlite: fileURLToPath(new URL('../../api/migrations', import.meta.url)),
  postgres: fileURLToPath(new URL('../../api/migrations-pg', import.meta.url)),
}
const ADMIN_PASSWORD = 'Runtime-Pg-Pass-2026'

let pg: PGlite
let socket: PGLiteSocketServer
let url: string
let dataDir: string
let runtime: ServerRuntime

function pgConfig(extra: Record<string, string> = {}) {
  return loadServerConfig({
    JWT_SECRET: 'runtime-pg-jwt-secret-0123456789',
    CONFIG_ENCRYPTION_KEY: 'runtime-pg-config-key-0123456789',
    INITIAL_ADMIN_PASSWORD: ADMIN_PASSWORD,
    MB_DATA_DIR: dataDir,
    MB_DATABASE_URL: url,
    MB_DATABASE_POOL_MAX: '1',
    ...extra,
  })
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'mb-runtime-pg-'))
  pg = await PGlite.create()
  socket = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 0, maxConnections: 4 })
  await socket.start()
  const address = (socket as unknown as { server: { address: () => { port: number } } }).server.address()
  url = `postgres://postgres:postgres@127.0.0.1:${address.port}/postgres`
  runtime = await createServerRuntime(pgConfig(), MIGRATION_DIRS, () => {})
}, 60_000)

afterAll(async () => {
  await runtime?.close(1000)
  await socket?.stop()
  await pg?.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('server runtime on PostgreSQL', () => {
  it('applies migrations-pg on startup and is idempotent on restart', async () => {
    expect(runtime.sqlite).toBeNull()
    expect(runtime.migrations.applied.length).toBe(runtime.migrations.total)
    const again = await createServerRuntime(pgConfig(), MIGRATION_DIRS, () => {})
    try {
      expect(again.migrations.applied).toEqual([])
    }
    finally {
      await again.close(1000)
    }
  })

  it('serves login, writes and reads through the pg pool', async () => {
    const health = await runtime.fetch(new Request('http://mb.test/health'))
    expect(health.status).toBe(200)
    const login = await runtime.fetch(new Request('http://mb.test/api/auth/login', {
      method: 'POST',
      headers: { ...CLIENT_PROTOCOL, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD, audience: 'client', clientType: 'desktop', machineId: 'm1' }),
    }), '198.51.100.40')
    expect(login.status).toBe(200)
    const { data: { accessToken } } = await login.json() as { data: { accessToken: string } }
    const auth = { ...CLIENT_PROTOCOL, 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' }
    const created = await runtime.fetch(new Request('http://mb.test/api/browsers', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'pg-rt' }) }))
    expect(created.status).toBe(201)
    const list = await runtime.fetch(new Request('http://mb.test/api/browsers', { headers: auth }))
    const body = await list.json() as { data: { list?: Array<{ name: string }> } | Array<{ name: string }> }
    expect(JSON.stringify(body)).toContain('pg-rt')
  })

  it('returns numbers (not strings) for BIGINT columns', async () => {
    const row = await runtime.db.prepare('SELECT COUNT(*) AS n, 1 = 1 AS t FROM users').first<{ n: unknown, t: unknown }>()
    expect(row).toEqual({ n: 1, t: 1 })
  })

  it('reports the daily backup as externally managed instead of exporting tables', async () => {
    await runtime.runTask('daily')
    await runtime.background.drain(1000)
    const listed = await runtime.env.STORAGE.list({ prefix: 'backups/' })
    expect(listed.objects).toEqual([])
  })

  it('refuses the SQLite restore command', async () => {
    await expect(runRestoreCommand(pgConfig(), ['latest'], () => {})).rejects.toThrow(RestoreError)
  })
})

describe('database config', () => {
  it('picks the driver from MB_DATABASE_URL and validates it', () => {
    const base = { JWT_SECRET: 'x'.repeat(32), CONFIG_ENCRYPTION_KEY: 'y'.repeat(32), MB_DATA_DIR: '/tmp/mb-x' }
    expect(loadServerConfig(base).database.driver).toBe('sqlite')
    expect(loadServerConfig({ ...base, MB_DATABASE_URL: 'postgresql://u@h/db' }).database).toEqual({ driver: 'postgres', url: 'postgresql://u@h/db', poolMax: 10 })
    expect(() => loadServerConfig({ ...base, MB_DATABASE_URL: 'mysql://h/db' })).toThrow(ServerConfigError)
    expect(() => loadServerConfig({ ...base, MB_DATABASE_URL: 'postgres://h/db', MB_DATABASE_PATH: 'x.sqlite' })).toThrow(ServerConfigError)
  })
})
