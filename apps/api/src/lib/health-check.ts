import type { HealthCheckItem, PublicHealthResponse, SetupStatusResponse } from '@mb-browser/shared'
import { SERVER_PRODUCT_ID } from '@mb-browser/shared'
import { getDefaultStorageTarget } from './storage-targets.js'
import { getDatabaseBackupStatus } from './database-backup.js'
import { isLocalDev } from './env.js'
import { readLicenseEnv } from './package-license-crypto.js'
import { INITIAL_ADMIN_PASSWORD_MIN_LENGTH, initialAdminPasswordState } from './seed.js'
import type { ObjectStore } from '../ports/object-store.js'

const API_VERSION = '0.3.0'
const HEALTH_PROBE_KEY = '__mb_browser_health_probe__'
/** Setup 新鲜度阈值；不纳入公开 /health，避免本地未备时 503。 */
const DB_BACKUP_FRESH_MS = 48 * 60 * 60 * 1000

async function checkDatabase(db: D1Database): Promise<HealthCheckItem> {
  try {
    await db.prepare('SELECT 1').first()
    return { id: 'database', label: 'Database', ok: true, messageCode: 'database_ok' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { id: 'database', label: 'Database', ok: false, messageCode: 'database_failed', message }
  }
}

async function checkMigrations(db: D1Database): Promise<HealthCheckItem> {
  try {
    // 探测最近一次结构性迁移（0027）建的表：表在即说明迁移已跑到这里
    await db.prepare('SELECT COUNT(*) AS n FROM storage_targets').first()
    return { id: 'migrations', label: 'Database migrations', ok: true, messageCode: 'migrations_ok' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { id: 'migrations', label: 'Database migrations', ok: false, messageCode: 'migrations_failed', message: `Run migrations: ${message}` }
  }
}

export async function checkAdminUser(db: D1Database, env: Env): Promise<HealthCheckItem> {
  try {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
    const count = row?.n ?? 0
    if (count > 0)
      return { id: 'admin_user', label: 'Admin user exists', ok: true, messageCode: 'admin_user_ok', messageParams: { count }, message: `${count} user(s)` }
    const passwordState = initialAdminPasswordState(env)
    // 口令过短时任何环境都不种子，单独报出，否则只会看到「请先登录一次」而永远登不上
    if (passwordState === 'too_short') {
      return {
        id: 'admin_user',
        label: 'Admin user exists',
        ok: false,
        messageCode: 'admin_user_initial_password_too_short',
        messageParams: { min: INITIAL_ADMIN_PASSWORD_MIN_LENGTH },
        message: `INITIAL_ADMIN_PASSWORD must be at least ${INITIAL_ADMIN_PASSWORD_MIN_LENGTH} characters; no admin was created`,
      }
    }
    // 生产只在配置了 INITIAL_ADMIN_PASSWORD 时才会种子管理员
    if (passwordState === 'missing' && !isLocalDev(env))
      return { id: 'admin_user', label: 'Admin user exists', ok: false, messageCode: 'admin_user_no_initial_password', message: 'No users yet; set INITIAL_ADMIN_PASSWORD secret, then sign in once as admin' }
    return { id: 'admin_user', label: 'Admin user exists', ok: false, messageCode: 'admin_user_missing', message: 'Login once to seed default admin' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { id: 'admin_user', label: 'Admin user exists', ok: false, messageCode: 'admin_user_failed', message }
  }
}

async function checkDefaultStorageTarget(db: D1Database): Promise<HealthCheckItem> {
  const base = { id: 'storage_default', label: 'Default storage target' }
  const target = await getDefaultStorageTarget(db)
  if (!target)
    return { ...base, ok: false, messageCode: 'storage_target_missing', message: 'Configure in Admin → Object storage' }
  if (target.status !== 'active')
    return { ...base, ok: false, messageCode: 'storage_target_inactive', messageParams: { name: target.name, status: target.status }, message: `Storage target "${target.name}" is ${target.status}` }
  return { ...base, ok: true, messageCode: 'storage_target_ok', messageParams: { name: target.name }, message: target.name }
}

/**
 * /health 不鉴权：同一个存储同一时刻只跑一次探测，并发请求共用结果，匿名请求不能把写入放大。
 * Worker 每个请求都会新建 STORAGE 包装，合并不了，所以探测 key 也按次唯一，并发探测互不删除对方的对象。
 */
const storageProbes = new WeakMap<ObjectStore, Promise<HealthCheckItem>>()

function checkStorage(store: ObjectStore): Promise<HealthCheckItem> {
  let probe = storageProbes.get(store)
  if (!probe) {
    probe = probeStorage(store).finally(() => storageProbes.delete(store))
    storageProbes.set(store, probe)
  }
  return probe
}

async function probeStorage(store: ObjectStore): Promise<HealthCheckItem> {
  const base = { id: 'storage', label: 'Object storage' }
  const key = `${HEALTH_PROBE_KEY}/${crypto.randomUUID()}`
  try {
    await store.put(key, 'ok', {
      httpMetadata: { contentType: 'text/plain' },
    })
    const obj = await store.get(key)
    // 读完正文再删：本地存储的 get 持有文件句柄，Windows 上句柄未关时删除会失败
    const body = obj ? new TextDecoder().decode(await obj.arrayBuffer()) : null
    await store.delete(key)
    if (body !== 'ok')
      return { ...base, ok: false, messageCode: 'storage_read_failed', message: 'Probe write succeeded but read failed' }
    return { ...base, ok: true, messageCode: 'storage_ok' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ...base, ok: false, messageCode: 'storage_failed', message }
  }
}

/**
 * 客户端上传通道。proxy 在 Node 入口是正常形态（服务端直接读写本地或自带存储）；
 * 在 Worker 上受 CPU 与请求体限制，大量上传前应改为 direct。
 */
async function checkUploadPath(env: Env): Promise<HealthCheckItem> {
  const base = { id: 'storage_upload', label: 'Client upload path' }
  const target = await getDefaultStorageTarget(env.DB)
  if (!target)
    return { ...base, ok: false, messageCode: 'storage_upload_no_target', message: 'No default storage target' }

  if (target.upload_mode === 'proxy') {
    if (env.RUNTIME === 'node')
      return { ...base, ok: true, messageCode: 'storage_upload_proxy_native', message: 'Uploads go through this server' }
    return {
      ...base,
      // 本地开发可接受；生产 Worker 上的默认目标若仍是中转，公开 /health 应为 degraded
      ok: false,
      messageCode: 'storage_upload_proxy_worker',
      message: 'Uploads go through the Worker — functional, but switch the default target to direct upload before high-volume production use',
    }
  }

  if (env.STORAGE_LOCAL)
    return { ...base, ok: false, messageCode: 'storage_upload_direct_unsupported', message: 'The default storage target uses direct upload, but this server stores objects in a local directory — switch it to proxy' }
  if (!target.endpoint)
    return { ...base, ok: false, messageCode: 'storage_upload_missing_endpoint', message: 'Set the S3 endpoint on the default storage target' }
  if (!target.access_key_id || !target.secret_access_key)
    return { ...base, ok: false, messageCode: 'storage_upload_missing_keys', message: 'Set the access key and secret on the default storage target' }
  if (!env.CONFIG_ENCRYPTION_KEY)
    return { ...base, ok: false, messageCode: 'storage_upload_no_encryption', message: 'CONFIG_ENCRYPTION_KEY is required to decrypt storage credentials' }
  return { ...base, ok: true, messageCode: 'storage_upload_direct', messageParams: { name: target.name }, message: `Presigned upload via "${target.name}"` }
}

export function checkJwtSecret(env: Env): HealthCheckItem {
  const secret = (env as unknown as { JWT_SECRET?: string }).JWT_SECRET
  const base = { id: 'jwt_secret', label: 'JWT_SECRET' }
  if (!secret) {
    if (isLocalDev(env))
      return { ...base, ok: true, messageCode: 'jwt_secret_dev_default', message: 'Local dev: using built-in dev secret' }
    return { ...base, ok: false, messageCode: 'jwt_secret_missing', message: 'JWT_SECRET not configured; auth endpoints return 503' }
  }
  if (secret.includes('change-me'))
    return { ...base, ok: isLocalDev(env), messageCode: 'jwt_secret_placeholder', message: 'Replace dev placeholder before production' }
  return { ...base, ok: true, messageCode: 'jwt_secret_ok' }
}

/** ADR-022 许可服务所需 secret；缺失时许可接口 fail-closed，这里提前暴露给 Setup。 */
export function checkLicenseSecrets(env: Env): HealthCheckItem {
  const licenseEnv = readLicenseEnv(env)
  const missing = (['LICENSE_KEK', 'LICENSE_SIGNING_PRIVATE_KEY', 'LICENSE_KEY_PEPPER'] as const)
    .filter(name => !licenseEnv[name])
  const base = { id: 'license_secrets', label: 'Package license secrets' }
  if (missing.length > 0)
    return { ...base, ok: false, messageCode: 'license_secrets_missing', messageParams: { names: missing.join(', ') }, message: `Missing: ${missing.join(', ')}` }
  return { ...base, ok: true, messageCode: 'license_secrets_ok' }
}

function checkEncryptionKey(key?: string): HealthCheckItem {
  if (!key)
    return { id: 'encryption_key', label: 'CONFIG_ENCRYPTION_KEY', ok: false, messageCode: 'encryption_key_missing', message: 'Required for encrypted storage credentials' }
  if (key.includes('change-me'))
    return { id: 'encryption_key', label: 'CONFIG_ENCRYPTION_KEY', ok: false, messageCode: 'encryption_key_placeholder', message: 'Replace dev placeholder before production' }
  return { id: 'encryption_key', label: 'CONFIG_ENCRYPTION_KEY', ok: true, messageCode: 'encryption_key_ok' }
}

async function checkDatabaseBackup(env: Env, nowMs: number = Date.now()): Promise<HealthCheckItem> {
  const base = { id: 'db_backup', label: 'Database backup freshness' }
  if (env.DB_BACKUP?.managedExternally)
    return { ...base, ok: true, messageCode: 'backup_external', message: 'Backups are managed outside this server (e.g. pg_dump / provider snapshots)' }
  const { lastAt, lastOk } = await getDatabaseBackupStatus(env.DB)
  if (!lastAt || lastOk !== true) {
    return {
      ...base,
      ok: false,
      messageCode: lastAt ? 'backup_failed' : 'backup_missing',
      messageParams: lastAt ? { at: lastAt } : undefined,
      message: lastAt
        ? 'Last backup failed or incomplete'
        : 'No backup recorded yet (wait for the daily task or Admin → Setup → Run backup now)',
    }
  }
  const atMs = Date.parse(lastAt)
  if (!Number.isFinite(atMs) || nowMs - atMs > DB_BACKUP_FRESH_MS)
    return { ...base, ok: false, messageCode: 'backup_stale', messageParams: { at: lastAt }, message: `Last backup older than 48h (${lastAt})` }
  return { ...base, ok: true, messageCode: 'backup_ok', messageParams: { at: lastAt }, message: lastAt }
}

export async function runSetupChecks(env: Env): Promise<HealthCheckItem[]> {
  const checks = await Promise.all([
    checkDatabase(env.DB),
    checkMigrations(env.DB),
    checkStorage(env.STORAGE),
    checkDefaultStorageTarget(env.DB),
    checkUploadPath(env),
    checkAdminUser(env.DB, env),
    checkEncryptionKey(env.CONFIG_ENCRYPTION_KEY),
    checkJwtSecret(env),
    checkLicenseSecrets(env),
  ])
  return checks
}

/**
 * 从未用过导出包功能的部署（三个许可 secret 一个都没配，也没有任何许可记录）
 * 不因缺许可密钥而降级；配了一部分或已有许可记录时，缺失才算问题。
 */
async function isPackageLicensingUnused(env: Env): Promise<boolean> {
  const licenseEnv = readLicenseEnv(env)
  if (licenseEnv.LICENSE_KEK || licenseEnv.LICENSE_SIGNING_PRIVATE_KEY || licenseEnv.LICENSE_KEY_PEPPER)
    return false
  try {
    return !(await env.DB.prepare('SELECT 1 FROM package_licenses LIMIT 1').first())
  }
  catch {
    return false
  }
}

/** 公开 /health 里可见的检查项：只有基础设施连通性，决定是否 503。 */
const PUBLIC_HEALTH_CHECK_IDS = ['database', 'storage', 'migrations']

export async function buildPublicHealth(env: Env): Promise<PublicHealthResponse> {
  // 不含 db_backup：本地从未备份时只影响 Setup，不把 /health 打成 503
  const setupChecks = await runSetupChecks(env)
  const critical = setupChecks.filter(c => PUBLIC_HEALTH_CHECK_IDS.includes(c.id))
  const allCriticalOk = critical.every(c => c.ok)
  const licensingUnused = await isPackageLicensingUnused(env)
  const anyFailed = setupChecks.some(c => !c.ok && !(c.id === 'license_secrets' && licensingUnused))

  let status: PublicHealthResponse['status'] = 'healthy'
  if (!allCriticalOk)
    status = 'unhealthy'
  else if (anyFailed)
    status = 'degraded'

  // 未鉴权的调用方只拿到总体状态与基础设施连通性；
  // 哪个密钥没配、有没有管理员，是给攻击者的侦察信息，留在需要管理员权限的 Setup 里
  const checks: Record<string, boolean> = {}
  for (const item of critical)
    checks[item.id] = item.ok

  return { product: SERVER_PRODUCT_ID, status, version: API_VERSION, checks }
}

export async function buildSetupStatus(env: Env): Promise<SetupStatusResponse> {
  const checks = await runSetupChecks(env)
  checks.push(await checkDatabaseBackup(env))
  const required = ['database', 'migrations', 'storage', 'storage_default', 'admin_user', 'jwt_secret']
  const ready = required.every(id => checks.find(c => c.id === id)?.ok)

  return {
    ready,
    version: API_VERSION,
    checks,
  }
}
