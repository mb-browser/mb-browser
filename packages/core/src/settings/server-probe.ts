import { checkServerUrl, describeErrorChain, SERVER_PRODUCT_ID, type ServerUrlRejectReason } from '@mb-browser/shared'
import { isLegacyHealthResponse } from '../api/legacy-compat.js'

/**
 * ADR-025 §7：切换自建服务器前确认地址可达、且对端确实是本产品的服务端。
 * 只读公开的 `/health`，不带任何令牌。
 */
export type ServerProbeErrorCode = ServerUrlRejectReason | 'unreachable' | 'timeout' | 'not_mb_browser'

export class ServerProbeError extends Error {
  constructor(message: string, readonly code: ServerProbeErrorCode) {
    super(message)
    this.name = 'ServerProbeError'
  }
}

export interface ServerProbeResult {
  /** 规范化后的地址。 */
  url: string
  /** 明文 http（仅局域网 / 本机允许）。 */
  insecure: boolean
  version: string
  status: 'healthy' | 'degraded' | 'unhealthy'
}

export const SERVER_PROBE_TIMEOUT_MS = 8_000

export async function probeServer(
  rawUrl: string,
  options: { fetchImpl?: typeof fetch, timeoutMs?: number } = {},
): Promise<ServerProbeResult> {
  const checked = checkServerUrl(rawUrl)
  if (!checked.ok)
    throw new ServerProbeError(`Invalid server address (${checked.reason})`, checked.reason)
  const fetchImpl = options.fetchImpl ?? fetch
  let res: Response
  try {
    res = await fetchImpl(`${checked.url}/health`, {
      headers: { Accept: 'application/json' },
      // 跳转可能把请求带到别的主机；自建服务器的地址应当填最终地址
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? SERVER_PROBE_TIMEOUT_MS),
    })
  }
  catch (err) {
    const name = (err as { name?: string } | null)?.name
    if (name === 'TimeoutError' || name === 'AbortError')
      throw new ServerProbeError(`Server did not respond in time: ${checked.url}`, 'timeout')
    throw new ServerProbeError(`Cannot reach ${checked.url}: ${describeErrorChain(err)}`, 'unreachable')
  }
  // unhealthy 时 /health 返回 503，但仍是本产品的 JSON
  let body: unknown = null
  try {
    body = await res.json()
  }
  catch {
    body = null
  }
  const health = body as { product?: unknown, version?: unknown, status?: unknown } | null
  if (!health || (health.product !== SERVER_PRODUCT_ID && !isLegacyHealthResponse(body)))
    throw new ServerProbeError(`${checked.url} is not an MB Browser server (HTTP ${res.status})`, 'not_mb_browser')
  const status = health.status === 'healthy' || health.status === 'degraded' || health.status === 'unhealthy' ? health.status : 'unhealthy'
  return {
    url: checked.url,
    insecure: checked.insecure,
    version: typeof health.version === 'string' ? health.version : 'unknown',
    status,
  }
}
