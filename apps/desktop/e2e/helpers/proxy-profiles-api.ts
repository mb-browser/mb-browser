import { PROTOCOL_HEADERS } from './api.js'
import type { ProxyProfileInput, ProxyProfileSummary } from '@mb-browser/shared'

function authHeaders(token: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}`,
  }
}

/** ADR-021 E2E：Admin 创建/删除代理档案；不在测试中持久化节点密钥。 */
export async function createProxyProfile(
  apiBaseUrl: string,
  adminToken: string,
  input: ProxyProfileInput,
): Promise<ProxyProfileSummary> {
  const res = await fetch(`${apiBaseUrl}/api/proxy-profiles`, {
    method: 'POST',
    headers: authHeaders(adminToken),
    body: JSON.stringify(input),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `Create proxy profile failed (${res.status})`)
  }
  return res.json() as Promise<ProxyProfileSummary>
}

export async function deleteProxyProfile(
  apiBaseUrl: string,
  adminToken: string,
  profileId: string,
): Promise<void> {
  const res = await fetch(`${apiBaseUrl}/api/proxy-profiles/${profileId}`, {
    method: 'DELETE',
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${adminToken}` },
  })
  if (!res.ok && res.status !== 404)
    throw new Error(`Delete proxy profile failed (${res.status})`)
}