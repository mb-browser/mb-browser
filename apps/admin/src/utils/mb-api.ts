import { configureNetworkRetry, createApiClient } from '@mb-browser/core/api'
import { resolveAccessToken } from '@/utils/auth'
import { handleIfSessionExpired } from '@/utils/session-expiry'

type ApiClient = ReturnType<typeof createApiClient>

// Admin 是管理员手动操作，服务端真故障时应尽快报错；只容忍 1–2 秒的抖动（约 3s 后放弃）
configureNetworkRetry({ delaysMs: [1000, 2000] })

/**
 * ApiClient 的每个方法失败时先过一遍会话失效判定（401 / SessionExpiredError → 登出），
 * 错误照常抛给调用方。用 Proxy 是为了不在几十个调用点各写一遍。
 */
function withSessionExpiryHandling(client: ApiClient): ApiClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function')
        return value
      return (...args: unknown[]) => {
        const result = value.apply(target, args)
        if (result instanceof Promise) {
          return result.catch((error: unknown) => {
            handleIfSessionExpired(error)
            throw error
          })
        }
        return result
      }
    },
  })
}

/** MB Browser Worker API —— 登录后使用 pure-admin 会话中的 JWT。 */
export async function getMbApi() {
  const token = await resolveAccessToken()
  const baseUrl = import.meta.env.VITE_API_BASE_URL ?? ''
  return withSessionExpiryHandling(createApiClient({
    baseUrl,
    token,
  }))
}
