#!/usr/bin/env tsx
/**
 * E2E：通过 Worker API 使用预签名 URL 直连上传 R2。
 * 需要 API 已运行，且默认存储目标为预签名直传（upload_mode=direct）并配置了凭证。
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

  const config = await request<{ storage: { uploadMode: 'direct' | 'proxy', name: string } | null }>(
    '/api/client/config',
    { headers: headers() },
  )

  const target = config.storage
  if (!target) {
    console.error('[test:r2] FAIL: no default storage target')
    process.exit(1)
  }

  if (target.uploadMode === 'proxy') {
    console.log(`[test:r2] SKIP: default storage target "${target.name}" uploads through the server`)
    console.log('[test:r2] Set a presigned-direct storage target as default in Admin → Object storage to run the full test')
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

    if (creds.mode !== 'direct')
      throw new Error(`Expected direct mode, got ${creds.mode}`)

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
