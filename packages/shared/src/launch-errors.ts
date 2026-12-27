/**
 * 启动链上的稳定错误码。core / Desktop 主进程的错误类带这些 code，
 * 经 IPC 透传后由各 shell 映射本地化文案（Desktop renderer 用 `Record<LaunchErrorCode, …>` 保证每个码都有文案）。
 */
export const LAUNCH_ERROR_CODES = [
  /** 代理内核二进制不存在 / 无执行权限 / 被隔离，spawn 失败。 */
  'proxy_core_spawn_failed',
  /** 代理内核启动后提前退出或端口未就绪。 */
  'proxy_core_start_failed',
  /** 节点 hostname 经 DoH 解析不出来。 */
  'proxy_core_dns_failed',
  /** 代理档案内容无法生成内核配置（链接 / 节点字段 / DNS 配置不合法）。 */
  'proxy_core_config_invalid',
  /** 代理内核二进制缺失或与 lock 的 sha256 不符。 */
  'proxy_core_binary_invalid',
  /** CloakBrowser 二进制与 lock 不符。 */
  'browser_binary_invalid',
  /** geo 查询全部 provider 失败。 */
  'geo_lookup_failed',
  /** geo 查询没有拿到合法时区，Browser 配置里也没有。 */
  'geo_timezone_unavailable',
  /** 启动前 Session 磁盘预检未通过。 */
  'session_precheck_failed',
  /** 启动配置（代理、时区、指纹）解析失败，不以残缺配置启动。 */
  'launch_config_failed',
] as const

export type LaunchErrorCode = typeof LAUNCH_ERROR_CODES[number]

export function isLaunchErrorCode(value: unknown): value is LaunchErrorCode {
  return typeof value === 'string' && (LAUNCH_ERROR_CODES as readonly string[]).includes(value)
}

/**
 * 把原始错误信息整理成可以给用户看的一行技术详情：
 * 去掉 URL 里的用户名口令（代理地址常带凭据）、压成单行、截断。
 */
export function summarizeErrorDetail(message: unknown, maxLength = 200): string {
  const raw = typeof message === 'string' ? message : message == null ? '' : String(message)
  const oneLine = raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\s+/g, ' ')
    .trim()
  if (oneLine.length <= maxLength)
    return oneLine
  return `${oneLine.slice(0, Math.max(0, maxLength - 1))}…`
}

const ERRNO_LIKE_CODE = /^(?:E[A-Z0-9]+|UND_ERR_[A-Z0-9_]+|ERR_[A-Z0-9_]+)$/

/**
 * 把错误连同 cause 链展开成一行：undici 的 `fetch failed` 本身不说原因，
 * 真正的「代理 CONNECT 返回 502」「连接被重置」都在 cause 里。
 * 相邻重复的信息只保留一次；带 errno code 且信息里没有时补在后面。
 */
export function describeErrorChain(error: unknown, maxDepth = 4): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; current != null && depth < maxDepth; depth++) {
    const message = current instanceof Error ? current.message : String(current)
    const code = (current as { code?: unknown }).code
    // 只补系统 / 网络错误码（ECONNRESET、UND_ERR_*）；业务 code 已经由调用方单独展示
    const text = typeof code === 'string' && ERRNO_LIKE_CODE.test(code) && !message.includes(code) ? `${message} (${code})` : message
    if (text && !parts.some(part => part.includes(text)))
      parts.push(text)
    current = current instanceof Error ? current.cause : undefined
  }
  return parts.join(': ')
}

/**
 * 是否为可用的 IANA 时区名。`Intl.DateTimeFormat` 能接受即合法；
 * 但它也接受 `+09:00` 这类纯偏移量，那不是 IANA 名，交给浏览器会得到固定偏移而不是当地时区规则。
 */
export function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string')
    return false
  const timezone = value.trim()
  if (!timezone || timezone !== value || /^[+-]/.test(timezone))
    return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  }
  catch {
    return false
  }
}
