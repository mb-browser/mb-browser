#!/usr/bin/env tsx
/**
 * E2E：通过 Worker API 使用预签名 URL 直连上传 R2。
 * 需要 API 已运行，且默认 CF 账号 use_worker_proxy=false 并配置 R2 凭证。
 *
 * Usage:
 *   API_BASE_URL=http://127.0.0.1:8787 API_PASSWORD=IgNDM84KjGxrcWyT pnpm test:r2
 */

import { loginWithPassword } from '@mb-browser/core'

const baseUrl = (process.env.API_BASE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const username = process.env.API_USERNAME ?? 'admin'
const password = process.env.API_PASSWORD ?? process.env.MB_PASSWORD ?? 'IgNDM84KjGxrcWyT'

let token = ''

function headers(contentType?: string): HeadersInit {
  const h: Record<string, string> = { Authorization: `Bearer ${token}` }
  if (contentType)
    h['Content-Type'] = contentType
  return h
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, init)
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`${path} → ${res.status}: ${text}`)
  }
  if (res.status === 204)
    return undefined as T
  return res.json() as Promise<T>
}

async function main() {
  console.log(`[test:r2] API ${baseUrl}`)

  const session = await loginWithPassword(baseUrl, username, password, 'admin')
  token = session.accessToken
  console.log(`[test:r2] signed in as ${username}`)

  const config = await request<{ defaultAccount: { useWorkerProxy: boolean, name: string } | null }>(
    '/api/client/config',
    { headers: headers() },
  )

  const account = config.defaultAccount
  if (!account) {
    console.error('[test:r2] FAIL: no default Cloudflare account')
    process.exit(1)
  }

  if (account.useWorkerProxy) {
    console.log(`[test:r2] SKIP: default account "${account.name}" uses Worker proxy (local dev mode)`)
    console.log('[test:r2] Configure a Direct R2 account in Admin → Cloudflare to run full test')
    process.exit(0)
  }

  const browser = await request<{ id: string }>('/api/browsers', {
    method: 'POST',
    headers: headers('application/json'),
    body: JSON.stringify({ name: `r2-test-${Date.now()}` }),
  })

  console.log(`[test:r2] created browser ${browser.id}`)

  try {
    const creds = await request<{
      mode: string
      objects: Record<string, { url: string, contentType?: string }>
    }>(`/api/browsers/${browser.id}/upload-credentials`, {
      method: 'POST',
      headers: headers('application/json'),
      body: JSON.stringify({ objects: ['storage-state.json'] }),
    })

    if (creds.mode !== 'presigned')
      throw new Error(`Expected presigned mode, got ${creds.mode}`)

    const presigned = creds.objects['storage-state.json']
    if (!presigned?.url)
      throw new Error('Missing presigned URL for storage-state.json')

    const payload = JSON.stringify({ cookies: [], origins: [], test: true, at: new Date().toISOString() })
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      headers: { 'Content-Type': presigned.contentType ?? 'application/json' },
      body: payload,
    })
    if (!putRes.ok)
      throw new Error(`R2 PUT failed: ${putRes.status} ${putRes.statusText}`)

    console.log('[test:r2] direct R2 PUT ok')

    await request(`/api/browsers/${browser.id}/sync-complete`, {
      method: 'POST',
      headers: headers('application/json'),
      body: JSON.stringify({
        uploaded: ['storage-state.json'],
        sizes: { 'storage-state.json': new TextEncoder().encode(payload).byteLength },
      }),
    })

    console.log('[test:r2] sync-complete ok')
    console.log('[test:r2] PASS')
  }
  finally {
    await fetch(`${baseUrl}/api/browsers/${browser.id}`, {
      method: 'DELETE',
      headers: headers(),
    }).catch(() => {})
    console.log(`[test:r2] cleaned up browser ${browser.id}`)
  }
}

main().catch((err) => {
  console.error('[test:r2] FAIL:', err instanceof Error ? err.message : err)
  process.exit(1)
})
