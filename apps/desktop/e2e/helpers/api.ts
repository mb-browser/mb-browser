import { randomUUID } from 'node:crypto'
import type {
  Browser,
  BrowserConfigPublic,
  BrowserGeoMode,
  BrowserMetadataPublic,
  BrowserTagDefinition,
  BrowserTagSummary,
  UpdateBrowserConfigInput,
  UpdateBrowserMetadataInput,
} from '@mb-browser/shared'
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'

/** Desktop / CLI 的请求都带协议版本（client audience 必需）。 */
export const PROTOCOL_HEADERS = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) }

const GEO_MODES: ReadonlySet<BrowserGeoMode> = new Set(['auto_lookup', 'manual', 'cloakbrowser_geoip'])

/**
 * 离线节点（远端 Linux / macOS 节点、内网 CI）访问不了公网 geo
 * provider，`auto_lookup` 会让启动在拿锁之前就以 `launch_config_failed` 中止。
 *
 * 原生矩阵默认注入 `E2E_GEO_MODE=manual`：固定 `Etc/UTC` + `en-US`，不查任何外部服务。
 * 注意 `cloakbrowser_geoip` **不是**离线方案——它首次使用要下载约 70MB GeoLite2-City.mmdb，
 * 还要访问 api.ipify.org 等 echo 服务来确认出口 IP，并且额外依赖 `mmdb-lib`。
 */
function envGeoOverride(): UpdateBrowserConfigInput | undefined {
  const value = process.env.E2E_GEO_MODE
  if (!value)
    return undefined
  if (!GEO_MODES.has(value as BrowserGeoMode))
    throw new Error(`E2E_GEO_MODE must be one of ${[...GEO_MODES].join(', ')}, got "${value}"`)
  const geoMode = value as BrowserGeoMode
  // manual 不带 timezone 时会回落到宿主机时区，跨平台断言就不稳定了。
  return geoMode === 'manual'
    ? { geoMode, timezone: 'Etc/UTC', locale: 'en-US' }
    : { geoMode }
}

export interface LoginResult {
  accessToken: string
  refreshToken: string
  expiresAt: number
  username: string
}

export async function waitForApi(apiBaseUrl: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${apiBaseUrl}/health`)
      if (res.ok)
        return
    }
    catch {
      // retry
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`API not ready at ${apiBaseUrl}`)
}

export async function loginClient(
  apiBaseUrl: string,
  username: string,
  password: string,
): Promise<LoginResult> {
  return loginWithAudience(apiBaseUrl, username, password, 'client')
}

/** 重新登录客户端 —— 其他测试可能已使会话失效，调用 API 前使用。 */
export async function freshClientLogin(
  apiBaseUrl: string,
  username = process.env.E2E_USERNAME ?? 'admin',
  password = process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
): Promise<LoginResult> {
  return loginClient(apiBaseUrl, username, password)
}

export async function loginAdmin(
  apiBaseUrl: string,
  username: string,
  password: string,
): Promise<LoginResult> {
  return loginWithAudience(apiBaseUrl, username, password, 'admin')
}

async function loginWithAudience(
  apiBaseUrl: string,
  username: string,
  password: string,
  audience: 'client' | 'admin',
  attempt = 0,
): Promise<LoginResult> {
  const res = await fetch(`${apiBaseUrl}/login`, {
    method: 'POST',
    headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      audience,
      clientType: audience === 'admin' ? 'admin' : 'cli',
      machineId: 'e2e-tests',
    }),
  })

  // 登录限流 5 次/分钟；串行 E2E 会连续登录，按 Retry-After 重试
  if (res.status === 429 && attempt < 2) {
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '5', 10)
    const waitMs = (Number.isFinite(retryAfter) ? retryAfter : 5) * 1000 + 250
    await new Promise(resolve => setTimeout(resolve, waitMs))
    return loginWithAudience(apiBaseUrl, username, password, audience, attempt + 1)
  }

  const body = await res.json() as {
    success: boolean
    message?: string
    data?: {
      accessToken: string
      refreshToken: string
      expiresAt: number
      username: string
    }
  }
  if (!res.ok || !body.success || !body.data)
    throw new Error(body.message ?? `Login failed (${res.status})`)

  return {
    accessToken: body.data.accessToken,
    refreshToken: body.data.refreshToken,
    expiresAt: body.data.expiresAt,
    username: body.data.username,
  }
}

export async function createBrowser(
  apiBaseUrl: string,
  token: string,
  name: string,
  options: { config?: UpdateBrowserConfigInput } = {},
): Promise<Browser> {
  // 先校验 E2E_GEO_MODE 再 POST：非法值若在创建后才抛错，会留下孤儿浏览器。
  const override = { ...envGeoOverride(), ...options.config }
  const res = await fetch(`${apiBaseUrl}/api/browsers`, {
    method: 'POST',
    headers: {
      ...PROTOCOL_HEADERS,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ name }),
  })
  if (!res.ok)
    throw new Error(`Create browser failed (${res.status})`)
  const browser = await res.json() as Browser

  // 配置覆盖（显式传入优先，其次环境变量）必须落在创建之后：POST /api/browsers 只收 name。
  if (Object.keys(override).length > 0)
    await updateBrowserConfig(apiBaseUrl, token, browser.id, override)
  return browser
}

export async function deleteBrowser(
  apiBaseUrl: string,
  token: string,
  browserId: string,
): Promise<void> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}`, {
    method: 'DELETE',
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
  })
  if (!res.ok && res.status !== 404)
    throw new Error(`Delete browser failed (${res.status})`)
}

