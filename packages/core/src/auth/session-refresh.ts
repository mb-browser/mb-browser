import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import type { AppSettings } from '../settings/types.js'
import { SessionLoginError } from './session-error.js'
import type { SessionLoginResult } from './session-login.js'

/** access token 距过期小于该窗口（ms）时触发刷新。 */
export const REFRESH_BEFORE_MS = 5 * 60 * 1000

export class SessionExpiredError extends Error {
  override name = 'SessionExpiredError'

  constructor(message = 'Session expired. Please sign in again.') {
    super(message)
  }
}

function decodeJwtTimes(token: string): { exp?: number, iat?: number } {
  try {
    const segment = token.split('.')[1]
    if (!segment)
      return {}
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
    const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
    const json = JSON.parse(atob(padded + pad)) as { exp?: unknown, iat?: unknown }
    return {
      exp: typeof json.exp === 'number' ? json.exp : undefined,
      iat: typeof json.iat === 'number' ? json.iat : undefined,
    }
  }
  catch {
    return {}
  }
}

export function decodeAccessTokenExpMs(accessToken: string): number | undefined {
  const { exp } = decodeJwtTimes(accessToken)
  return exp === undefined ? undefined : exp * 1000
}

/** token 的寿命（exp - iat，ms）；两端都取自服务端时钟，差值与本机时钟无关。 */
export function decodeTokenLifetimeMs(token: string): number | undefined {
  const { exp, iat } = decodeJwtTimes(token)
  if (exp === undefined || iat === undefined || exp <= iat)
    return undefined
  return (exp - iat) * 1000
}

/**
 * 把到期时间换算到本机时钟（收到 token 的时刻 + 寿命）。
 * 直接拿服务端的绝对时间比本机时间，本机慢则永远进不了刷新窗口，本机快则刚登录就被判过期。
 * token 没有 iat 时退回服务端给的绝对时间。
 */
export function resolveLocalExpiresMs(
  data: Parameters<typeof resolveExpiresMs>[0],
  receivedAt = Date.now(),
): number {
  const lifetime = data.accessToken ? decodeTokenLifetimeMs(data.accessToken) : undefined
  return lifetime === undefined ? resolveExpiresMs(data) : receivedAt + lifetime
}

/**
 * 本地保存的会话是否仍可用（登录态判断）。
 * `accessTokenExpiresAt` 是本机时钟下的到期时间，由它反推签发时刻，再加上 refresh token 的寿命；
 * 不拿 refresh JWT 的 `exp`（服务端时钟）比本机时间。
 */
export function isStoredSessionActive(
  session: Pick<AppSettings, 'accessToken' | 'refreshToken' | 'accessTokenExpiresAt'>,
  now = Date.now(),
): boolean {
  const { accessToken, refreshToken, accessTokenExpiresAt } = session
  if (refreshToken) {
    const refreshLifetime = decodeTokenLifetimeMs(refreshToken)
    const accessLifetime = accessToken ? decodeTokenLifetimeMs(accessToken) : undefined
    if (typeof accessTokenExpiresAt === 'number' && refreshLifetime !== undefined && accessLifetime !== undefined)
      return now < accessTokenExpiresAt - accessLifetime + refreshLifetime
    const refreshExp = decodeAccessTokenExpMs(refreshToken)
    return !(refreshExp && refreshExp <= now)
  }
  if (!accessToken)
    return false
  return now < resolveExpiresMs({ expiresAt: accessTokenExpiresAt, accessToken })
}

export function resolveExpiresMs(data: {
  expires?: number | string | Date
  expiresAt?: number | string
  accessToken?: string
}): number {
  if (typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt))
    return data.expiresAt

  if (typeof data.expiresAt === 'string' && /^\d+$/.test(data.expiresAt)) {
    const parsed = Number.parseInt(data.expiresAt, 10)
    if (Number.isFinite(parsed))
      return parsed > 1e12 ? parsed : parsed * 1000
  }

  if (typeof data.expires === 'number' && Number.isFinite(data.expires))
    return data.expires > 1e12 ? data.expires : data.expires * 1000

  if (typeof data.expires === 'string') {
    if (/^\d+$/.test(data.expires))
      return Number.parseInt(data.expires, 10)
    const normalized = data.expires.replace(/\//g, '-')
    const parsed = new Date(normalized).getTime()
    if (Number.isFinite(parsed))
      return parsed
  }

  if (data.accessToken) {
    const fromJwt = decodeAccessTokenExpMs(data.accessToken)
    if (fromJwt)
      return fromJwt
  }

  return Date.now() + 2 * 60 * 60 * 1000
}

export function shouldRefreshAccessToken(expiresMs: number, now = Date.now()): boolean {
  return now >= expiresMs - REFRESH_BEFORE_MS
}

