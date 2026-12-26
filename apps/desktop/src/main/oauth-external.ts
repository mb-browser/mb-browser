import { API_ROUTES } from '@mb-browser/shared'

/**
 * 第三方登录只允许用系统浏览器打开「当前配置的 API 源下的 OAuth start 地址」。
 * core 构造 URL、main 负责打开；这里再校验一次，避免 shell.openExternal 被用来打开任意协议 / 站点。
 */
export function isAllowedOAuthStartUrl(rawUrl: string, apiBaseUrl: string): boolean {
  let target: URL
  let api: URL
  try {
    target = new URL(rawUrl)
    api = new URL(apiBaseUrl)
  }
  catch {
    return false
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:')
    return false
  if (target.username || target.password)
    return false
  if (target.origin !== api.origin)
    return false
  // apiBaseUrl 可能带路径前缀（反向代理）；start 路径必须在它之下
  const prefix = api.pathname.replace(/\/$/, '')
  const startPath = API_ROUTES.auth.oauth.start('github')
  return target.pathname === `${prefix}${startPath}`
}
