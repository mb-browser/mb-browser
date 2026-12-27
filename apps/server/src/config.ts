import { resolve } from 'node:path'

/**
 * ADR-025：自建服务端配置，全部来自环境变量（Docker / systemd 友好）。
 * 业务密钥按原名透传给 API（JWT_SECRET 等），服务端自身的参数统一用 MB_ 前缀。
 */

/** 原样透传进 API Env 的变量名（API 侧语义见 apps/api/src/lib/env.ts）。 */
export const PASSTHROUGH_VARS = [
  'ENVIRONMENT',
  'JWT_SECRET',
  'CONFIG_ENCRYPTION_KEY',
  'INITIAL_ADMIN_PASSWORD',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'ADMIN_ORIGIN',
  'ALERT_WEBHOOK_URL',
  'ERROR_RATE_ALERT_THRESHOLD',
  'LOG_PERSIST_LEVELS',
  'EXTENSION_POLICY',
  'EXTENSION_ALLOWLIST',
  'LICENSE_KEY_PEPPER',
  'LICENSE_SIGNING_PRIVATE_KEY',
  'LICENSE_KEK',
] as const

/** worker-configuration.d.ts 会收窄 NodeJS.ProcessEnv 的类型，这里用宽类型。 */
export type RawEnv = Record<string, string | undefined>

/** sqlite：数据目录里的单文件库（默认）；postgres：MB_DATABASE_URL 指向的外部库。 */
export type DatabaseConfig =
  | { driver: 'sqlite', path: string }
  | { driver: 'postgres', url: string, poolMax: number }

export interface ServerConfig {
  host: string
  port: number
  dataDir: string
  database: DatabaseConfig
  /** SQLite 库文件路径（restore / 快照备份用）；PostgreSQL 时仍给出默认值但不使用。 */
  databasePath: string
  storageDir: string
  /** 数据目录锁（单实例保证；restore 据此确认服务已停），见 data-dir-lock.ts。 */
  lockPath: string
  /** 信任的反向代理层数：0 = 直接取 socket 地址；n = 取 X-Forwarded-For 倒数第 n 项。 */
  trustProxyHops: number
  /** 是否在进程内跑计划任务（多副本时只让一个副本开）。 */
  scheduler: boolean
  /** 优雅退出时等待后台任务的上限。 */
  shutdownTimeoutMs: number
  vars: Record<string, string>
}

export class ServerConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServerConfigError'
  }
}

function intVar(env: RawEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name]?.trim()
  if (!raw)
    return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min)
    throw new ServerConfigError(`${name} must be an integer >= ${min}, got ${JSON.stringify(raw)}`)
  return value
}

function boolVar(env: RawEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw)
    return fallback
  if (['1', 'true', 'yes', 'on'].includes(raw))
    return true
  if (['0', 'false', 'no', 'off'].includes(raw))
    return false
  throw new ServerConfigError(`${name} must be a boolean, got ${JSON.stringify(raw)}`)
}

/** MB_TRUST_PROXY：true 视为 1 层；数字为层数；未设为 0。 */
function trustProxyVar(env: RawEnv): number {
  const raw = env.MB_TRUST_PROXY?.trim().toLowerCase()
  if (!raw || raw === 'false' || raw === '0' || raw === 'no' || raw === 'off')
    return 0
  if (raw === 'true' || raw === 'yes' || raw === 'on')
    return 1
  return intVar(env, 'MB_TRUST_PROXY', 0, 0)
}

/** MB_DATABASE_URL 设了即用 PostgreSQL；否则 SQLite。与 MB_DATABASE_PATH 同时设视为配置错误。 */
function databaseVar(env: RawEnv, databasePath: string): DatabaseConfig {
  const url = env.MB_DATABASE_URL?.trim()
  if (!url)
    return { driver: 'sqlite', path: databasePath }
  if (env.MB_DATABASE_PATH?.trim())
    throw new ServerConfigError('MB_DATABASE_URL and MB_DATABASE_PATH are mutually exclusive (PostgreSQL vs SQLite)')
  if (!/^postgres(ql)?:\/\//i.test(url))
    throw new ServerConfigError('MB_DATABASE_URL must be a postgres:// or postgresql:// URL')
  return { driver: 'postgres', url, poolMax: intVar(env, 'MB_DATABASE_POOL_MAX', 10, 1) }
}

export function loadServerConfig(env: RawEnv = process.env as RawEnv): ServerConfig {
  const dataDir = resolve(env.MB_DATA_DIR?.trim() || './data')
  const vars: Record<string, string> = {}
  for (const name of PASSTHROUGH_VARS) {
    const value = env[name]
    if (value !== undefined && value !== '')
      vars[name] = value
  }
  vars.ENVIRONMENT ??= 'production'
  // 生产必须显式配置签名密钥：缺失时启动即失败，而不是每个请求 503
  if (vars.ENVIRONMENT !== 'local') {
    const missing = ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'].filter(name => !vars[name])
    if (missing.length > 0)
      throw new ServerConfigError(`missing required environment variables: ${missing.join(', ')} (set ENVIRONMENT=local for development defaults)`)
  }
  const databasePath = resolve(dataDir, env.MB_DATABASE_PATH?.trim() || 'mb-browser.sqlite')
  return {
    host: env.MB_HOST?.trim() || '0.0.0.0',
    port: intVar(env, 'MB_PORT', intVar(env, 'PORT', 8787, 1), 1),
    dataDir,
    database: databaseVar(env, databasePath),
    databasePath,
    storageDir: resolve(dataDir, env.MB_STORAGE_DIR?.trim() || 'storage'),
    lockPath: resolve(dataDir, 'server.lock'),
    trustProxyHops: trustProxyVar(env),
    scheduler: boolVar(env, 'MB_SCHEDULER', true),
    shutdownTimeoutMs: intVar(env, 'MB_SHUTDOWN_TIMEOUT_MS', 25_000, 0),
    vars,
  }
}
