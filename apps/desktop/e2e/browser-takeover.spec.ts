import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, loginAdmin, uniqueBrowserName, PROTOCOL_HEADERS } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

// 锁冲突的友好提示 + 接管握手（请求 → 持有者同意 → 本端自动拉起）
test('lock conflict shows friendly message; takeover handshake auto-relaunches', async () => {
  test.setTimeout(300_000)

  const runtime = await loadRuntimeState()
  const browserName = uniqueBrowserName()
  let browserId: string | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  const remoteInstanceId = 'e2e-remote-instance'
  async function api(path: string, init?: RequestInit) {
    const res = await fetch(`${runtime.apiBaseUrl}${path}`, {
      ...init,
      headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json', Authorization: `Bearer ${client.accessToken}`, ...(init?.headers ?? {}) },
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null }
  }

  const client = await freshClientLogin(runtime.apiBaseUrl)
  const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
  browserId = created.id

  try {
    // 模拟远端实例占用锁（Windows 本端稍后启动应撞 409）
    const acquired = await api(`/api/sync/lock/acquire`, {
      method: 'POST',
      body: JSON.stringify({ browserId, instanceId: remoteInstanceId, ttlSeconds: 600 }),
    })
    expect(acquired.status).toBe(200)
    // 心跳保活：否则 isStaleLockHolder 会把无心跳的持有者判 stale，锁被本端直接偷走
    const beat = await api(`/api/instances/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({ instanceId: remoteInstanceId, browserId, machineId: 'e2e-remote-machine', platform: 'win32', status: 'running', pid: 99999 }),
    })
    expect(beat.status).toBe(200)

    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({ runtime, cdpPort: 19_200 + Math.floor(Math.random() * 50), desktopRoot, launcher: 'fake' })
    const panel = await waitForHomePage(electronApp)
    const row = panel.getByTestId(`browser-row-${browserId}`)
    await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

    // 撞锁 → 友好文案 + 「请求接管」按钮（文案语言随 app 运行时 locale，断言用中英双兼容子串）
    await row.getByTestId('browser-start-button').click()
    const errorAlert = panel.getByTestId('action-error')
    await expect(errorAlert).toContainText(/running on another device|正在其他设备运行/, { timeout: 30_000 })
    const requestButton = panel.getByTestId('takeover-request-button')
    await expect(requestButton).toBeVisible()

    // 发起接管 → 等待态
    await requestButton.click()
    await expect(panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 15_000 })

    // 远端持有者同意并释放锁（模拟优雅关闭完成）；waiting 在请求发出前设置，需轮询到落库
    let requestId: string | undefined
    await expect.poll(async () => {
      const headReq = await api(`/api/browsers/${browserId}/takeover/pending?instanceId=${remoteInstanceId}`)
      requestId = (headReq.body?.request as { id?: string } | null)?.id
      return requestId ?? null
    }, { timeout: 30_000 }).not.toBeNull()
    const decided = await api(`/api/browsers/${browserId}/takeover/${requestId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved', byInstanceId: remoteInstanceId }),
    })
    expect(decided.status).toBe(200)
    await api(`/api/sync/lock/release`, {
      method: 'POST',
      body: JSON.stringify({ browserId, instanceId: remoteInstanceId }),
    })

    // 本端轮询到 approved → 自动正常启动（stop 按钮出现 = CloakBrowser 已拉起）
    await expect(panel.getByTestId('takeover-waiting')).toBeHidden({ timeout: 70_000 })
    await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })

    // 清理：停止（上传可能耗时，不阻塞验收断言；残留锁由 finally 强制释放）
    await row.getByTestId('browser-stop-button').click().catch(() => {})
  }
  finally {
    // 强制清理：释放可能残留的锁再删除测试 Browser（不依赖 UI 状态）
    await api(`/api/sync/lock/force-release`, {
      method: 'POST',
      body: JSON.stringify({ browserId: browserId ?? '', reason: 'e2e-cleanup' }),
    }).catch(() => {})
    await electronApp?.close().catch(() => {})
    if (browserId)
      await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
  }
})

