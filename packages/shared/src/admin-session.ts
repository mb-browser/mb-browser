/**
 * Admin 会话判定的纯函数。
 * 放在 shared 是因为 Admin 没有 vitest 配置；这里不触碰 cookie / localStorage / 路由。
 */

/** access token 距过期小于该窗口（ms）时刷新。 */
export const ADMIN_REFRESH_BEFORE_MS = 5 * 60 * 1000

const FALLBACK_TTL_MS = 2 * 60 * 60 * 1000

export function decodeAccessTokenExpMs(accessToken: string): number | undefined {
  try {
    const segment = accessToken.split('.')[1]
    if (!segment)
      return undefined
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
    const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
    const json = JSON.parse(atob(padded + pad)) as { exp?: number }
    if (typeof json.exp === 'number')
      return json.exp * 1000
  }
  catch {
    // 不是 JWT：交给调用方走兜底
  }
  return undefined
}

export function resolveExpiresMs(
  data: {
    expires?: number | string | Date
    expiresAt?: number
    accessToken?: string
  },
  now = Date.now(),
): number {
  if (typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt))
    return data.expiresAt

  if (typeof data.expires === 'number' && Number.isFinite(data.expires))
    return data.expires > 1e12 ? data.expires : data.expires * 1000

  if (data.expires instanceof Date && Number.isFinite(data.expires.getTime()))
    return data.expires.getTime()

  if (typeof data.expires === 'string') {
    if (/^\d+$/.test(data.expires))
      return Number.parseInt(data.expires, 10)
    const parsed = new Date(data.expires.replace(/\//g, '-')).getTime()
    if (Number.isFinite(parsed))
      return parsed
  }

  if (data.accessToken) {
    const fromJwt = decodeAccessTokenExpMs(data.accessToken)
    if (fromJwt)
      return fromJwt
  }

  return now + FALLBACK_TTL_MS
}

export function shouldRefreshAccessToken(expiresMs: number, now = Date.now()): boolean {
  return now >= expiresMs - ADMIN_REFRESH_BEFORE_MS
}

/** 这些 401 是「口令不对」，不是会话失效；据此登出会把输错当前密码的管理员踢回登录页。 */
const CREDENTIAL_CHECK_CODES = new Set(['password_incorrect', 'invalid_credentials'])

/**
 * 一次失败是否意味着会话已失效。
 * 同时接受 HTTP 失败（axios / ApiHttpError 的 status + code）与 core 的 SessionExpiredError（按 name 识别，
 * 避免 shared 反向依赖 core）。
 */
export function isSessionExpiredFailure(failure: { status?: number, code?: string, name?: string }): boolean {
  if (failure.name === 'SessionExpiredError')
    return true
  if (failure.status !== 401)
    return false
  return !(failure.code && CREDENTIAL_CHECK_CODES.has(failure.code))
}

export type RefreshFailureKind = 'rejected' | 'transient'

/** `status` 为 undefined 表示没有拿到响应（断网、超时）。 */
export function classifyRefreshFailure(status: number | undefined): RefreshFailureKind {
  if (status === undefined || status === 408 || status === 429 || status >= 500)
    return 'transient'
  return status >= 400 ? 'rejected' : 'transient'
}

export type RefreshFailureAction = 'clear_session' | 'use_current_token' | 'fail_request'

/**
 * refresh 失败后怎么办：
 * - 服务端明确拒绝：清本地会话，否则每个请求都会再打一次必然失败的 /refresh-token；
 * - 瞬时失败且 access token 还没过期：继续用它；
 * - 瞬时失败且已过期：让这次请求失败，但不登出——带着过期 token 发出去只会换来 401 并把管理员踢下线。
 */
export function resolveRefreshFailureAction(input: {
  status: number | undefined
  expiresMs: number
  now?: number
}): RefreshFailureAction {
  if (classifyRefreshFailure(input.status) === 'rejected')
    return 'clear_session'
  return (input.now ?? Date.now()) < input.expiresMs ? 'use_current_token' : 'fail_request'
}

/** 会话失效后并发的 401 只处理一次；重新登录时 `reset`。 */
export function createSessionExpiryGate(): { trigger: () => boolean, reset: () => void } {
  let fired = false
  return {
    trigger: () => {
      if (fired)
        return false
      fired = true
      return true
    },
    reset: () => {
      fired = false
    },
  }
}
