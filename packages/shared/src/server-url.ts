/**
 * ADR-025 §7：Desktop 可连接自建服务器。地址规则在这里统一（renderer 即时校验、main 强制校验共用）。
 *
 * - 只接受 http(s)，不带账号口令、查询串与片段；末尾斜杠去掉，可带路径前缀（反向代理）。
 * - 没写协议时按 https 处理。
 * - 要求 https；环回、私有网段、链路本地与 `.local` 主机名允许 http，但标记为不安全（UI 给警告）。
 */

/** `/health` 与 `/` 响应里的产品标识；Desktop 用它确认对端确实是本产品的服务端。 */
export const SERVER_PRODUCT_ID = 'mb-browser'

export type ServerUrlRejectReason = 'invalid' | 'unsupported_protocol' | 'credentials' | 'query' | 'insecure_public'

export type ServerUrlCheck =
  | { ok: true, url: string, insecure: boolean }
  | { ok: false, reason: ServerUrlRejectReason }

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p)))
    return false
  const [a, b] = parts.map(Number) as [number, number, number, number]
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
}

function isPrivateIpv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (!h.includes(':'))
    return false
  if (h === '::1')
    return true
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped)
    return isPrivateIpv4(mapped[1]!)
  // fc00::/7（ULA）与 fe80::/10（链路本地）
  return /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h)
}

/** 允许走明文 http 的主机：只在本机或局域网内可达的地址。 */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || isPrivateIpv4(host) || isPrivateIpv6(host)
}

export function checkServerUrl(raw: string): ServerUrlCheck {
  const trimmed = raw.trim()
  if (!trimmed)
    return { ok: false, reason: 'invalid' }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  }
  catch {
    return { ok: false, reason: 'invalid' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    return { ok: false, reason: 'unsupported_protocol' }
  if (!url.hostname)
    return { ok: false, reason: 'invalid' }
  if (url.username || url.password)
    return { ok: false, reason: 'credentials' }
  if (url.search || url.hash)
    return { ok: false, reason: 'query' }
  const insecure = url.protocol === 'http:'
  if (insecure && !isLocalNetworkHost(url.hostname))
    return { ok: false, reason: 'insecure_public' }
  const path = url.pathname.replace(/\/+$/, '')
  return { ok: true, url: `${url.protocol}//${url.host}${path}`, insecure }
}

/** 两个地址是否指向同一服务器（规范化后比较）。 */
export function sameServerUrl(a: string, b: string): boolean {
  const ca = checkServerUrl(a)
  const cb = checkServerUrl(b)
  return ca.ok && cb.ok ? ca.url === cb.url : a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '')
}
