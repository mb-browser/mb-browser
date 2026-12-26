import type {
  BrowserAccessRole,
  BrowserCapabilities,
  BrowserCapabilityName,
} from '@mb-browser/shared'
import type { AuthActor } from './browser-config.js'
import { getUserById, isUserActive } from './users.js'

/** ADR-018：服务端计算出的访问视图；客户端只读。 */
export interface BrowserAccessDescriptor {
  browserId: string
  ownerUserId: string | null
  ownerUsername: string | null
  role: BrowserAccessRole
  capabilities: BrowserCapabilities
}

export interface BrowserAccessTargetUser {
  id: string
  username: string
  role: string
}

export type BrowserAccessGuardResult =
  | { ok: true, access: BrowserAccessDescriptor }
  | { ok: false, status: 401 | 403 | 404, body: { error: string, code: string } }

const NO_CAPABILITIES: BrowserCapabilities = {
  use: false,
  manage: false,
  share: false,
  delete: false,
  clone: false,
}

/** Admin 角色优先于 owner；角色判定只依赖 D1 数据，不做客户端推断。 */
export function resolveBrowserAccessRole(input: {
  actor: Pick<AuthActor, 'sub' | 'role'>
  ownerUserId: string | null
  sharedWithActor: boolean
}): BrowserAccessRole {
  if (input.actor.role === 'admin')
    return 'admin'
  if (input.ownerUserId === input.actor.sub)
    return 'owner'
  if (!input.ownerUserId)
    return 'pool'
  if (input.sharedWithActor)
    return 'shared'
  return 'none'
}

export function capabilitiesForAccessRole(role: BrowserAccessRole): BrowserCapabilities {
  switch (role) {
    case 'admin':
    case 'owner':
      return { use: true, manage: true, share: true, delete: true, clone: true }
    case 'shared':
    case 'pool':
      // 共享池与「分享给我」都是只读使用：可启动/同步，不可管理。
      return { use: true, manage: false, share: false, delete: false, clone: false }
    default:
      return { ...NO_CAPABILITIES }
  }
}

export function hasCapability(
  access: BrowserAccessDescriptor,
  capability: BrowserCapabilityName,
): boolean {
  return access.capabilities[capability]
}

/** 查询某个 Browser 对当前 actor 的最终访问视图；不可见（none）返回 null。 */
export async function getBrowserAccess(
  db: D1Database,
  actor: AuthActor,
  browserId: string,
): Promise<BrowserAccessDescriptor | null> {
  const row = await db.prepare(
    `SELECT b.id,
            b.owner_user_id,
            u.username AS owner_username,
            CASE WHEN EXISTS (
              SELECT 1 FROM browser_shares s
              WHERE s.browser_id = b.id AND s.user_id = ?
            ) THEN 1 ELSE 0 END AS shared_with_actor
     FROM browsers b
     LEFT JOIN users u ON u.id = b.owner_user_id
     WHERE b.id = ?`,
  ).bind(actor.sub, browserId).first()

  if (!row)
    return null

  const ownerUserId = (row.owner_user_id as string | null) ?? null
  const role = resolveBrowserAccessRole({
    actor,
    ownerUserId,
    sharedWithActor: Number(row.shared_with_actor ?? 0) === 1,
  })
  if (role === 'none')
    return null

  return {
    browserId,
    ownerUserId,
    ownerUsername: (row.owner_username as string | null) ?? null,
    role,
    capabilities: capabilitiesForAccessRole(role),
  }
}

/**
 * 路由守卫：不存在或不可见 → 404；可见但缺少能力 → 403。
 * 不返回 401（全局 authMiddleware 已处理），保留分支便于单元调用。
 */
export async function requireBrowserAccess(
  db: D1Database,
  actor: AuthActor | undefined,
  browserId: string,
  capability: BrowserCapabilityName = 'use',
): Promise<BrowserAccessGuardResult> {
  if (!actor)
    return { ok: false, status: 401, body: { error: 'Unauthorized', code: 'unauthorized' } }

  const access = await getBrowserAccess(db, actor, browserId)
  if (!access)
    return { ok: false, status: 404, body: { error: 'Browser not found', code: 'browser_not_found' } }

  if (!hasCapability(access, capability))
    return { ok: false, status: 403, body: { error: 'Forbidden', code: 'forbidden' } }

  return { ok: true, access }
}

/** 当前用户所有被分享的 Browser id（列表角色计算用）。 */
export async function getSharedBrowserIds(
  db: D1Database,
  userId: string,
): Promise<Set<string>> {
  const { results } = await db.prepare(
    'SELECT browser_id FROM browser_shares WHERE user_id = ?',
  ).bind(userId).all()
  return new Set((results ?? []).map(row => row.browser_id as string))
}

/** 归属变更/删除前的运行中保护（ADR-018 §5）。 */
export async function hasActiveBrowserLock(
  db: D1Database,
  browserId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const row = await db.prepare(
    'SELECT expires_at FROM sync_locks WHERE browser_id = ?',
  ).bind(browserId).first()
  if (!row)
    return false
  const expiresAt = new Date(row.expires_at as string).getTime()
  return Number.isFinite(expiresAt) && expiresAt > nowMs
}

/** 精确登录账号查找（trim、区分大小写）；仅返回 active 用户。 */
export async function findActiveUserByUsername(
  db: D1Database,
  username: string,
): Promise<BrowserAccessTargetUser | null> {
  const trimmed = username.trim()
  if (!trimmed)
    return null
  const row = await db.prepare(
    'SELECT id, username, role, status FROM users WHERE username = ?',
  ).bind(trimmed).first()
  if (!row || row.status !== 'active')
    return null
  return {
    id: row.id as string,
    username: row.username as string,
    role: row.role as string,
  }
}

export async function findActiveUserById(
  db: D1Database,
  userId: string,
): Promise<BrowserAccessTargetUser | null> {
  const row = await getUserById(db, userId)
  if (!row || !isUserActive(row))
    return null
  return { id: row.id, username: row.username, role: row.role }
}

export { recordBrowserAccessAudit } from './browser-audit.js'