// 持有者拒绝后，请求方必须看到明确拒绝态且锁不受影响
test('declined takeover surfaces a retryable state and keeps the lock', async () => {
  test.setTimeout(300_000)

  const runtime = await loadRuntimeState()
  const browserName = uniqueBrowserName()
  let browserId: string | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  const remoteInstanceId = 'e2e-decline-instance'
  const client = await freshClientLogin(runtime.apiBaseUrl)
  async function api(path: string, init?: RequestInit) {
    const res = await fetch(`${runtime.apiBaseUrl}${path}`, {
      ...init,
      headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json', Authorization: `Bearer ${client.accessToken}`, ...(init?.headers ?? {}) },
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null }
  }

  const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
  browserId = created.id

  try {
    const acquired = await api('/api/sync/lock/acquire', {
      method: 'POST',
      body: JSON.stringify({ browserId, instanceId: remoteInstanceId, ttlSeconds: 600 }),
    })
    expect(acquired.status).toBe(200)
    await api('/api/instances/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ instanceId: remoteInstanceId, browserId, machineId: 'e2e-decline-machine', platform: 'win32', status: 'running', pid: 99999 }),
    })

    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({ runtime, cdpPort: 19_300 + Math.floor(Math.random() * 50), desktopRoot, launcher: 'fake' })
    const panel = await waitForHomePage(electronApp)
    const row = panel.getByTestId(`browser-row-${browserId}`)
    await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

    await row.getByTestId('browser-start-button').click()
    await expect(panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 30_000 })
    await panel.getByTestId('takeover-request-button').click()
    await expect(panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 15_000 })

    let requestId: string | undefined
    await expect.poll(async () => {
      const pending = await api(`/api/browsers/${browserId}/takeover/pending?instanceId=${remoteInstanceId}`)
      requestId = (pending.body?.request as { id?: string } | null)?.id
      return requestId ?? null
    }, { timeout: 30_000 }).not.toBeNull()
    const decided = await api(`/api/browsers/${browserId}/takeover/${requestId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'declined', byInstanceId: remoteInstanceId }),
    })
    expect(decided.status).toBe(200)

    // 3s 轮询 latest → declined；重置按钮恢复可发起状态
    await expect(panel.getByTestId('takeover-declined')).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByTestId('takeover-reset-button')).toBeVisible()

    const lockAfter = await api(`/api/sync/lock/${browserId}`)
    expect(lockAfter.body?.locked).toBe(true)

    await panel.getByTestId('takeover-reset-button').click()
    await expect(panel.getByTestId('takeover-status')).toBeHidden({ timeout: 10_000 })
  }
  finally {
    await api('/api/sync/lock/force-release', {
      method: 'POST',
      body: JSON.stringify({ browserId: browserId ?? '', reason: 'e2e-cleanup' }),
    }).catch(() => {})
    await electronApp?.close().catch(() => {})
    if (browserId)
      await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
  }
})

// Admin force 跳过 stale 条件，释放锁并让 B 端自动拉起
test('admin force takeover releases the lock and the requester starts', async () => {
  test.setTimeout(300_000)

  const runtime = await loadRuntimeState()
  const browserName = uniqueBrowserName()
  let browserId: string | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  const remoteInstanceId = 'e2e-force-instance'
  const client = await freshClientLogin(runtime.apiBaseUrl)
  const admin = await loginAdmin(
    runtime.apiBaseUrl,
    process.env.E2E_USERNAME ?? 'admin',
    process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
  )
  async function api(path: string, init?: RequestInit, token = client.accessToken) {
    const res = await fetch(`${runtime.apiBaseUrl}${path}`, {
      ...init,
      headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null }
  }

  const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
  browserId = created.id

  try {
    await api('/api/sync/lock/acquire', {
      method: 'POST',
      body: JSON.stringify({ browserId, instanceId: remoteInstanceId, ttlSeconds: 600 }),
    })
    await api('/api/instances/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ instanceId: remoteInstanceId, browserId, machineId: 'e2e-force-machine', platform: 'win32', status: 'running', pid: 99998 }),
    })

    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({ runtime, cdpPort: 19_400 + Math.floor(Math.random() * 50), desktopRoot, launcher: 'fake' })
    const panel = await waitForHomePage(electronApp)
    const row = panel.getByTestId(`browser-row-${browserId}`)
    await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

    await row.getByTestId('browser-start-button').click()
    await expect(panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 30_000 })
    await panel.getByTestId('takeover-request-button').click()
    await expect(panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 15_000 })

    let requestId: string | undefined
    await expect.poll(async () => {
      const pending = await api(`/api/browsers/${browserId}/takeover/pending?instanceId=${remoteInstanceId}`)
      requestId = (pending.body?.request as { id?: string } | null)?.id
      return requestId ?? null
    }, { timeout: 30_000 }).not.toBeNull()

    // Admin 越权强制接管（在线持有者也可）
    const forced = await api(`/api/browsers/${browserId}/takeover/${requestId}/force`, {
      method: 'POST',
      body: JSON.stringify({ byInstanceId: 'e2e-admin', reason: 'e2e-admin-force' }),
    }, admin.accessToken)
    expect(forced.status).toBe(200)
    expect((forced.body?.request as { forced?: boolean } | null)?.forced).toBe(true)

    const lockAfter = await api(`/api/sync/lock/${browserId}`)
    expect(lockAfter.body?.locked).toBe(false)

    // 轮询 approved → 2s 重试启动成功
    await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
    await row.getByTestId('browser-stop-button').click().catch(() => {})
  }
  finally {
    await api('/api/sync/lock/force-release', {
      method: 'POST',
      body: JSON.stringify({ browserId: browserId ?? '', reason: 'e2e-cleanup' }),
    }).catch(() => {})
    await electronApp?.close().catch(() => {})
    if (browserId)
      await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
  }
})
