import { existsSync, mkdirSync } from 'node:fs'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { loadServerConfig, ServerConfigError } from './config.js'
import { acquireDataDirLock, DataDirInUseError } from './data-dir-lock.js'
import { ADMIN_MOUNT, createAdminStatic } from './admin-static.js'
import { ResetPasswordError, runResetPasswordCommand } from './reset-password-command.js'
import { runRestoreCommand } from './restore-command.js'
import { RestoreError } from './sqlite-restore.js'
import { createServerRuntime, type MigrationDirs } from './runtime.js'
import { startScheduler } from './scheduler.js'
import { gracefulShutdown } from './shutdown.js'

/**
 * ADR-025：自建部署的进程入口（首选形态）。
 * 启动顺序：读配置 → 打开 SQLite 并迁移 → 监听 HTTP → 启动计划任务；
 * SIGTERM / SIGINT 时停止接收新连接，等待后台任务后退出。
 * 子命令：`restore --list` / `restore [latest | <backup-prefix>]`（见 restore-command.ts）；
 * `reset-password <username>`（见 reset-password-command.ts）。
 */

function log(level: 'info' | 'error', msg: string, extra?: unknown): void {
  const line: Record<string, unknown> = { v: 2, ts: new Date().toISOString(), level, name: 'server', msg }
  if (extra instanceof Error)
    line.err = { name: extra.name, message: extra.message }
  else if (extra !== undefined)
    line.ctx = extra
  const out = JSON.stringify(line)
  if (level === 'error')
    console.error(out)
  else
    console.log(out)
}

/** 迁移目录：打包产物旁的 migrations/、migrations-pg/ → 工作区里的 apps/api 同名目录。 */
function resolveMigrationDirs(): MigrationDirs {
  const bundled = dirname(fileURLToPath(import.meta.url))
  const base = existsSync(join(bundled, 'migrations'))
    ? bundled
    : dirname(createRequire(import.meta.url).resolve('@mb-browser/api/package.json'))
  return { sqlite: join(base, 'migrations'), postgres: join(base, 'migrations-pg') }
}

function redactDatabaseUrl(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}${u.pathname}`
  }
  catch {
    return 'postgres://(unparsable)'
  }
}

/** Admin 静态目录：MB_ADMIN_DIR → 打包产物旁的 admin/；都没有则不托管（Admin 另行部署）。 */
function resolveAdminDir(): string | null {
  const explicit = process.env.MB_ADMIN_DIR?.trim()
  if (explicit)
    return existsSync(join(explicit, 'index.html')) ? explicit : null
  const bundled = join(dirname(fileURLToPath(import.meta.url)), 'admin')
  return existsSync(join(bundled, 'index.html')) ? bundled : null
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)
  const config = loadServerConfig()
  if (command === 'restore') {
    await runRestoreCommand(config, args, line => console.log(line))
    return
  }
  if (command === 'reset-password') {
    await runResetPasswordCommand(config, args, line => console.log(line))
    return
  }
  if (command !== undefined)
    throw new ServerConfigError(`unknown command: ${command} (supported: restore, reset-password)`)

  mkdirSync(config.dataDir, { recursive: true })
  // 锁随进程存活；进程退出（含崩溃）时内核释放
  const lock = acquireDataDirLock(config.lockPath)
  process.on('exit', () => lock.release())
  const runtime = await createServerRuntime(config, resolveMigrationDirs(), log)
  log('info', 'database ready', {
    driver: config.database.driver,
    // URL 可能含口令：只记主机与库名
    location: config.database.driver === 'sqlite' ? config.database.path : redactDatabaseUrl(config.database.url),
    appliedMigrations: runtime.migrations.applied,
    totalMigrations: runtime.migrations.total,
  })

  const adminDir = resolveAdminDir()
  if (process.env.MB_ADMIN_DIR?.trim() && !adminDir)
    log('error', 'MB_ADMIN_DIR has no index.html; Admin is not served', { dir: process.env.MB_ADMIN_DIR })
  const serveAdmin = adminDir ? createAdminStatic(adminDir) : null

  const server = serve({
    hostname: config.host,
    port: config.port,
    fetch: async (request, bindings) => (serveAdmin && await serveAdmin(request)) || runtime.fetch(request, bindings.incoming.socket.remoteAddress),
    // Node 默认 requestTimeout 300 秒：慢速上行的大包上传会被中途断开
    serverOptions: { requestTimeout: config.requestTimeoutMs },
  }, (info) => {
    log('info', 'listening', {
      address: info.address,
      port: info.port,
      storage: config.storageDir,
      trustProxyHops: config.trustProxyHops,
      environment: config.vars.ENVIRONMENT,
      admin: adminDir ? ADMIN_MOUNT : null,
    })
  })

  const scheduler = config.scheduler
    ? startScheduler(task => runtime.runTask(task), (task, err) => log('error', `scheduled task ${task} failed`, err))
    : null

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown)
      return
    shuttingDown = true
    log('info', 'shutting down', { signal })
    void gracefulShutdown({ server: server as Server, scheduler, runtime }, config.shutdownTimeoutMs).then((outcome) => {
      if (!outcome.requestsDrained)
        log('error', 'in-flight requests or scheduled tasks did not finish before the shutdown timeout; connections were closed')
      if (!outcome.backgroundDrained)
        log('error', 'background tasks did not finish before the shutdown timeout', { pending: runtime.background.pending })
      process.exit(0)
    })
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch((err: unknown) => {
  const known = err instanceof ServerConfigError || err instanceof DataDirInUseError || err instanceof RestoreError || err instanceof ResetPasswordError
  log('error', known ? (err as Error).message : 'server failed to start', err)
  process.exit(1)
})
