#!/usr/bin/env tsx
/**
 * E2E：通过 Worker API 使用预签名 URL 直连上传 R2，再经服务端读回，确认两边是同一个桶、同一个对象键。
 * 需要 API 已运行，且默认存储目标为预签名直传（upload_mode=direct）并配置了凭证。
 * 会创建一个临时 Browser，结束时删除。
 *
 * Usage:
 *   API_BASE_URL=http://127.0.0.1:8787 API_PASSWORD=IgNDM84KjGxrcWyT pnpm test:r2
 *   API_BASE_URL=https://<worker> API_PASSWORD=<admin 口令> pnpm test:r2
 */

import { randomUUID } from 'node:crypto'
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@mb-browser/shared'
import { loginWithPassword } from '@mb-browser/core'

const baseUrl = (process.env.API_BASE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const username = process.env.API_USERNAME ?? 'admin'
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(baseUrl)
// 公开的开发默认口令只用于本机；对外地址必须显式给口令，避免拿默认口令去试线上
const password = process.env.API_PASSWORD ?? process.env.MB_PASSWORD ?? (isLocal ? 'IgNDM84KjGxrcWyT' : '')
const instanceId = `test-r2-${randomUUID()}`

let token = ''

function headers(contentType?: string): Record<string, string> {
  const h: Record<string, string> = {
    'Authorization': `Bearer ${token}`,
    [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
    'X-Instance-Id': instanceId,
  }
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
  if (!password) {
    console.error('[test:r2] FAIL: set API_PASSWORD for a non-local API')
    process.exit(1)
  }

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

  let locked = false
  try {
    // 正式 storage-state 的直传凭证只签给持锁者
    await request('/api/sync/lock/acquire', {
      method: 'POST',
      headers: headers('application/json'),
      body: JSON.stringify({ browserId: browser.id, instanceId, ttlSeconds: 120 }),
    })
    locked = true

    const creds = await request<{
      mode: string
      objects: Record<string, { url: string, key: string, contentType?: string }>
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
    console.log(`[test:r2] presigned key ${presigned.key}`)

    const marker = randomUUID()
    const payload = JSON.stringify({ cookies: [], origins: [], test: true, marker })
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      headers: { 'Content-Type': presigned.contentType ?? 'application/json' },
      body: payload,
    })
    if (!putRes.ok)
      throw new Error(`R2 PUT failed: ${putRes.status} ${putRes.statusText} ${await putRes.text().catch(() => '')}`)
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

    // 服务端经自己的存储绑定读：读不到或内容不同 = 直传的桶 / 对象键与服务端不一致
    const readBack = await fetch(`${baseUrl}/api/browsers/${browser.id}/storage-state`, { headers: headers() })
    if (readBack.status === 404)
      throw new Error('server cannot see the uploaded object: the storage target bucket is not the bucket the server reads (Worker STORAGE binding)')
    if (!readBack.ok)
      throw new Error(`server read-back failed: ${readBack.status} ${await readBack.text().catch(() => '')}`)
    const body = await readBack.json() as { marker?: string }
    if (body.marker !== marker)
      throw new Error('server read back a different object than the one uploaded')
    console.log('[test:r2] server read-back ok')
    console.log('[test:r2] PASS')
  }
  finally {
    if (locked) {
      await fetch(`${baseUrl}/api/sync/lock/release`, {
        method: 'POST',
        headers: headers('application/json'),
        body: JSON.stringify({ browserId: browser.id, instanceId }),
      }).catch(() => {})
    }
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