export function uniqueBrowserName(prefix = 'e2e-desktop'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

export async function getBrowserConfig(
  apiBaseUrl: string,
  token: string,
  browserId: string,
): Promise<BrowserConfigPublic> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/browser-config`, {
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
  })
  if (!res.ok)
    throw new Error(`Get browser config failed (${res.status})`)
  return res.json() as Promise<BrowserConfigPublic>
}

export async function updateBrowserConfig(
  apiBaseUrl: string,
  token: string,
  browserId: string,
  input: UpdateBrowserConfigInput,
): Promise<BrowserConfigPublic> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/browser-config`, {
    method: 'PUT',
    headers: {
      ...PROTOCOL_HEADERS,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ...input, client: 'desktop' }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `Update browser config failed (${res.status})`)
  }
  return res.json() as Promise<BrowserConfigPublic>
}

export async function createAdminBrowserTag(
  apiBaseUrl: string,
  adminToken: string,
  input: { slug: string, label: string, color?: string | null },
): Promise<BrowserTagDefinition> {
  const res = await fetch(`${apiBaseUrl}/api/admin/browser-tags`, {
    method: 'POST',
    headers: {
      ...PROTOCOL_HEADERS,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(input),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `Create browser tag failed (${res.status})`)
  }
  return res.json() as Promise<BrowserTagDefinition>
}

export async function deleteAdminBrowserTag(
  apiBaseUrl: string,
  adminToken: string,
  tagId: string,
): Promise<void> {
  const res = await fetch(`${apiBaseUrl}/api/admin/browser-tags/${tagId}`, {
    method: 'DELETE',
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${adminToken}` },
  })
  if (!res.ok && res.status !== 404)
    throw new Error(`Delete browser tag failed (${res.status})`)
}

export async function updateBrowserMetadata(
  apiBaseUrl: string,
  token: string,
  browserId: string,
  input: UpdateBrowserMetadataInput,
): Promise<BrowserMetadataPublic> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/metadata`, {
    method: 'PUT',
    headers: {
      ...PROTOCOL_HEADERS,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ...input, client: 'desktop' }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `Update metadata failed (${res.status})`)
  }
  return res.json() as Promise<BrowserMetadataPublic>
}

export async function listBrowserTags(
  apiBaseUrl: string,
  token: string,
): Promise<BrowserTagSummary[]> {
  const res = await fetch(`${apiBaseUrl}/api/browser-tags`, {
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
  })
  if (!res.ok)
    throw new Error(`List browser tags failed (${res.status})`)
  return res.json() as Promise<BrowserTagSummary[]>
}
