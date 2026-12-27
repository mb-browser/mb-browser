import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser } from '@mb-browser/shared'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, PROTOCOL_HEADERS } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const CDP_PORT = 19_520 + Math.floor(Math.random() * 50)

/**
 * 有运行中 Browser 时登出被拦截——先弹确认，确认后停止并同步全部 Browser，
 * 再撤销服务端会话回到登录页；撤销后旧 access token 不再可用。
 */
test('sign-out with a running browser is blocked until it is stopped and synced', async () => {
  test.setTimeout(600_000)
  const runtime = await loadRuntimeState()
  let browser: Browser | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  try {
    const client = await freshClientLogin(runtime.apiBaseUrl)
    browser = await createBrowser(runtime.apiBaseUrl, client.accessToken, `e2e-logout-guard-${Date.now()}`)
    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({ runtime, cdpPort: CDP_PORT, desktopRoot })
    const panel = await waitForHomePage(electronApp)

    const row = panel.getByTestId(`browser-row-${browser.id}`)
    await expect(row).toBeVisible({ timeout: 60_000 })
    await row.getByTestId('browser-start-button').click()
    await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 300_000 })

    // 第一次登出：被拦截，出现确认框，仍在首页、Browser 仍在运行
    await panel.getByTestId('user-avatar-button').click()
    await panel.getByTestId('user-logout').click()
    const dialog = panel.getByTestId('confirm-dialog')
    await expect(dialog).toBeVisible()
    await expect(panel).not.toHaveURL(/#\/login/)
    await expect(row.getByTestId('browser-stop-button')).toBeVisible()

    // 确认：停止并同步后登出，回到登录页
    await dialog.getByTestId('confirm-dialog-action').click()
    await expect(panel).toHaveURL(/#\/login/, { timeout: 300_000 })
    // 主动登出不应显示成「会话已失效」（登出前最后一次列表刷新的 401 不算过期）
    await panel.waitForTimeout(1_000)
    await expect(panel.getByTestId('login-error')).toHaveCount(0)

    // 服务端会话已撤销：Desktop 用过的 access token 不再可用
    const res = await fetch(`${runtime.apiBaseUrl}/api/auth/me`, { headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` } })
    expect(res.status).toBe(401)
  }
  finally {
    await electronApp?.close().catch(() => {})
    const cleanup = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
    if (cleanup && browser)
      await deleteBrowser(runtime.apiBaseUrl, cleanup.accessToken, browser.id).catch(() => {})
  }
})