export async function refreshSessionTokens(
  baseUrl: string,
  refreshToken: string,
  audience: 'admin' | 'client' = 'client',
): Promise<SessionLoginResult> {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/refresh-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) },
    body: JSON.stringify({ refreshToken, audience }),
  })
  const body = await res.json() as {
    success?: boolean
    message?: string
    code?: string
    data?: {
      accessToken: string
      refreshToken: string
      expiresAt?: number
      expires?: string
    }
  }
  if (!res.ok || !body.success || !body.data?.accessToken) {
    if (res.status === 401)
      throw new SessionExpiredError(body.message ?? 'Session expired. Please sign in again.')
    // 保留错误码：刷新往往先于真正的请求发生，426 client_upgrade_required 要能传到界面
    throw new SessionLoginError(body.message ?? `Refresh failed (${res.status})`, res.status, body.code)
  }

  const expiresAt = resolveLocalExpiresMs({
    expiresAt: body.data.expiresAt,
    expires: body.data.expires,
    accessToken: body.data.accessToken,
  })

  return {
    accessToken: body.data.accessToken,
    refreshToken: body.data.refreshToken,
    expiresAt,
  }
}

export interface SessionRefreshDeps {
  getSession: () => Pick<AppSettings, 'apiBaseUrl' | 'accessToken' | 'refreshToken' | 'accessTokenExpiresAt'>
  updateSession: (tokens: Pick<AppSettings, 'accessToken' | 'refreshToken' | 'accessTokenExpiresAt'>) => void
  /** 传入失败的 refresh token 时，实现方可做「比较后清除」（见 SettingsStore.clearSession）。 */
  clearSession: (failedRefreshToken?: string) => void
  /**
   * 重新读取持久化的会话。多个进程（如并行的 CLI 命令）共用同一份 settings 时，
   * 另一个进程可能刚用同一个 refresh token 完成轮换；此时服务端对本次请求回 401，但会话仍有效。
   */
  reloadSession?: () => Pick<AppSettings, 'apiBaseUrl' | 'accessToken' | 'refreshToken' | 'accessTokenExpiresAt'>
  audience?: 'admin' | 'client'
}

/** 进程级 single-flight 互斥 —— 每个 runtime 同时只刷新一次。 */
let refreshPromise: Promise<string | undefined> | null = null

export class SessionRefreshController {
  constructor(private readonly deps: SessionRefreshDeps) {}

  /**
   * API 返回 401 时清本地 token（含被其它设备登录踢下线）。
   * 只清「发出该请求时用的那个会话」。会话过期后保留的实例仍在用旧 token（或不带 token）发请求，
   * 它们的 401 可能在用户重新登录之后才返回，不能把新会话清掉。
   */
  clearLocalSession(usedAccessToken: string | undefined): void {
    if (!usedAccessToken)
      return
    const current = this.deps.reloadSession?.() ?? this.deps.getSession()
    if (current.accessToken !== usedAccessToken)
      return
    this.deps.clearSession(current.refreshToken)
  }

  async ensureAccessToken(): Promise<string | undefined> {
    const session = this.deps.getSession()
    if (!session.accessToken)
      return undefined

    const expiresMs = resolveExpiresMs({
      expiresAt: session.accessTokenExpiresAt,
      accessToken: session.accessToken,
    })
    if (!shouldRefreshAccessToken(expiresMs))
      return session.accessToken

    if (!session.refreshToken)
      return session.accessToken

    if (!refreshPromise) {
      refreshPromise = this.refreshAccessToken().finally(() => {
        refreshPromise = null
      })
    }
    return refreshPromise
  }

  private async refreshAccessToken(): Promise<string | undefined> {
    const session = this.deps.getSession()
    if (!session.refreshToken)
      return session.accessToken

    try {
      const refreshed = await refreshSessionTokens(
        session.apiBaseUrl,
        session.refreshToken,
        this.deps.audience ?? 'client',
      )
      this.deps.updateSession({
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        accessTokenExpiresAt: refreshed.expiresAt,
      })
      return refreshed.accessToken
    }
    catch (err) {
      if (err instanceof SessionExpiredError) {
        // 另一个进程已轮换出新 token：采用它，不能清掉对方刚写入的会话
        const latest = this.deps.reloadSession?.()
        if (latest?.refreshToken && latest.accessToken && latest.refreshToken !== session.refreshToken)
          return latest.accessToken
        this.deps.clearSession(session.refreshToken)
      }
      throw err
    }
  }
}

export function createSessionRefreshController(deps: SessionRefreshDeps): SessionRefreshController {
  return new SessionRefreshController(deps)
}
