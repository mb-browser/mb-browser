import {
  checkPasswordPolicy,
  passwordPolicyMessage,
  type AdminUserInput,
  type AdminUserPublic,
  type AdminUserUpdateInput,
  type PasswordPolicyViolation,
  type UserIdentitySummary,
  type UserRole,
  type UserStatus,
} from '@mb-browser/shared'
import { recordBrowserAccessAudit } from './browser-audit.js'
import { hashPassword, verifyPassword } from './password.js'
import { revokeAllUserSessions } from './session.js'
import { accountLockoutKey, changePasswordLockoutKey } from './rate-limit.js'

/** LIKE 模式转义：用户名里的 `%` / `_` / `\` 按字面匹配。 */
export function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`)
}

export interface UserRow {
  id: string
  username: string
  password_hash: string
  nickname: string | null
  avatar: string | null
  role: string
  permissions: string
  status: string
  /** ADR-023：非空即试用账号（ISO 时间）。 */
  trial_expires_at: string | null
  created_at: string
  updated_at: string
}

export const USER_ROLES: readonly UserRole[] = ['admin', 'user']
export const USER_STATUSES: readonly UserStatus[] = ['active', 'pending', 'disabled']
/** 管理员可直接写入的状态；pending 只由第三方首次登录产生，放行 / 拒绝走专门接口。 */
export const ASSIGNABLE_USER_STATUSES: readonly UserStatus[] = ['active', 'disabled']

/** 口令不符合 shared 的统一规则；路由按 code 返回 400。 */
export class PasswordPolicyError extends Error {
  constructor(readonly code: PasswordPolicyViolation) {
    super(passwordPolicyMessage(code))
    this.name = 'PasswordPolicyError'
  }
}

/** 所有写入 users.password_hash 的入口都先过这里；不 trim，存的就是用户提交的原值。 */
function assertPasswordPolicy(password: unknown): asserts password is string {
  const violation = checkPasswordPolicy(password)
  if (violation)
    throw new PasswordPolicyError(violation)
}

export function rolePermissions(role: UserRole): string[] {
  if (role === 'admin')
    return ['*:*:*']
  return ['read:client:config', 'read:browsers', 'use:client']
}

export function rowToPublic(row: Omit<UserRow, 'password_hash' | 'permissions'>, identities?: UserIdentitySummary[]): AdminUserPublic {
  return {
    id: row.id,
    username: row.username,
    nickname: row.nickname,
    avatar: row.avatar,
    role: row.role as UserRole,
    status: row.status as UserStatus,
    trialExpiresAt: row.trial_expires_at ?? null,
    ...(identities ? { identities } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function listUserIdentitySummaries(db: D1Database, userId?: string): Promise<Map<string, UserIdentitySummary[]>> {
  const stmt = userId
    ? db.prepare('SELECT user_id, provider, login FROM user_identities WHERE user_id = ? ORDER BY provider').bind(userId)
    : db.prepare('SELECT user_id, provider, login FROM user_identities ORDER BY provider')
  const { results } = await stmt.all<{ user_id: string, provider: string, login: string | null }>()
  const byUser = new Map<string, UserIdentitySummary[]>()
  for (const row of results ?? []) {
    const list = byUser.get(row.user_id) ?? []
    list.push({ provider: row.provider as UserIdentitySummary['provider'], login: row.login })
    byUser.set(row.user_id, list)
  }
  return byUser
}

export async function listUsers(db: D1Database, filter: { status?: UserStatus } = {}): Promise<AdminUserPublic[]> {
  const columns = 'id, username, nickname, avatar, role, status, trial_expires_at, created_at, updated_at'
  const stmt = filter.status
    ? db.prepare(`SELECT ${columns} FROM users WHERE status = ? ORDER BY created_at ASC`).bind(filter.status)
    : db.prepare(`SELECT ${columns} FROM users ORDER BY created_at ASC`)
  const { results } = await stmt.all()
  const identities = await listUserIdentitySummaries(db)
  return (results ?? []).map((row) => {
    const user = row as unknown as UserRow
    return rowToPublic(user, identities.get(user.id) ?? [])
  })
}

export async function getUserById(db: D1Database, id: string): Promise<UserRow | null> {
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first()
  return row ? row as unknown as UserRow : null
}

export async function countActiveAdmins(db: D1Database, excludeUserId?: string): Promise<number> {
  const query = excludeUserId
    ? `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND id != ?`
    : `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'`
  const row = excludeUserId
    ? await db.prepare(query).bind(excludeUserId).first<{ n: number }>()
    : await db.prepare(query).first<{ n: number }>()
  return row?.n ?? 0
}

