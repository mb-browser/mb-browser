import type { Browser } from '@mb-browser/shared'
import { createBrowser, loginAdmin, loginClient, type LoginResult, PROTOCOL_HEADERS } from './api.js'

export interface ThreeNodeAccounts {
  a: LoginResult
  b: LoginResult
  c: LoginResult
}

const PASSWORD = process.env.E2E_THREE_PASSWORD ?? 'IgNDM84KjGxrcWyT'
const USERNAMES = {
  a: 'e2e-three-a',
  b: 'e2e-three-b',
  c: 'e2e-three-c',
} as const

let cached: { apiBaseUrl: string, promise: Promise<ThreeNodeAccounts> } | null = null

/**
 * 三端联动为每个平台使用独立账号（A 拥有 Browser 并分享给 B/C）。
 * 账号创建/登录在每个 spec 进程内只做一次，避免单会话令牌被后续登录顶掉。
 */
export function ensureThreeNodeAccounts(apiBaseUrl: string): Promise<ThreeNodeAccounts> {
  if (cached?.apiBaseUrl === apiBaseUrl)
    return cached.promise
  const promise = createAccounts(apiBaseUrl).catch((error) => {
    cached = null
    throw error
  })
  cached = { apiBaseUrl, promise }
  return promise
}

async function createAccounts(apiBaseUrl: string): Promise<ThreeNodeAccounts> {
  const admin = await loginAdmin(
    apiBaseUrl,
    process.env.E2E_USERNAME ?? 'admin',
    process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
  )
  for (const username of Object.values(USERNAMES))
    await ensureUser(apiBaseUrl, admin.accessToken, username)

  return {
    a: await loginClient(apiBaseUrl, USERNAMES.a, PASSWORD),
    b: await loginClient(apiBaseUrl, USERNAMES.b, PASSWORD),
    c: await loginClient(apiBaseUrl, USERNAMES.c, PASSWORD),
  }
}

async function ensureUser(apiBaseUrl: string, adminToken: string, username: string): Promise<void> {
  const headers = { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${adminToken}` }
  const list = await fetch(`${apiBaseUrl}/api/admin/users`, { headers })
  if (!list.ok)
    throw new Error(`list users failed: ${list.status}`)
  const users = await list.json() as Array<{ id?: string, username?: string }>
  const existing = users.find(user => user.username === username)
  if (existing?.id) {
    // 幂等归一化：密码/状态可能因上一轮 E2E_THREE_PASSWORD 或人工操作漂移。
    const updated = await fetch(`${apiBaseUrl}/api/admin/users/${existing.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ password: PASSWORD, status: 'active', role: 'user' }),
    })
    if (!updated.ok)
      throw new Error(`normalize user ${username} failed: ${updated.status} ${await updated.text().catch(() => '')}`)
    return
  }

  const created = await fetch(`${apiBaseUrl}/api/admin/users`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username,
      password: PASSWORD,
      nickname: username,
      role: 'user',
    }),
  })
  if (!created.ok && created.status !== 409)
    throw new Error(`create user ${username} failed: ${created.status} ${await created.text().catch(() => '')}`)
}

/** A 创建 Browser，并分享给 B/C（owner 仍为 A，A 保留 clone/fork 能力）。 */
export async function createSharedBrowser(
  apiBaseUrl: string,
  accounts: ThreeNodeAccounts,
  name: string,
): Promise<Browser> {
  const browser = await createBrowser(apiBaseUrl, accounts.a.accessToken, name)
  await shareBrowser(apiBaseUrl, accounts.a.accessToken, browser.id, [USERNAMES.b, USERNAMES.c])
  return browser
}

/** 把 Browser 分享给指定账号（用于 fork 出来的新副本）。 */
export async function shareBrowser(
  apiBaseUrl: string,
  ownerToken: string,
  browserId: string,
  usernames: string[],
): Promise<void> {
  for (const username of usernames) {
    const res = await fetch(`${apiBaseUrl}/api/browsers/${browserId}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ username }),
    })
    if (!res.ok) {
      throw new Error(`share ${browserId} with ${username} failed: ${res.status} ${await res.text().catch(() => '')}`)
    }
  }
}

export const threeNodeUsernames = USERNAMES
