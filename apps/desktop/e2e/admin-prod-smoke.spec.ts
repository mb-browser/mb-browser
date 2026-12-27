import { expect, test } from '@playwright/test'

const USER = process.env.ADMIN_USER || 'admin'
// 生产不再有默认口令，必须显式提供
const PASS = process.env.ADMIN_PASS ?? ''

test.describe('admin production smoke', () => {
  test.skip(!PASS, 'ADMIN_PASS not set; production smoke requires explicit admin credentials')

  test('health proxy + login reaches authenticated shell', async ({ page, request }) => {
    const health = await request.get('/health')
    expect(health.ok(), `health status ${health.status()}`).toBeTruthy()
    // 公开 /health 只给基础设施连通性（d1 / r2_binding / migrations），不再暴露 admin_user 等明细；
    // 管理员是否存在由下面的登录步骤验证
    const healthJson = await health.json() as { status?: string, checks?: Record<string, boolean> }
    expect(healthJson.status).not.toBe('unhealthy')
    expect(healthJson.checks).toMatchObject({ d1: true, r2_binding: true, migrations: true })
    expect(healthJson.checks).not.toHaveProperty('admin_user')

    const loginApi = await request.post('/login', {
      data: { username: USER, password: PASS, audience: 'admin' },
    })
    expect(loginApi.ok(), `login api ${loginApi.status()} ${await loginApi.text()}`).toBeTruthy()
    const loginBody = await loginApi.json() as { success?: boolean }
    expect(loginBody.success).toBe(true)

    // Admin 挂在 /admin/ 下：用 ADMIN_URL 的 /admin/ 部分，而不是站点根（API）
    await page.goto('/admin/')
    const userInput = page.locator('input[type="text"], input[autocomplete="username"]').first()
    await expect(userInput).toBeVisible({ timeout: 60_000 })

    await userInput.fill(USER)
    await page.locator('input[type="password"]').first().fill(PASS)
    await page.getByRole('button', { name: /登录|login|sign in/i }).first().click()

    await expect(page).not.toHaveURL(/#\/login$/, { timeout: 60_000 })
    // 鉴权后的侧边栏 / 布局
    await expect(
      page.locator('.el-aside, .sidebar-container, .layout-container, [class*="sidebar"]').first(),
    ).toBeVisible({ timeout: 60_000 })
  })
})
