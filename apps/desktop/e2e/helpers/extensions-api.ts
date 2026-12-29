import { PROTOCOL_HEADERS } from './api.js'
import { buildZip } from '@mb-browser/shared'
import type { BrowserExtensionSummary } from '@mb-browser/shared'

/** ADR-020 E2E：直接走 HTTP 契约的上传/查询 helper（绕过 UI，供跨平台 spec 使用）。 */

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** 最小 MV3 探针扩展：content script 在匹配页注入 #mb-ext-marker。 */
export function buildProbeExtensionZip(
  name = 'MB Probe',
  version = '1.0',
  matches: string[] = ['http://127.0.0.1/*', 'http://localhost/*'],
  permissions: string[] = [],
  hostPermissions: string[] = [],
): Uint8Array {
  return buildZip([
    {
      name: 'manifest.json',
      data: new TextEncoder().encode(JSON.stringify({
        manifest_version: 3,
        name,
        version,
        ...(permissions.length > 0 ? { permissions } : {}),
        ...(hostPermissions.length > 0 ? { host_permissions: hostPermissions } : {}),
        content_scripts: [
          {
            matches,
            js: ['content.js'],
            run_at: 'document_idle',
          },
        ],
      }, null, 2)),
    },
    {
      name: 'content.js',
      data: new TextEncoder().encode(
        'const marker = document.createElement("div")\n'
        + 'marker.id = "mb-ext-marker"\n'
        + `marker.textContent = "MB-EXT-OK"\n`
        + `marker.dataset.extVersion = ${JSON.stringify(version)}\n`
        + 'document.documentElement.appendChild(marker)\n',
      ),
    },
  ])
}

function authHeaders(token: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` }
  if (contentType)
    headers['Content-Type'] = contentType
  return headers
}

export async function uploadExtension(
  apiBaseUrl: string,
  token: string,
  browserId: string,
  bytes: Uint8Array,
): Promise<BrowserExtensionSummary> {
  const originalSha256 = await sha256Hex(bytes)
  const credsRes = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/extensions/upload-credentials`, {
    method: 'POST',
    headers: authHeaders(token, 'application/json'),
    body: JSON.stringify({ originalSha256, sizeBytes: bytes.byteLength }),
  })
  if (!credsRes.ok)
    throw new Error(`upload-credentials failed: ${credsRes.status} ${await credsRes.text().catch(() => '')}`)
  const creds = await credsRes.json() as {
    mode: 'presigned' | 'worker_proxy'
    staging?: { url: string, contentType?: string }
  }

  const put = creds.mode === 'presigned'
    ? await fetch(creds.staging!.url, {
      method: 'PUT',
      headers: { 'Content-Type': creds.staging!.contentType ?? 'application/zip' },
      body: bytes,
    })
    : await fetch(`${apiBaseUrl}/api/browsers/${browserId}/extensions/staging/${originalSha256}`, {
      method: 'PUT',
      headers: authHeaders(token, 'application/zip'),
      body: bytes,
    })
  if (!put.ok)
    throw new Error(`staging upload failed: ${put.status} ${await put.text().catch(() => '')}`)

  const commitRes = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/extensions/commit`, {
    method: 'POST',
    headers: authHeaders(token, 'application/json'),
    body: JSON.stringify({ originalSha256 }),
  })
  if (!commitRes.ok)
    throw new Error(`extension commit failed: ${commitRes.status} ${await commitRes.text().catch(() => '')}`)
  const { extension } = await commitRes.json() as { extension: BrowserExtensionSummary }
  return extension
}

export async function listExtensions(
  apiBaseUrl: string,
  token: string,
  browserId: string,
): Promise<BrowserExtensionSummary[]> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/extensions`, {
    headers: authHeaders(token),
  })
  if (!res.ok)
    throw new Error(`list extensions failed: ${res.status}`)
  const { extensions } = await res.json() as { extensions: BrowserExtensionSummary[] }
  return extensions
}

export async function deleteExtension(
  apiBaseUrl: string,
  token: string,
  browserId: string,
  extensionId: string,
): Promise<void> {
  const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/extensions/${extensionId}`, {
    method: 'DELETE',
    headers: authHeaders(token),
  })
  if (!res.ok)
    throw new Error(`delete extension failed: ${res.status}`)
}