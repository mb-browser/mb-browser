import type {
  ApiErrorCode,
  PackageActivateInput,
  PackageActivateResponse,
  PackageLicenseActivationSummary,
  PackageLicenseCreateInput,
  PackageLicenseCreateResponse,
  PackageLicenseLaunchSummary,
  PackageLicenseSummary,
} from '@mb-browser/shared'
import {
  generateDek,
  generateLicenseKey,
  hashLicenseKey,
  prepareLaunchTokenSigner,
  readLicenseEnv,
  unwrapDekWithKek,
  wrapDekForMachine,
  wrapDekWithKek,
  type LaunchTokenSigner,
  type LicenseEnv,
} from './package-license-crypto.js'
import { apiLogger } from './logger.js'

/** ADR-022：许可领域逻辑；路由只做参数/权限/序列化。 */

export type PackageLicenseErrorStatus = 400 | 403 | 404 | 409 | 410 | 503

export class PackageLicenseError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: PackageLicenseErrorStatus,
    message: string,
    /** 只进日志，不返回给客户端。 */
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'PackageLicenseError'
  }
}

/** 许可密钥缺失或不可用是部署问题，返回 503 而不是未分类的 500。 */
function licenseServiceUnavailable(reason: string, cause?: unknown): PackageLicenseError {
  // 对外不透露缺的是哪一项；原因只进日志
  return new PackageLicenseError('server_misconfigured', 503, 'License service is not available', cause ?? new Error(reason))
}

interface LicenseRow {
  id: string
  package_id: string
  browser_id: string | null
  license_key_hash: string
  max_launches: number | null
  launch_count: number
  expires_at: string | null
  mode: 'strict' | 'lease'
  lease_seconds: number
  lease_launches: number
  bind_mode: 'single' | 'none'
  bound_machine_hash: string | null
  status: 'active' | 'revoked' | 'exhausted' | 'expired'
  wrapped_dek: string
  dek_nonce: string
  note: string | null
  created_by_user_id: string | null
  revoked_by_user_id: string | null
  revoked_at: string | null
  created_at: string
  updated_at: string
  activation_count?: number
  last_launch_at?: string | null
}

interface ActivationRow {
  id: string
  license_id: string
  machine_hash: string
  machine_label: string | null
  status: 'active' | 'revoked'
  first_seen_at: string
  last_seen_at: string
}

const REFUND_FAIL_EVENT = 'package.license.refund_fail'

const MAX_LICENSE_SECONDS = 30 * 24 * 60 * 60
const MAX_LEASE_LAUNCHES = 10_000

/** 许可服务必须完整配置；缺失时 fail-closed，不使用弱默认值。 */
function requireConfiguredEnv(env: ReturnType<typeof readLicenseEnv>): { pepper: string } {
  if (!env.LICENSE_KEY_PEPPER?.trim())
    throw licenseServiceUnavailable('LICENSE_KEY_PEPPER is not configured')
  if (!env.LICENSE_KEK?.trim())
    throw licenseServiceUnavailable('LICENSE_KEK is not configured')
  if (!env.LICENSE_SIGNING_PRIVATE_KEY?.trim())
    throw licenseServiceUnavailable('LICENSE_SIGNING_PRIVATE_KEY is not configured')
  return { pepper: env.LICENSE_KEY_PEPPER }
}

function nowIso(now: number): string {
  return new Date(now).toISOString()
}

function parseOptionalDate(value: string | null | undefined, label: string): string | null {
  if (value === undefined || value === null || value === '')
    return null
  if (typeof value !== 'string')
    throw new PackageLicenseError('invalid_body', 400, `${label} must be an ISO date string`)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms))
    throw new PackageLicenseError('invalid_body', 400, `${label} is not a valid ISO date`)
  return new Date(ms).toISOString()
}

function parseOptionalPositiveInt(value: number | null | undefined, label: string): number | null {
  if (value === undefined || value === null)
    return null
  if (!Number.isInteger(value) || value <= 0)
    throw new PackageLicenseError('invalid_body', 400, `${label} must be a positive integer or null`)
  return value
}

function normalizeCreateInput(input: PackageLicenseCreateInput, now: number): {
  packageId: string
  browserId: string
  maxLaunches: number | null
  expiresAt: string | null
  mode: 'strict' | 'lease'
  leaseSeconds: number
  leaseLaunches: number
  bindMode: 'single' | 'none'
  note: string | null
} {
  const packageId = typeof input.packageId === 'string' ? input.packageId.trim() : ''
  if (!packageId || packageId.length > 128)
    throw new PackageLicenseError('invalid_body', 400, 'packageId is required')

  const browserId = typeof input.browserId === 'string' ? input.browserId.trim() : ''
  if (!browserId)
    throw new PackageLicenseError('invalid_body', 400, 'browserId is required')

  const maxLaunches = parseOptionalPositiveInt(input.maxLaunches, 'maxLaunches')
  const expiresAt = parseOptionalDate(input.expiresAt, 'expiresAt')
  if (expiresAt && Date.parse(expiresAt) <= now)
    throw new PackageLicenseError('invalid_body', 400, 'expiresAt must be in the future')

  if (maxLaunches === null && expiresAt === null)
    throw new PackageLicenseError('invalid_body', 400, 'At least one of maxLaunches or expiresAt is required')

  const mode = input.mode === 'lease' ? 'lease' : 'strict'
  const leaseSecondsRaw = input.leaseSeconds ?? (mode === 'strict' ? 300 : 86_400)
  if (!Number.isInteger(leaseSecondsRaw) || leaseSecondsRaw < 60 || leaseSecondsRaw > MAX_LICENSE_SECONDS)
    throw new PackageLicenseError('invalid_body', 400, 'leaseSeconds is out of range')

  const leaseLaunchesRaw = mode === 'strict' ? 1 : (input.leaseLaunches ?? 1)
  if (!Number.isInteger(leaseLaunchesRaw) || leaseLaunchesRaw < 1 || leaseLaunchesRaw > MAX_LEASE_LAUNCHES)
    throw new PackageLicenseError('invalid_body', 400, 'leaseLaunches is out of range')

  const bindMode = input.bindMode === 'none' ? 'none' : 'single'
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) || null : null

  return {
    packageId,
    browserId,
    maxLaunches,
    expiresAt,
    mode,
    leaseSeconds: leaseSecondsRaw,
    leaseLaunches: leaseLaunchesRaw,
    bindMode,
    note,
  }
}