export async function insertUser(db: D1Database, input: AdminUserInput): Promise<AdminUserPublic> {
  const id = crypto.randomUUID()
  const role = input.role ?? 'user'
  const status = input.status ?? 'active'
  const password: unknown = input.password
  assertPasswordPolicy(password)

  const now = new Date().toISOString()
  const passwordHash = await hashPassword(password)
  const permissions = JSON.stringify(rolePermissions(role))

  await db.prepare(
    `INSERT INTO users (id, username, password_hash, nickname, avatar, role, permissions, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    input.username.trim(),
    passwordHash,
    input.nickname?.trim() ?? null,
    input.avatar ?? null,
    role,
    permissions,
    status,
    now,
    now,
  ).run()

  const row = await getUserById(db, id)
  if (!row)
    throw new Error('Failed to create user')
  return rowToPublic(row)
}

export async function updateUser(
  db: D1Database,
  id: string,
  input: AdminUserUpdateInput,
): Promise<AdminUserPublic> {
  const existing = await getUserById(db, id)
  if (!existing)
    throw new Error('User not found')

  const nextRole = (input.role ?? existing.role) as UserRole
  const nextStatus = (input.status ?? existing.status) as UserStatus

  if (existing.role === 'admin' && nextRole !== 'admin') {
    const admins = await countActiveAdmins(db, id)
    if (admins === 0)
      throw new Error('Cannot demote the last active admin')
  }

  if (existing.role === 'admin' && nextStatus !== 'active') {
    const admins = await countActiveAdmins(db, id)
    if (admins === 0)
      throw new Error('Cannot disable the last active admin')
  }

  const sets: string[] = []
  const binds: unknown[] = []

  if (input.username !== undefined) {
    sets.push('username = ?')
    binds.push(input.username.trim())
  }
  if (input.nickname !== undefined) {
    sets.push('nickname = ?')
    binds.push(input.nickname)
  }
  if (input.avatar !== undefined) {
    sets.push('avatar = ?')
    binds.push(input.avatar)
  }
  if (input.role !== undefined) {
    sets.push('role = ?')
    binds.push(input.role)
    sets.push('permissions = ?')
    binds.push(JSON.stringify(rolePermissions(input.role)))
  }
  if (input.status !== undefined) {
    sets.push('status = ?')
    binds.push(input.status)
  }
  // 空串 / 缺省 = 不改口令（编辑表单里口令留空）
  const newPassword: unknown = input.password === undefined || input.password === '' ? null : input.password
  if (newPassword !== null) {
    assertPasswordPolicy(newPassword)
    sets.push('password_hash = ?')
    binds.push(await hashPassword(newPassword))
  }

  const now = new Date().toISOString()
  sets.push('updated_at = ?')
  binds.push(now)
  binds.push(id)

  await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run()

  if (newPassword !== null) {
    await revokeAllUserSessions(db, id)
    // 管理员重置密码即清掉该账号的登录计数（账号级「受攻击」标记与各 IP 的锁定行）与改密接口的失败计数
    await db.prepare(`DELETE FROM login_lockouts WHERE username = ? OR username = ? OR username LIKE ? ESCAPE '\\'`)
      .bind(
        accountLockoutKey(existing.username.toLowerCase()),
        changePasswordLockoutKey(id),
        `${likeEscape(existing.username.toLowerCase())}|%`,
      )
      .run()
  }

  if (input.status !== undefined && input.status !== 'active' && existing.status === 'active')
    await revokeAllUserSessions(db, id)

  const row = await getUserById(db, id)
  if (!row)
    throw new Error('User not found')
  return rowToPublic(row)
}

export async function deleteUser(
  db: D1Database,
  id: string,
  actor?: { id: string, username: string },
): Promise<void> {
  const existing = await getUserById(db, id)
  if (!existing)
    throw new Error('User not found')

  if (existing.role === 'admin') {
    const admins = await countActiveAdmins(db, id)
    if (admins === 0)
      throw new Error('Cannot delete the last active admin')
  }

  // ADR-018：删除用户前记录其私有 Browser 回池；日志保留浏览器名与用户名快照。
  const owned = await db.prepare(
    'SELECT id, name FROM browsers WHERE owner_user_id = ?',
  ).bind(id).all<{ id: string, name: string }>()
  for (const browser of owned.results ?? []) {
    await recordBrowserAccessAudit(db, {
      browserId: browser.id,
      browserName: browser.name,
      action: 'owner_user_deleted',
      actorUserId: actor?.id ?? 'system',
      actorUsername: actor?.username ?? 'system',
      fromUserId: id,
      fromUsername: existing.username,
      toUserId: null,
      toUsername: null,
      details: { reason: 'user_deleted' },
    })
  }

  await revokeAllUserSessions(db, id)
  // ADR-018：用户删除后其私有 Browser 回共享池；先清空这些 Browser 的分享，
  // 避免日后重新分配时把访问权意外留给旧分享对象。
  await db.prepare(
    `DELETE FROM browser_shares
     WHERE browser_id IN (SELECT id FROM browsers WHERE owner_user_id = ?)`,
  ).bind(id).run()
  await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run()
}

export function isUserActive(row: Pick<UserRow, 'status'>): boolean {
  return row.status === 'active'
}

/** 放行 / 拒绝 / 试用期调整的类型化失败原因。 */
export class UserLifecycleError extends Error {
  constructor(readonly code: 'user_not_found' | 'user_not_pending' | 'invalid_body', message: string) {
    super(message)
    this.name = 'UserLifecycleError'
  }
}

async function requireUser(db: D1Database, id: string): Promise<UserRow> {
  const row = await getUserById(db, id)
  if (!row)
    throw new UserLifecycleError('user_not_found', 'User not found')
  return row
}

async function publicUser(db: D1Database, id: string): Promise<AdminUserPublic> {
  const row = await requireUser(db, id)
  const identities = await listUserIdentitySummaries(db, id)
  return rowToPublic(row, identities.get(id) ?? [])
}

/**
 * ADR-023 §3：放行 pending 账号。trial=true（默认）从现在起按 durationDays 开始试用期；
 * false 直接转为正式账号。条件更新只命中 pending，重复放行返回 user_not_pending。
 */
export async function approvePendingUser(
  db: D1Database,
  id: string,
  options: { trial: boolean, durationDays: number, nowMs?: number },
): Promise<AdminUserPublic> {
  await requireUser(db, id)
  const nowMs = options.nowMs ?? Date.now()
  const trialExpiresAt = options.trial ? new Date(nowMs + options.durationDays * 86_400_000).toISOString() : null
  const result = await db.prepare(
    `UPDATE users SET status = 'active', trial_expires_at = ?, updated_at = ?
     WHERE id = ? AND status = 'pending'`,
  ).bind(trialExpiresAt, new Date(nowMs).toISOString(), id).run()
  if (!result.meta.changes)
    throw new UserLifecycleError('user_not_pending', 'Only pending accounts can be approved')
  return publicUser(db, id)
}

/** 拒绝 pending 账号：转为 disabled（保留行，避免同一 GitHub 账号再次登录又建出新的待审批账号）。 */
export async function rejectPendingUser(db: D1Database, id: string): Promise<AdminUserPublic> {
  await requireUser(db, id)
  const result = await db.prepare(
    `UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ? AND status = 'pending'`,
  ).bind(new Date().toISOString(), id).run()
  if (!result.meta.changes)
    throw new UserLifecycleError('user_not_pending', 'Only pending accounts can be rejected')
  await revokeAllUserSessions(db, id)
  return publicUser(db, id)
}

/**
 * 设置 / 延长 / 清空试用期。清空即转为正式账号；延长从 max(当前到期, 现在) 起算，
 * 所以对已过期的试用账号延长会从现在重新开始。
 */
export async function setUserTrial(
  db: D1Database,
  id: string,
  input: { trialExpiresAt?: string | null, extendDays?: number },
  nowMs: number = Date.now(),
): Promise<AdminUserPublic> {
  const existing = await requireUser(db, id)
  let next: string | null
  if (input.extendDays !== undefined) {
    if (!Number.isFinite(input.extendDays) || input.extendDays <= 0 || input.extendDays > 3650)
      throw new UserLifecycleError('invalid_body', 'extendDays must be between 1 and 3650')
    const current = existing.trial_expires_at ? Date.parse(existing.trial_expires_at) : Number.NaN
    const base = Number.isFinite(current) ? Math.max(current, nowMs) : nowMs
    next = new Date(base + Math.floor(input.extendDays) * 86_400_000).toISOString()
  }
  else if (input.trialExpiresAt === null) {
    next = null
  }
  else {
    const parsed = typeof input.trialExpiresAt === 'string' ? Date.parse(input.trialExpiresAt) : Number.NaN
    if (!Number.isFinite(parsed))
      throw new UserLifecycleError('invalid_body', 'trialExpiresAt must be an ISO date or null')
    next = new Date(parsed).toISOString()
  }
  await db.prepare('UPDATE users SET trial_expires_at = ?, updated_at = ? WHERE id = ?')
    .bind(next, new Date(nowMs).toISOString(), id)
    .run()
  return publicUser(db, id)
}

export type PasswordChangeErrorCode =
  | 'user_not_found'
  | 'account_disabled'
  | 'password_incorrect'
  | PasswordPolicyViolation

/** changePassword 的类型化失败原因；路由按 code 映射 HTTP 状态。 */
export class PasswordChangeError extends Error {
  constructor(readonly code: PasswordChangeErrorCode, message: string) {
    super(message)
    this.name = 'PasswordChangeError'
  }
}

export async function changePassword(
  db: D1Database,
  userId: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  const user = await getUserById(db, userId)
  if (!user)
    throw new PasswordChangeError('user_not_found', 'User not found')
  if (!isUserActive(user))
    throw new PasswordChangeError('account_disabled', 'Account is disabled')

  if (!(await verifyPassword(currentPassword, user.password_hash)))
    throw new PasswordChangeError('password_incorrect', 'Current password is incorrect')

  const violation = checkPasswordPolicy(newPassword)
  if (violation)
    throw new PasswordChangeError(violation, passwordPolicyMessage(violation))

  await updateUser(db, userId, { password: newPassword })
}
