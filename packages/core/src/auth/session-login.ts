import { resolveLocalExpiresMs } from './session-refresh.js'

export interface SessionLoginResult {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

/**
 * 登录失败的结构化错误。
 * code 为 API 稳定错误码；无 HTTP 响应（网络失败）时 status 为 0。
 */
export class SessionLoginError extends Error {
  readonly code?: string
  readonly status: number

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'SessionLoginError'
    this.status = status
    this.code = code
  }
}

export type SessionClientType = 'desktop' | 'cli' | 'admin' | 'api'

export interface SessionLoginOptions {
  clientType?: SessionClientType
  machineId?: string
}

export async function loginWithPassword(
  baseUrl: string,
  username: string,
  password: string,
  audience: 'admin' | 'client' = 'client',
  options: SessionLoginOptions = {},
): Promise<SessionLoginResult> {
  const endpoint = `${baseUrl.replace(/\/$/, '')}/login`
  let res: Response
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        password,
        audience,
        clientType: options.clientType,
        machineId: options.machineId,
      }),
    })
  }
  catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new SessionLoginError(`Cannot reach API at ${endpoint}: ${detail}`, 0, 'api_unavailable')
  }

  let body: {
    success?: boolean
    message?: string
    code?: string
    data?: {
      accessToken: string
      refreshToken: string
      expiresAt?: number | string
      expires?: string
    }
  } | null
  try {
    body = await res.json() as typeof body
  }
  catch {
    throw new SessionLoginError(`Invalid response from API (${res.status})`, res.status, 'invalid_response')
  }

  if (!res.ok || !body?.success || !body.data?.accessToken) {
    // 2xx 但结构不符视为响应无效；其余沿用服务端 message/code。
    const code = body?.code ?? (res.ok ? 'invalid_response' : undefined)
    throw new SessionLoginError(body?.message ?? `Login failed (${res.status})`, res.status, code)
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