function effectiveStatus(row: LicenseRow, now: number): PackageLicenseSummary['status'] {
  if (row.status === 'active' && row.expires_at && Date.parse(row.expires_at) <= now)
    return 'expired'
  return row.status
}

export function rowToPackageLicenseSummary(row: LicenseRow, now = Date.now()): PackageLicenseSummary {
  const max = row.max_launches === null ? null : Number(row.max_launches)
  const count = Number(row.launch_count)
  return {
    id: row.id,
    packageId: row.package_id,
    browserId: row.browser_id,
    status: effectiveStatus(row, now),
    mode: row.mode,
    maxLaunches: max,
    launchCount: count,
    remainingLaunches: max === null ? null : Math.max(0, max - count),
    expiresAt: row.expires_at,
    leaseSeconds: Number(row.lease_seconds),
    leaseLaunches: Number(row.lease_launches),
    bindMode: row.bind_mode,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
    activationCount: Number(row.activation_count ?? 0),
    lastLaunchAt: row.last_launch_at ?? null,
  }
}

export async function createPackageLicense(input: {
  db: D1Database
  env: object
  actorUserId: string
  create: PackageLicenseCreateInput
  now?: number
}): Promise<PackageLicenseCreateResponse> {
  const now = input.now ?? Date.now()
  const normalized = normalizeCreateInput(input.create, now)
  const env = readLicenseEnv(input.env)
  const { pepper } = requireConfiguredEnv(env)

  const browser = await input.db.prepare('SELECT id FROM browsers WHERE id = ?')
    .bind(normalized.browserId)
    .first<{ id: string }>()
  if (!browser)
    throw new PackageLicenseError('browser_not_found', 404, 'Browser not found')

  const licenseKey = generateLicenseKey()
  const licenseKeyHash = await hashLicenseKey(licenseKey, pepper)
  const dek = generateDek()
  const wrapped = await wrapDekWithKek(env, dek).catch((error) => {
    throw licenseServiceUnavailable('LICENSE_KEK is not usable', error)
  })
  const id = crypto.randomUUID()
  const timestamp = nowIso(now)

  try {
    await input.db.prepare(
      `INSERT INTO package_licenses
        (id, package_id, browser_id, license_key_hash, max_launches, launch_count, expires_at,
         mode, lease_seconds, lease_launches, bind_mode, status, wrapped_dek, dek_nonce,
         note, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      normalized.packageId,
      normalized.browserId,
      licenseKeyHash,
      normalized.maxLaunches,
      normalized.expiresAt,
      normalized.mode,
      normalized.leaseSeconds,
      normalized.leaseLaunches,
      normalized.bindMode,
      wrapped.wrapped,
      wrapped.nonce,
      normalized.note,
      input.actorUserId,
      timestamp,
      timestamp,
    ).run()
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('UNIQUE'))
      throw new PackageLicenseError('package_license_invalid', 409, 'packageId already has a license')
    throw error
  }

  const row = await getLicenseRowById(input.db, id)
  if (!row)
    throw new PackageLicenseError('package_license_not_found', 404, 'License was not created')

  return {
    license: rowToPackageLicenseSummary(row, now),
    licenseKey,
    dek,
  }
}

async function getLicenseRowById(db: D1Database, id: string): Promise<LicenseRow | null> {
  return db.prepare(
    `SELECT l.*,
            (SELECT COUNT(*) FROM package_license_activations a
              WHERE a.license_id = l.id AND a.status = 'active') AS activation_count,
            (SELECT MAX(e.issued_at) FROM package_license_launches e
              WHERE e.license_id = l.id) AS last_launch_at
     FROM package_licenses l
     WHERE l.id = ?`,
  ).bind(id).first<LicenseRow>()
}

async function getLicenseRowByKeyHash(db: D1Database, hash: string): Promise<LicenseRow | null> {
  return db.prepare(
    `SELECT l.*,
            (SELECT COUNT(*) FROM package_license_activations a
              WHERE a.license_id = l.id AND a.status = 'active') AS activation_count,
            (SELECT MAX(e.issued_at) FROM package_license_launches e
              WHERE e.license_id = l.id) AS last_launch_at
     FROM package_licenses l
     WHERE l.license_key_hash = ?`,
  ).bind(hash).first<LicenseRow>()
}

export async function listPackageLicenses(input: {
  db: D1Database
  browserId?: string | null
  limit?: number
  now?: number
}): Promise<PackageLicenseSummary[]> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200)
  const now = input.now ?? Date.now()
  const browserId = input.browserId?.trim() || null
  const statement = browserId
    ? input.db.prepare(
        `SELECT l.*,
                (SELECT COUNT(*) FROM package_license_activations a
                  WHERE a.license_id = l.id AND a.status = 'active') AS activation_count,
                (SELECT MAX(e.issued_at) FROM package_license_launches e
                  WHERE e.license_id = l.id) AS last_launch_at
         FROM package_licenses l
         WHERE l.browser_id = ?
         ORDER BY l.created_at DESC
         LIMIT ?`,
      ).bind(browserId, limit)
    : input.db.prepare(
        `SELECT l.*,
                (SELECT COUNT(*) FROM package_license_activations a
                  WHERE a.license_id = l.id AND a.status = 'active') AS activation_count,
                (SELECT MAX(e.issued_at) FROM package_license_launches e
                  WHERE e.license_id = l.id) AS last_launch_at
         FROM package_licenses l
         ORDER BY l.created_at DESC
         LIMIT ?`,
      ).bind(limit)
  const { results } = await statement.all<LicenseRow>()
  return (results ?? []).map(row => rowToPackageLicenseSummary(row, now))
}

export async function getPackageLicense(input: {
  db: D1Database
  id: string
  now?: number
}): Promise<PackageLicenseSummary | null> {
  const row = await getLicenseRowById(input.db, input.id)
  return row ? rowToPackageLicenseSummary(row, input.now) : null
}

function ensureLicenseUsable(row: LicenseRow, now: number, packageId: string): void {
  if (row.package_id !== packageId)
    throw new PackageLicenseError('package_license_package_mismatch', 403, 'License does not match this package')
  if (row.status === 'revoked')
    throw new PackageLicenseError('package_license_revoked', 403, 'License has been revoked')
  if (row.status === 'expired' || (row.expires_at && Date.parse(row.expires_at) <= now))
    throw new PackageLicenseError('package_license_expired', 403, 'License has expired')
  if (row.max_launches !== null && Number(row.launch_count) >= Number(row.max_launches))
    throw new PackageLicenseError('package_license_exhausted', 409, 'License launch limit reached')
}

async function bindMachine(input: {
  db: D1Database
  row: LicenseRow
  machineHash: string
  legacyMachineHashes?: string[]
}): Promise<void> {
  if (input.row.bind_mode !== 'single')
    return
  if (input.row.bound_machine_hash) {
    if (input.row.bound_machine_hash === input.machineHash)
      return
    // 指纹算法迁移：绑定值是同一台机器按旧算法的指纹 → 改绑到新指纹。
    // 机器绑定本来就是客户端自报（ADR-022 设计边界），这里不引入新的信任假设。
    const previous = input.row.bound_machine_hash
    if (!input.legacyMachineHashes?.includes(previous))
      throw new PackageLicenseError('package_license_machine_mismatch', 403, 'License is bound to another machine')
    const timestamp = new Date().toISOString()
    const rebound = await input.db.prepare(
      `UPDATE package_licenses
       SET bound_machine_hash = ?, updated_at = ?
       WHERE id = ? AND bound_machine_hash = ?`,
    ).bind(input.machineHash, timestamp, input.row.id, previous).run()
    if (((rebound.meta as { changes?: number } | undefined)?.changes ?? 0) === 0)
      throw new PackageLicenseError('package_license_machine_mismatch', 403, 'License is bound to another machine')
    // 旧指纹的激活行不再代表一台在用的机器
    await input.db.prepare(
      `UPDATE package_license_activations SET status = 'revoked', last_seen_at = ?
       WHERE license_id = ? AND machine_hash = ? AND status = 'active'`,
    ).bind(timestamp, input.row.id, previous).run()
    input.row.bound_machine_hash = input.machineHash
    return
  }

  const result = await input.db.prepare(
    `UPDATE package_licenses
     SET bound_machine_hash = ?, updated_at = ?
     WHERE id = ? AND bound_machine_hash IS NULL`,
  ).bind(input.machineHash, new Date().toISOString(), input.row.id).run()
  const changes = (result.meta as { changes?: number } | undefined)?.changes ?? 0
  if (changes > 0) {
    input.row.bound_machine_hash = input.machineHash
    return
  }

  const current = await input.db.prepare('SELECT bound_machine_hash FROM package_licenses WHERE id = ?')
    .bind(input.row.id)
    .first<{ bound_machine_hash: string | null }>()
  if (current?.bound_machine_hash && current.bound_machine_hash !== input.machineHash)
    throw new PackageLicenseError('package_license_machine_mismatch', 403, 'License is bound to another machine')
}

async function upsertActivation(input: {
  db: D1Database
  licenseId: string
  machineHash: string
  machineLabel: string | null
  now: number
}): Promise<ActivationRow> {
  const timestamp = nowIso(input.now)
  await input.db.prepare(
    `INSERT INTO package_license_activations
      (id, license_id, machine_hash, machine_label, status, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)
     ON CONFLICT(license_id, machine_hash) DO UPDATE SET
       machine_label = COALESCE(excluded.machine_label, package_license_activations.machine_label),
       last_seen_at = excluded.last_seen_at,
       status = 'active'`,
  ).bind(
    crypto.randomUUID(),
    input.licenseId,
    input.machineHash,
    input.machineLabel,
    timestamp,
    timestamp,
  ).run()

  const row = await input.db.prepare(
    `SELECT * FROM package_license_activations WHERE license_id = ? AND machine_hash = ?`,
  ).bind(input.licenseId, input.machineHash).first<ActivationRow>()
  if (!row)
    throw new PackageLicenseError('package_license_invalid', 409, 'Failed to record activation')
  return row
}

function activateInputError(message: string): PackageLicenseError {
  return new PackageLicenseError('invalid_body', 400, message)
}

/** 旧指纹候选，最多 4 个，去重、去掉等于本次 machineHash 的项。 */
function parseLegacyMachineHashes(raw: unknown, machineHash: string): string[] {
  return Array.isArray(raw)
    ? raw
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => item.length > 0 && item.length <= 200 && item !== machineHash)
        .slice(0, 4)
    : []
}

function parseMachineLabel(raw: unknown): string | null {
  return typeof raw === 'string' ? raw.trim().slice(0, 200) || null : null
}

export async function activatePackageLicense(input: {
  db: D1Database
  env: object
  body: PackageActivateInput
  ip?: string | null
  userAgent?: string | null
  now?: number
}): Promise<PackageActivateResponse> {
  const now = input.now ?? Date.now()
  const body = input.body
  const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : ''
  const packageId = typeof body.packageId === 'string' ? body.packageId.trim() : ''
  const machineHash = typeof body.machineHash === 'string' ? body.machineHash.trim() : ''
  const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : ''
  if (!nonce || nonce.length > 200)
    throw activateInputError('nonce is required')
  if (!licenseKey || licenseKey.length > 200)
    throw activateInputError('licenseKey is required')
  if (!packageId || packageId.length > 128)
    throw activateInputError('packageId is required')
  if (!machineHash || machineHash.length > 200)
    throw activateInputError('machineHash is required')
  if (body.purpose !== undefined && body.purpose !== 'launch' && body.purpose !== 'recover')
    throw activateInputError('purpose must be "launch" or "recover"')

  const env = readLicenseEnv(input.env)
  const { pepper } = requireConfiguredEnv(env)
  const hash = await hashLicenseKey(licenseKey, pepper)
  const found = await getLicenseRowByKeyHash(input.db, hash)
  if (!found)
    throw new PackageLicenseError('package_license_invalid', 403, 'Invalid license key')
  let row: LicenseRow = found

  // 恢复专用授权。只发 DEK 用来回写崩溃残留的明文，不计数、不产生启动记录。
  if (body.purpose === 'recover') {
    return activatePackageRecovery({
      db: input.db,
      env,
      row,
      licenseKey,
      packageId,
      machineHash,
      nonce,
      legacyMachineHashes: parseLegacyMachineHashes(body.legacyMachineHashes, machineHash),
      machineLabel: parseMachineLabel(body.machineLabel),
      now,
    })
  }

  // 同一 nonce 的重复请求（客户端在响应丢失后重试）按原启动记录重新签发，不再扣次。
  // 必须在可用性检查之前：首个请求可能刚好用掉最后一次，重试不能因此被拒。
  const replayed = await replayLaunchByNonce({ db: input.db, env, row, licenseKey, packageId, machineHash, nonce, now })
  if (replayed)
    return replayed

  try {
    ensureLicenseUsable(row, now, packageId)
  }
  catch (error) {
    // 开头读到的许可行可能已过时——同 nonce 的首个请求刚扣完最后一次、随后签名失败退次，
    // 重放因记录被删而作罢。按最新状态再判一次，避免误报「次数已用完」
    const fresh = await getLicenseRowById(input.db, row.id)
    if (!fresh)
      throw error
    ensureLicenseUsable(fresh, now, packageId)
    row = fresh
  }

  // 一切只依赖服务端密钥的步骤先做。它们失败时客户端什么都拿不到，
  // 所以必须发生在绑定机器与扣次数之前，不能留下任何副作用。
  let sign: LaunchTokenSigner
  let dek: string
  try {
    sign = await prepareLaunchTokenSigner(env)
    dek = await unwrapDekWithKek(env, row.wrapped_dek)
  }
  catch (error) {
    throw licenseServiceUnavailable('license keys are not usable', error)
  }

  const legacyMachineHashes = parseLegacyMachineHashes(body.legacyMachineHashes, machineHash)
  await bindMachine({ db: input.db, row, machineHash, legacyMachineHashes })

  const machineLabel = parseMachineLabel(body.machineLabel)
  const activation = await upsertActivation({
    db: input.db,
    licenseId: row.id,
    machineHash,
    machineLabel,
    now,
  })

  const requested = row.mode === 'strict' ? 1 : Number(row.lease_launches)
  const availableOf = (license: LicenseRow) => license.max_launches === null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Number(license.max_launches) - Number(license.launch_count))
  let grants = Math.min(requested, availableOf(row))
  if (grants <= 0)
    throw new PackageLicenseError('package_license_exhausted', 409, 'License launch limit reached')
  const timestamp = nowIso(now)

  const licenseExpiresAt = row.expires_at
  const leaseExpiresMs = Math.min(
    now + Number(row.lease_seconds) * 1000,
    licenseExpiresAt ? Date.parse(licenseExpiresAt) : Number.POSITIVE_INFINITY,
  )
  const leaseExpiresAt = new Date(leaseExpiresMs).toISOString()
  const jti = crypto.randomUUID()
  // 扣次与启动记录在同一个事务里。先按「许可仍可用」的条件写启动记录，
  // 再以「本次的启动记录存在」为条件扣次——jti 每次请求唯一，两条语句要么都生效要么都不生效。
  const deduct = async (count: number) => {
    const [, deduction] = await input.db.batch<{
      launch_count: number
      max_launches: number | null
      status: 'active' | 'exhausted' | 'revoked' | 'expired'
    }>([
      // 同一 nonce 的并发重复请求撞上唯一索引时什么都不写，下面的扣次也随之不生效。
      // 只对 nonce 冲突 DO NOTHING；其他约束失败照常报错，不会被误报成「次数已用完」
      input.db.prepare(
        `INSERT INTO package_license_launches
          (id, license_id, activation_id, machine_hash, launches_granted, launch_count_after,
           issued_at, expires_at, ip, user_agent, request_nonce,
           max_launches_at_issue, license_expires_at_at_issue)
         SELECT ?, l.id, ?, ?, ?, l.launch_count + ?, ?, ?, ?, ?, ?, l.max_launches, ?
         FROM package_licenses l
         WHERE l.id = ?
           AND l.status = 'active'
           AND (l.max_launches IS NULL OR l.launch_count + ? <= l.max_launches)
           AND (l.expires_at IS NULL OR l.expires_at > ?)
         ON CONFLICT(license_id, request_nonce) WHERE request_nonce IS NOT NULL DO NOTHING`,
      ).bind(
        jti,
        activation.id,
        machineHash,
        count,
        count,
        timestamp,
        leaseExpiresAt,
        input.ip?.slice(0, 100) ?? null,
        input.userAgent?.slice(0, 500) ?? null,
        nonce,
        // 快照与原令牌的 licenseExpiresAt 取同一个值；次数上限与 RETURNING 同一事务内读取，天然一致
        licenseExpiresAt,
        row.id,
        count,
        timestamp,
      ),
      input.db.prepare(
        `UPDATE package_licenses
         SET launch_count = launch_count + ?,
             status = CASE
               WHEN max_launches IS NOT NULL AND launch_count + ? >= max_launches THEN 'exhausted'
               ELSE status
             END,
             updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM package_license_launches e WHERE e.id = ?)
         RETURNING launch_count, max_launches, status`,
      ).bind(count, count, timestamp, row.id, jti),
    ])
    return deduction?.results?.[0] ?? null
  }

  let updated = await deduct(grants)
  if (!updated) {
    // 与同一 nonce 的另一个请求并发，对方已经扣过 → 按对方的启动记录重新签发
    const concurrent = await replayLaunchByNonce({ db: input.db, env, row, licenseKey, packageId, machineHash, nonce, now })
    if (concurrent)
      return concurrent
    const latest = await getLicenseRowById(input.db, row.id)
    if (!latest)
      throw new PackageLicenseError('package_license_not_found', 404, 'License not found')
    // 并发下可能刚好被别处吊销/耗尽；用最新状态给出准确错误码。
    ensureLicenseUsable(latest, now, packageId)
    // lease 一次预扣 N 次，并发请求先扣掉一部分后，按最新余量少给一些再试一次（不会超发：条件仍在语句里）。
    // 余量没变也再试一次——同 nonce 的并发请求可能刚扣完又因签名失败退次，此时本请求的插入被跳过
    const retryGrants = Math.min(requested, availableOf(latest))
    if (retryGrants > 0) {
      grants = retryGrants
      updated = await deduct(grants)
    }
    if (!updated) {
      // 重试期间同 nonce 的请求恰好写入了启动记录：按它重放
      const late = await replayLaunchByNonce({ db: input.db, env, row, licenseKey, packageId, machineHash, nonce, now })
      if (late)
        return late
      throw new PackageLicenseError('package_license_exhausted', 409, 'License is no longer usable')
    }
  }

  const claims = {
    v: 1 as const,
    jti,
    licenseId: row.id,
    packageId: row.package_id,
    nonce,
    activationId: activation.id,
    machineHash,
    launchesGranted: grants,
    launchCountAfter: Number(updated.launch_count),
    maxLaunches: updated.max_launches === null ? null : Number(updated.max_launches),
    licenseExpiresAt,
    leaseExpiresAt,
    serverTime: timestamp,
  }

  try {
    const wrapped = await wrapDekForMachine({ dek, licenseKey, machineHash })
    const signature = await sign(claims)
    return {
      launch: { claims, signature },
      wrappedDek: wrapped.wrapped,
      dekNonce: wrapped.nonce,
      serverTime: timestamp,
    }
  }
  catch (error) {
    // 扣完之后才失败，客户端没有拿到 DEK——把这次扣减退回去
    await refundLaunch({ db: input.db, licenseId: row.id, jti, grants, now })
    throw error
  }
}

/**
 * activate 按 nonce 幂等。客户端每次启动请求生成随机 nonce，响应丢失后用同一个 nonce 重试；
 * 已有该 nonce 的启动记录时，按记录重新签发同一张令牌（同一 jti），不再扣次。
 * 只在原租约有效期内、同一台机器上重放；吊销的许可不重放。
 */
async function replayLaunchByNonce(input: {
  db: D1Database
  env: LicenseEnv
  row: LicenseRow
  licenseKey: string
  packageId: string
  machineHash: string
  nonce: string
  now: number
}): Promise<PackageActivateResponse | null> {
  const { row } = input
  const launch = await input.db.prepare(
    `SELECT id, activation_id, machine_hash, launches_granted, launch_count_after, issued_at, expires_at,
            max_launches_at_issue, license_expires_at_at_issue
     FROM package_license_launches
     WHERE license_id = ? AND request_nonce = ?`,
  ).bind(row.id, input.nonce).first<{
    id: string
    activation_id: string
    machine_hash: string
    launches_granted: number
    launch_count_after: number
    issued_at: string
    expires_at: string
    max_launches_at_issue: number | null
    license_expires_at_at_issue: string | null
  }>()
  if (!launch)
    return null
  const nonceReused = () => new PackageLicenseError(
    'package_license_nonce_reused',
    409,
    'This launch request can no longer be completed; request a new launch',
  )
  if (row.package_id !== input.packageId)
    throw new PackageLicenseError('package_license_package_mismatch', 403, 'License does not match this package')
  if (row.status === 'revoked')
    throw new PackageLicenseError('package_license_revoked', 403, 'License has been revoked')
  // nonce 只能由发起它的机器、在原租约内重放；其余一律视为非法复用
  if (launch.machine_hash !== input.machineHash || Date.parse(launch.expires_at) <= input.now)
    throw nonceReused()
  // 管理员在此期间重置了机器（解绑 / 吊销激活）：不再给被移除的机器重发令牌。
  // 绑定要重新读：调用方手里的 row 可能早于首个请求的绑定
  if (row.bind_mode === 'single') {
    const binding = await input.db.prepare('SELECT bound_machine_hash FROM package_licenses WHERE id = ?')
      .bind(row.id)
      .first<{ bound_machine_hash: string | null }>()
    if (binding?.bound_machine_hash !== input.machineHash)
      throw nonceReused()
  }
  const activation = await input.db.prepare('SELECT status FROM package_license_activations WHERE id = ?')
    .bind(launch.activation_id)
    .first<{ status: string }>()
  if (activation?.status !== 'active')
    throw nonceReused()

  let sign: LaunchTokenSigner
  let dek: string
  try {
    sign = await prepareLaunchTokenSigner(input.env)
    dek = await unwrapDekWithKek(input.env, row.wrapped_dek)
  }
  catch (error) {
    throw licenseServiceUnavailable('license keys are not usable', error)
  }

  const claims = {
    v: 1 as const,
    jti: launch.id,
    licenseId: row.id,
    packageId: row.package_id,
    nonce: input.nonce,
    activationId: launch.activation_id,
    machineHash: input.machineHash,
    launchesGranted: Number(launch.launches_granted),
    launchCountAfter: Number(launch.launch_count_after),
    // 签发当时的快照：管理员之后改了次数上限 / 到期时间，重放的令牌仍与原令牌一致
    maxLaunches: launch.max_launches_at_issue === null ? null : Number(launch.max_launches_at_issue),
    licenseExpiresAt: launch.license_expires_at_at_issue,
    leaseExpiresAt: launch.expires_at,
    serverTime: launch.issued_at,
  }
  // 重放失败不退次：首个请求可能已经把令牌交给了客户端
  const wrapped = await wrapDekForMachine({ dek, licenseKey: input.licenseKey, machineHash: input.machineHash })
  const signature = await sign(claims)

  // 签好之后才标记「已重放」（签名没有副作用；先标记再签名失败会让首个请求的退次被跳过、计数永久多 1）。
  // 标记与首个请求的退次互斥：退次跳过已重放的记录；标记不到说明记录刚被退次删掉 → 丢弃令牌，交给调用方按新请求处理
  const marked = await input.db.prepare(
    'UPDATE package_license_launches SET replayed_at = COALESCE(replayed_at, ?) WHERE id = ?',
  ).bind(nowIso(input.now), launch.id).run()
  if ((marked.meta.changes ?? 0) === 0)
    return null

  return {
    launch: { claims, signature },
    wrappedDek: wrapped.wrapped,
    dekNonce: wrapped.nonce,
    serverTime: launch.issued_at,
  }
}

/**
 * 恢复专用授权。
 *
 * 场景：上次会话崩溃，明文还留在磁盘上（`.mb-run` = running），而这次许可已经耗尽或到期，
 * 正常 activate 被拒 → 明文永远无法回写密文。这里发一张「只能用来回写、不能启动浏览器」的令牌。
 *
 * 四条边界（写进 ADR-022 §2）：
 * 1. **不计数、不产生启动记录**（`package_license_launches` 不动，`launchesGranted` 恒 0）；
 * 2. **只给已启动过 ≥ 1 次的许可**——ADR-022 §6.2 已接受「成功启动过的用户可以离线保存 DEK」，
 *    再发一次 DEK 不扩大信任边界；从未启动过的许可一律不给，否则恢复入口就成了绕开首次授权；
 * 3. **只在许可已经不能用于正常启动时给**（耗尽 / 到期）。还能用的时候走正常 activate，不开这个后门；
 * 4. **只给在这台机器上启动过的许可**：必须已有本机的 active 激活记录；single 模式下许可
 *    必须仍绑定本机（或按指纹算法迁移规则从旧指纹改绑），恢复路径**不做新绑定**——否则管理员重置
 *    绑定后，任何持有 key 的新机器都能拿到 DEK。
 *
 * 吊销一律拒绝：吊销是管理员主动回收，不给数据访问权。明文仍在本机，需人工处置。
 */
async function activatePackageRecovery(input: {
  db: D1Database
  env: LicenseEnv
  row: LicenseRow
  licenseKey: string
  packageId: string
  machineHash: string
  nonce: string
  legacyMachineHashes: string[]
  machineLabel: string | null
  now: number
}): Promise<PackageActivateResponse> {
  const { db, row, now } = input
  if (row.package_id !== input.packageId)
    throw new PackageLicenseError('package_license_package_mismatch', 403, 'License does not match this package')
  if (row.status === 'revoked')
    throw new PackageLicenseError('package_license_revoked', 403, 'License has been revoked')
  if (Number(row.launch_count) <= 0)
    throw new PackageLicenseError('package_license_recover_denied', 403, 'Recovery is only available for a license that has been launched before')

  const expired = row.status === 'expired' || (row.expires_at !== null && Date.parse(row.expires_at) <= now)
  const exhausted = row.max_launches !== null && Number(row.launch_count) >= Number(row.max_launches)
  if (!expired && !exhausted)
    throw new PackageLicenseError('package_license_recover_denied', 403, 'License is still usable; use a normal activation')

  // 恢复只给在本机启动过的许可（激活记录仍为 active；含旧算法指纹）
  if (row.bind_mode === 'single' && !row.bound_machine_hash)
    throw new PackageLicenseError('package_license_recover_denied', 403, 'Recovery is only available on the machine the license was launched on')
  // 绑定的是别的指纹且请求没带上它：与普通 activate 一样报 machine_mismatch，
  // 客户端据此带上旧算法指纹重试，不能直接拒成 recover_denied
  if (
    row.bind_mode === 'single'
    && row.bound_machine_hash !== input.machineHash
    && !input.legacyMachineHashes.includes(row.bound_machine_hash!)
  ) {
    throw new PackageLicenseError('package_license_machine_mismatch', 403, 'License is bound to another machine')
  }
  const knownHashes = [input.machineHash, ...input.legacyMachineHashes]
  const known = await db.prepare(
    `SELECT 1 AS ok FROM package_license_activations
     WHERE license_id = ? AND status = 'active'
       AND machine_hash IN (${knownHashes.map(() => '?').join(', ')})
     LIMIT 1`,
  ).bind(row.id, ...knownHashes).first<{ ok: number }>()
  if (!known)
    throw new PackageLicenseError('package_license_recover_denied', 403, 'Recovery is only available on the machine the license was launched on')

  let sign: LaunchTokenSigner
  let dek: string
  try {
    sign = await prepareLaunchTokenSigner(input.env)
    dek = await unwrapDekWithKek(input.env, row.wrapped_dek)
  }
  catch (error) {
    throw licenseServiceUnavailable('license keys are not usable', error)
  }

  await bindMachine({ db, row, machineHash: input.machineHash, legacyMachineHashes: input.legacyMachineHashes })
  const activation = await upsertActivation({
    db,
    licenseId: row.id,
    machineHash: input.machineHash,
    machineLabel: input.machineLabel,
    now,
  })

  const timestamp = nowIso(now)
  const claims = {
    v: 1 as const,
    jti: crypto.randomUUID(),
    purpose: 'recover' as const,
    licenseId: row.id,
    packageId: row.package_id,
    nonce: input.nonce,
    activationId: activation.id,
    machineHash: input.machineHash,
    launchesGranted: 0,
    launchCountAfter: Number(row.launch_count),
    maxLaunches: row.max_launches === null ? null : Number(row.max_launches),
    licenseExpiresAt: row.expires_at,
    leaseExpiresAt: new Date(now + Number(row.lease_seconds) * 1000).toISOString(),
    serverTime: timestamp,
  }

  const wrapped = await wrapDekForMachine({ dek, licenseKey: input.licenseKey, machineHash: input.machineHash })
  const signature = await sign(claims)
  return {
    launch: { claims, signature },
    wrappedDek: wrapped.wrapped,
    dekNonce: wrapped.nonce,
    serverTime: timestamp,
  }
}

/**
 * 退回一次已扣减但没有交付的授权：删启动记录、减回计数；因这次扣减变成 exhausted 的改回 active。
 * 期间被吊销的保持吊销。退回本身失败时只能记日志——此时计数比实际多扣了 `grants`，需要人工修正。
 */
async function refundLaunch(input: {
  db: D1Database
  licenseId: string
  jti: string
  grants: number
  now: number
}): Promise<void> {
  try {
    await input.db.batch([
      input.db.prepare(
        `UPDATE package_licenses
         SET launch_count = CASE WHEN launch_count - ?1 < 0 THEN 0 ELSE launch_count - ?1 END,
             status = CASE WHEN status = 'exhausted' THEN 'active' ELSE status END,
             updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM package_license_launches e WHERE e.id = ? AND e.replayed_at IS NULL)`,
      ).bind(input.grants, nowIso(input.now), input.licenseId, input.jti),
      // 同 nonce 的重试已经把这张令牌重放给了客户端 → 已交付，不退
      input.db.prepare('DELETE FROM package_license_launches WHERE id = ? AND replayed_at IS NULL').bind(input.jti),
    ])
  }
  catch (error) {
    apiLogger.error(REFUND_FAIL_EVENT, 'failed to refund an undelivered package launch', {
      err: error,
      licenseId: input.licenseId,
      launchesGranted: input.grants,
    })
  }
}

export async function revokePackageLicense(input: {
  db: D1Database
  id: string
  actorUserId: string
  now?: number
}): Promise<boolean> {
  const now = input.now ?? Date.now()
  const result = await input.db.prepare(
    `UPDATE package_licenses
     SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?, updated_at = ?
     WHERE id = ? AND status <> 'revoked'`,
  ).bind(nowIso(now), input.actorUserId, nowIso(now), input.id).run()
  return ((result.meta as { changes?: number } | undefined)?.changes ?? 0) > 0
}

/**
 * 撤销一条从未被激活过的许可（导出失败的孤儿许可）。
 * 单条条件 UPDATE：属于该 Browser、仍 active、launch_count = 0、未绑定机器；
 * 非 admin 只能撤销自己签发的。已被使用的许可只能走 Admin 吊销。
 */
export async function abandonUnusedPackageLicense(input: {
  db: D1Database
  id: string
  browserId: string
  actorUserId: string
  actorIsAdmin: boolean
  now?: number
}): Promise<boolean> {
  const timestamp = nowIso(input.now ?? Date.now())
  const result = await input.db.prepare(
    `UPDATE package_licenses
     SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?, updated_at = ?
     WHERE id = ? AND browser_id = ? AND status = 'active'
       AND launch_count = 0 AND bound_machine_hash IS NULL
       AND NOT EXISTS (SELECT 1 FROM package_license_activations a WHERE a.license_id = package_licenses.id)
       AND (? = 1 OR created_by_user_id = ?)`,
  ).bind(
    timestamp,
    input.actorUserId,
    timestamp,
    input.id,
    input.browserId,
    input.actorIsAdmin ? 1 : 0,
    input.actorUserId,
  ).run()
  return ((result.meta as { changes?: number } | undefined)?.changes ?? 0) > 0
}

/**
 * 重置机器绑定，返回被撤销的激活行数。
 * 带定位参数（activationId / machineHash）时——
 * - 一条都没命中返回 null，什么都不改。以前照样清空绑定，下一台来激活的机器会拿走它；
 * - 只有命中的机器正是当前绑定的那台，才清空绑定。
 * 不带定位参数：撤销全部激活并清空绑定。
 */
export async function resetPackageMachine(input: {
  db: D1Database
  id: string
  activationId?: string | null
  machineHash?: string | null
  now?: number
}): Promise<number | null> {
  const now = input.now ?? Date.now()
  const timestamp = nowIso(now)

  if (input.activationId || input.machineHash) {
    const target = input.activationId
      ? await input.db.prepare(
          'SELECT machine_hash FROM package_license_activations WHERE id = ? AND license_id = ?',
        ).bind(input.activationId, input.id).first<{ machine_hash: string }>()
      : await input.db.prepare(
          'SELECT machine_hash FROM package_license_activations WHERE license_id = ? AND machine_hash = ?',
        ).bind(input.id, input.machineHash).first<{ machine_hash: string }>()
    if (!target)
      return null

    const [revoked] = await input.db.batch([
      input.db.prepare(
        `UPDATE package_license_activations
         SET status = 'revoked', last_seen_at = ?
         WHERE license_id = ? AND machine_hash = ?`,
      ).bind(timestamp, input.id, target.machine_hash),
      input.db.prepare(
        `UPDATE package_licenses SET bound_machine_hash = NULL, updated_at = ?
         WHERE id = ? AND bound_machine_hash = ?`,
      ).bind(timestamp, input.id, target.machine_hash),
    ])
    return (revoked?.meta as { changes?: number } | undefined)?.changes ?? 0
  }

  const [revoked] = await input.db.batch([
    input.db.prepare(
      `UPDATE package_license_activations
       SET status = 'revoked', last_seen_at = ?
       WHERE license_id = ? AND status = 'active'`,
    ).bind(timestamp, input.id),
    input.db.prepare(
      `UPDATE package_licenses SET bound_machine_hash = NULL, updated_at = ? WHERE id = ?`,
    ).bind(timestamp, input.id),
  ])
  return (revoked?.meta as { changes?: number } | undefined)?.changes ?? 0
}

export async function listPackageActivations(input: {
  db: D1Database
  licenseId: string
  limit?: number
}): Promise<PackageLicenseActivationSummary[]> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
  const { results } = await input.db.prepare(
    `SELECT * FROM package_license_activations
     WHERE license_id = ?
     ORDER BY last_seen_at DESC
     LIMIT ?`,
  ).bind(input.licenseId, limit).all<ActivationRow>()
  return (results ?? []).map(row => ({
    id: row.id,
    licenseId: row.license_id,
    machineHash: row.machine_hash,
    machineLabel: row.machine_label,
    status: row.status,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  }))
}

export async function listPackageLaunches(input: {
  db: D1Database
  licenseId: string
  limit?: number
}): Promise<PackageLicenseLaunchSummary[]> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
  const { results } = await input.db.prepare(
    `SELECT * FROM package_license_launches
     WHERE license_id = ?
     ORDER BY issued_at DESC
     LIMIT ?`,
  ).bind(input.licenseId, limit).all<{
    id: string
    license_id: string
    activation_id: string
    launches_granted: number
    launch_count_after: number
    issued_at: string
    expires_at: string
    ip: string | null
    user_agent: string | null
  }>()
  return (results ?? []).map(row => ({
    id: row.id,
    licenseId: row.license_id,
    activationId: row.activation_id,
    launchesGranted: Number(row.launches_granted),
    launchCountAfter: Number(row.launch_count_after),
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    ip: row.ip,
    userAgent: row.user_agent,
  }))
}