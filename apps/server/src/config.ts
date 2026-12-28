import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { DEFAULT_MAX_UPLOAD_BYTES } from './body-limit.js'
import { DEFAULT_TRUSTED_PROXIES, parseTrustedProxies, type TrustedProxies, TrustedProxiesError } from './client-ip.js'

/** Node 默认 300 秒会掐断慢速上行的大包上传；默认放宽到 1 小时。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60 * 60 * 1000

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
  /** 只有来自这些地址的连接才采信 X-Forwarded-For（MB_TRUSTED_PROXIES，默认本机与内网）。 */
  trustedProxies: TrustedProxies
  /** 是否在进程内跑计划任务（多副本时只让一个副本开）。 */
  scheduler: boolean
  /** 上传类请求（同步 / 扩展 / 诊断包）的正文上限，见 body-limit.ts。 */
  maxUploadBytes: number
  /** 单个请求的处理时限（毫秒，0 = 不限）；大包经 proxy 上传时需要足够长。 */
  requestTimeoutMs: number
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

/** 回环地址字面量或 localhost；其他主机名可能解析到外网地址，不放行。 */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (bare === 'localhost')
    return true
  if (isIP(bare) === 4)
    return bare.startsWith('127.')
  return bare === '::1'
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

function trustedProxiesVar(env: RawEnv): TrustedProxies {
  const raw = env.MB_TRUSTED_PROXIES?.trim()
  const entries = raw ? raw.split(',').map(part => part.trim()).filter(Boolean) : DEFAULT_TRUSTED_PROXIES
  try {
    return parseTrustedProxies(entries)
  }
  catch (err) {
    if (err instanceof TrustedProxiesError)
      throw new ServerConfigError(err.message)
    throw err
  }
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
  const local = vars.ENVIRONMENT === 'local'
  // 生产必须显式配置签名密钥：缺失时启动即失败，而不是每个请求 503
  if (!local) {
    const missing = ['JWT_SECRET', 'CONFIG_ENCRYPTION_KEY'].filter(name => !vars[name])
    if (missing.length > 0)
      throw new ServerConfigError(`missing required environment variables: ${missing.join(', ')}`)
  }
  // local 模式会回退到仓库里公开的开发密钥与默认管理员口令：只允许监听本机回环地址
  const host = env.MB_HOST?.trim() || (local ? '127.0.0.1' : '0.0.0.0')
  if (local && !isLoopbackHost(host))
    throw new ServerConfigError(`ENVIRONMENT=local uses public development secrets and may only listen on a loopback address, got MB_HOST=${JSON.stringify(host)}`)
  const databasePath = resolve(dataDir, env.MB_DATABASE_PATH?.trim() || 'mb-browser.sqlite')
  return {
    host,
    port: intVar(env, 'MB_PORT', intVar(env, 'PORT', 8787, 1), 1),
    dataDir,
    database: databaseVar(env, databasePath),
    databasePath,
    storageDir: resolve(dataDir, env.MB_STORAGE_DIR?.trim() || 'storage'),
    lockPath: resolve(dataDir, 'server.lock'),
    trustProxyHops: trustProxyVar(env),
    trustedProxies: trustedProxiesVar(env),
    scheduler: boolVar(env, 'MB_SCHEDULER', true),
    maxUploadBytes: intVar(env, 'MB_MAX_UPLOAD_BYTES', DEFAULT_MAX_UPLOAD_BYTES, 1),
    requestTimeoutMs: intVar(env, 'MB_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, 0),
    shutdownTimeoutMs: intVar(env, 'MB_SHUTDOWN_TIMEOUT_MS', 25_000, 0),
    vars,
  }
}
