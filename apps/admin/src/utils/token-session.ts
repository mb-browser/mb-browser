import {
  ADMIN_REFRESH_BEFORE_MS,
  decodeAccessTokenExpMs,
  resolveExpiresMs,
  resolveRefreshFailureAction,
  shouldRefreshAccessToken,
} from '@mb-browser/shared'
import { getToken } from './auth'
import { handleSessionExpired } from './session-expiry'
import { useUserStoreHook } from '@/store/modules/user'

let refreshPromise: Promise<string | undefined> | null = null

async function refreshAccessToken(): Promise<string | undefined> {
  const data = getToken()
  if (!data?.refreshToken)
    return data?.accessToken

  let status: number | undefined
  try {
    const res = await useUserStoreHook().handRefreshToken({ refreshToken: data.refreshToken })
    if (res?.success && res.data?.accessToken)
      return res.data.accessToken
    // 2xx 但不是成功体：按服务端拒绝处理
    status = 401
  }
  catch (error) {
    status = (error as { response?: { status?: number } })?.response?.status
    const action = resolveRefreshFailureAction({ status, expiresMs: resolveExpiresMs(data) })
    if (action === 'use_current_token')
      return data.accessToken
    if (action === 'fail_request')
      throw error
  }

  // refresh 被服务端拒绝——清本地会话回登录页，不再带着旧 token 反复重试
  handleSessionExpired()
  return undefined
}

/** axios 与 fetch API 客户端共用的 single-flight access token 解析器。 */
export async function ensureAccessToken(): Promise<string | undefined> {
  const data = getToken()
  if (!data?.accessToken)
    return undefined

  const expiresMs = resolveExpiresMs(data)
  if (!shouldRefreshAccessToken(expiresMs))
    return data.accessToken

  if (!data.refreshToken)
    return data.accessToken

  if (!refreshPromise) {
    refreshPromise = refreshAccessToken().finally(() => {
      refreshPromise = null
    })
  }
  return refreshPromise
}

export { decodeAccessTokenExpMs, resolveExpiresMs, ADMIN_REFRESH_BEFORE_MS as REFRESH_BEFORE_MS }
