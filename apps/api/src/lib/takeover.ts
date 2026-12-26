import type { TakeoverRequest, TakeoverRequestStatus } from '@mb-browser/shared'

/** 接管请求有效期（60s 未决定自动过期） */
export const TAKEOVER_TTL_MS = 60_000

export function rowToTakeoverRequest(row: Record<string, unknown>): TakeoverRequest {
  return {
    id: row.id as string,
    browserId: row.browser_id as string,
    fromInstanceId: row.from_instance_id as string,
    toInstanceId: row.to_instance_id as string,
    status: row.status as TakeoverRequestStatus,
    createdAt: row.created_at as string,
    decidedAt: (row.decided_at as string | null) ?? null,
    // 0003 之前的行没有该列；D1 会返回 null/undefined
    forced: Number(row.forced ?? 0) === 1,
  }
}

export function isTakeoverExpired(createdAtIso: string, nowMs: number): boolean {
  const createdAt = new Date(createdAtIso).getTime()
  if (Number.isNaN(createdAt))
    return true
  return nowMs - createdAt > TAKEOVER_TTL_MS
}

export type TakeoverCheckResult =
  | { ok: true, toInstanceId: string }
  | { ok: false, error: string, status: 400 | 403 | 409 }

/** 发起接管的校验：必须有活跃锁，且发起方不是持有者本人。 */
export function validateTakeoverCreate(
  input: { browserId?: string, fromInstanceId?: string },
  lock: { holderInstanceId: string, expiresAt: string } | null,
  nowMs: number,
): TakeoverCheckResult {
  if (!input.browserId || !input.fromInstanceId)
    return { ok: false, error: 'browserId and fromInstanceId are required', status: 400 }
  if (!lock)
    return { ok: false, error: 'No active lock; start normally', status: 400 }
  if (new Date(lock.expiresAt) <= new Date(nowMs))
    return { ok: false, error: 'No active lock; start normally', status: 400 }
  if (lock.holderInstanceId === input.fromInstanceId)
    return { ok: false, error: 'Already holding the lock', status: 400 }
  return { ok: true, toInstanceId: lock.holderInstanceId }
}

/** 决定接管的校验：仅锁持有者本人，且请求未决未过期。 */
export function validateTakeoverDecision(
  request: TakeoverRequest,
  byInstanceId: string | undefined,
  nowMs: number,
): { ok: true } | { ok: false, error: string, status: 400 | 403 | 409 } {
  if (!byInstanceId)
    return { ok: false, error: 'byInstanceId is required', status: 400 }
  if (request.status !== 'requested')
    return { ok: false, error: `Request already decided (${request.status})`, status: 409 }
  if (isTakeoverExpired(request.createdAt, nowMs))
    return { ok: false, error: 'Request expired', status: 409 }
  if (byInstanceId !== request.toInstanceId)
    return { ok: false, error: 'Only the lock holder can decide', status: 403 }
  return { ok: true }
}

/**
 * 强制接管的校验：
 * - 只有请求发起方或 Admin 可发起；
 * - 非 Admin 必须满足锁持有者已 stale（离线），避免绕过在线持有者的同意；
 * - 请求必须未决且未过期。
 */
export function validateTakeoverForce(input: {
  request: TakeoverRequest
  byInstanceId: string | undefined
  isAdmin: boolean
  holderStale: boolean
  nowMs: number
}): { ok: true } | { ok: false, error: string, status: 400 | 403 | 409 } {
  const { request, byInstanceId, isAdmin, holderStale, nowMs } = input
  if (!byInstanceId)
    return { ok: false, error: 'byInstanceId is required', status: 400 }
  if (request.status !== 'requested')
    return { ok: false, error: `Request already decided (${request.status})`, status: 409 }
  if (isTakeoverExpired(request.createdAt, nowMs))
    return { ok: false, error: 'Request expired', status: 409 }
  if (!isAdmin && byInstanceId !== request.fromInstanceId)
    return { ok: false, error: 'Only the requester or an admin can force takeover', status: 403 }
  if (!isAdmin && !holderStale)
    return { ok: false, error: 'Lock holder is online; ask for approval', status: 409 }
  return { ok: true }
}
