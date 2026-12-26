import type { HealthCheckItem, PublicHealthResponse, SetupStatusResponse } from '@mb-browser/shared'
import { getDefaultCloudflareAccount } from './cloudflare-accounts.js'
import { getD1BackupStatus } from './d1-backup.js'
import { isLocalDev, proxySharedSecret } from './env.js'
import { readLicenseEnv } from './package-license-crypto.js'
import { constantTimeEqual, PROXY_SECRET_HEADER } from './rate-limit.js'
import { INITIAL_ADMIN_PASSWORD_MIN_LENGTH, initialAdminPasswordState } from './seed.js'

const API_VERSION = '0.2.1'
const HEALTH_PROBE_KEY = '__mb_browser_health_probe__'
/** Setup 新鲜度阈值；不纳入公开 /health，避免本地未备时 503。 */
const D1_BACKUP_FRESH_MS = 48 * 60 * 60 * 1000

async function checkD1(db: D1Database): Promise<HealthCheckItem> {
  try {
    await db.prepare('SELECT 1').first()
    return { id: 'd1', label: 'D1 database', ok: true, messageCode: 'd1_ok' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { id: 'd1', label: 'D1 database', ok: false, messageCode: 'd1_failed', message }
  }
}

async function checkMigrations(db: D1Database): Promise<HealthCheckItem> {
  try {
    await db.prepare('SELECT COUNT(*) AS n FROM cloudflare_accounts').first()
    return { id: 'migrations', label: 'D1 migrations (cloudflare_accounts)', ok: true, messageCode: 'migrations_ok' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { id: 'migrations', label: 'D1 migrations (cloudflare_accounts)', ok: false, messageCode: 'migrations_failed', message: `Run migrations: ${message}` }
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

async function checkDefaultCfAccount(db: D1Database): Promise<HealthCheckItem> {
  const account = await getDefaultCloudflareAccount(db)
  if (!account)
    return { id: 'cf_default', label: 'Default Cloudflare account', ok: false, messageCode: 'cf_account_missing', message: 'Configure in Admin → Cloudflare' }
  if (account.status !== 'active')
    return { id: 'cf_default', label: 'Default Cloudflare account', ok: false, messageCode: 'cf_account_inactive', messageParams: { name: account.name, status: account.status }, message: `Account "${account.name}" is ${account.status}` }
  return {
    id: 'cf_default',
    label: 'Default Cloudflare account',
    ok: true,
    messageCode: 'cf_account_ok',
    messageParams: { name: account.name },
    message: account.name,
  }
}

async function checkR2Binding(bucket: R2Bucket): Promise<HealthCheckItem> {
  try {
    await bucket.put(HEALTH_PROBE_KEY, 'ok', {
      httpMetadata: { contentType: 'text/plain' },
    })
    const obj = await bucket.get(HEALTH_PROBE_KEY)
    await bucket.delete(HEALTH_PROBE_KEY)
    if (!obj)
      return { id: 'r2_binding', label: 'R2 binding (Worker)', ok: false, messageCode: 'r2_binding_read_failed', message: 'Probe write succeeded but read failed' }
    return { id: 'r2_binding', label: 'R2 binding (Worker)', ok: true, messageCode: 'r2_binding_ok' }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { id: 'r2_binding', label: 'R2 binding (Worker)', ok: false, messageCode: 'r2_binding_failed', message }
  }
}

async function checkR2DirectReady(db: D1Database, encryptionKey?: string): Promise<HealthCheckItem> {
  const account = await getDefaultCloudflareAccount(db)
  if (!account)
    return { id: 'r2_direct', label: 'Direct R2 upload ready', ok: false, messageCode: 'r2_direct_no_account', message: 'No default CF account' }

  if (account.use_worker_proxy === 1) {
    return {
      id: 'r2_direct',
      label: 'Direct R2 upload ready',
      // 本地开发可接受；生产 Default 若仍是 Worker proxy，公开 /health 应为 degraded
      ok: false,
      messageCode: 'r2_direct_worker_proxy',
      message: 'Using Worker proxy — functional, but add a Direct R2 default account before high-volume production uploads',
    }
  }

  if (!account.access_key_id || !account.secret_access_key) {
    return {
      id: 'r2_direct',
      label: 'Direct R2 upload ready',
      ok: false,
      messageCode: 'r2_direct_missing_keys',
      message: 'Set R2 access key + secret on default CF account',
    }
  }

  if (!encryptionKey) {
    return {
      id: 'r2_direct',
      label: 'Direct R2 upload ready',
      ok: false,
      messageCode: 'r2_direct_no_encryption',
      message: 'CONFIG_ENCRYPTION_KEY not configured',
    }
  }

  return {
    id: 'r2_direct',
    label: 'Direct R2 upload ready',
    ok: true,
    messageCode: 'r2_direct_ok',
    messageParams: { name: account.name },
    message: `Presigned upload via "${account.name}"`,
  }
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
    return { id: 'encryption_key', label: 'CONFIG_ENCRYPTION_KEY', ok: false, messageCode: 'encryption_key_missing', message: 'Required for encrypted R2 credentials' }
  if (key.includes('change-me'))
    return { id: 'encryption_key', label: 'CONFIG_ENCRYPTION_KEY', ok: false, messageCode: 'encryption_key_placeholder', message: 'Replace dev placeholder before production' }
  return { id: 'encryption_key', label: 'CONFIG_ENCRYPTION_KEY', ok: true, messageCode: 'encryption_key_ok' }
}

async function checkD1Backup(db: D1Database, nowMs: number = Date.now()): Promise<HealthCheckItem> {
  const { lastAt, lastOk } = await getD1BackupStatus(db)
  if (!lastAt || lastOk !== true) {
    return {
      id: 'd1_backup',
      label: 'D1 backup freshness',
      ok: false,
      messageCode: lastAt ? 'backup_failed' : 'backup_missing',
      messageParams: lastAt ? { at: lastAt } : undefined,
      message: lastAt
        ? 'Last backup failed or incomplete'
        : 'No backup recorded yet (run Cron or Admin → Setup → Run backup now)',
    }
  }
  const atMs = Date.parse(lastAt)
  if (!Number.isFinite(atMs) || nowMs - atMs > D1_BACKUP_FRESH_MS) {
    return {
      id: 'd1_backup',
      label: 'D1 backup freshness',
      ok: false,
      messageCode: 'backup_stale',
      messageParams: { at: lastAt },
      message: `Last backup older than 48h (${lastAt})`,
    }
  }
  return {
    id: 'd1_backup',
    label: 'D1 backup freshness',
    ok: true,
    messageCode: 'backup_ok',
    messageParams: { at: lastAt },
    message: lastAt,
  }
}

export async function runSetupChecks(env: Env): Promise<HealthCheckItem[]> {
  const checks = await Promise.all([
    checkD1(env.DB),
    checkMigrations(env.DB),
    checkR2Binding(env.BROWSERS_BUCKET),
    checkDefaultCfAccount(env.DB),
    checkR2DirectReady(env.DB, env.CONFIG_ENCRYPTION_KEY),
    checkAdminUser(env.DB, env),
    checkEncryptionKey(env.CONFIG_ENCRYPTION_KEY),
    checkJwtSecret(env),
    checkLicenseSecrets(env),
  ])
  return checks
}

/**
 * Admin 经 Pages 同源代理访问时，提示代理 secret 是否两端一致。
 * 只是提示：缺了它登录照常可用，只是所有经 Admin 登录的人可能共用一个限流桶。
 * 直连 Worker 的请求不适用，返回 null。
 */
export function checkProxySecret(
  env: Env,
  headers: { get: (name: string) => string | undefined },
): HealthCheckItem | null {
  // x-forwarded-host 由 Pages Function 写入；它只用来决定要不要显示这条提示，不参与任何鉴权
  if (!headers.get('x-forwarded-host'))
    return null
  const base = { id: 'proxy_secret', label: 'Admin proxy client IP (PROXY_SHARED_SECRET)' }
  const secret = proxySharedSecret(env)
  if (!secret)
    return { ...base, ok: false, messageCode: 'proxy_secret_worker_missing', message: 'PROXY_SHARED_SECRET is not set on the Worker; sign-ins through Admin may share one rate-limit bucket' }
  const presented = headers.get(PROXY_SECRET_HEADER)
  if (!presented || !constantTimeEqual(presented, secret))
    return { ...base, ok: false, messageCode: 'proxy_secret_pages_mismatch', message: 'PROXY_SHARED_SECRET on Pages is missing or differs from the Worker; redeploy Admin with the same value' }
  return { ...base, ok: true, messageCode: 'proxy_secret_ok' }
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
const PUBLIC_HEALTH_CHECK_IDS = ['d1', 'r2_binding', 'migrations']

export async function buildPublicHealth(env: Env): Promise<PublicHealthResponse> {
  // 不含 d1_backup：本地从未备份时只影响 Setup，不把 /health 打成 503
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

  return { status, version: API_VERSION, checks }
}

export async function buildSetupStatus(
  env: Env,
  headers?: { get: (name: string) => string | undefined },
): Promise<SetupStatusResponse> {
  const checks = await runSetupChecks(env)
  checks.push(await checkD1Backup(env.DB))
  const proxyCheck = headers ? checkProxySecret(env, headers) : null
  if (proxyCheck)
    checks.push(proxyCheck)
  const required = ['d1', 'migrations', 'r2_binding', 'cf_default', 'admin_user', 'jwt_secret']
  const ready = required.every(id => checks.find(c => c.id === id)?.ok)

  return {
    ready,
    version: API_VERSION,
    checks,
  }
}
