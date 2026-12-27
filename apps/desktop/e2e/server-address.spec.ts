import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { freshClientLogin } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

/**
 * ADR-025 §7：Desktop 连接自建服务器。
 * 用同一个本地 API 的另一种写法（localhost ↔ 127.0.0.1）当作「另一台服务器」：
 * 切换后会话清空、回到登录页；在新地址登录成功；恢复默认同样清空会话。
 * 另起一个返回普通 JSON 的 HTTP 服务，验证非本产品服务端被拒绝。
 */
const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

function alternateAddress(apiBaseUrl: string): string {
  const url = new URL(apiBaseUrl)
  url.hostname = url.hostname === 'localhost' ? '127.0.0.1' : 'localhost'
  return url.toString().replace(/\/+$/, '')
}

test.describe.configure({ mode: 'serial' })

test.describe('desktop server address e2e', () => {
  test('switch to a self-hosted server, sign in there, then restore the default', async () => {
    test.setTimeout(240_000)

    const runtime = await loadRuntimeState()
    const username = process.env.E2E_USERNAME ?? 'admin'
    const password = process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT'
    const client = await freshClientLogin(runtime.apiBaseUrl, username, password)
    const target = alternateAddress(runtime.apiBaseUrl)
    const otherPort = await allocateFreePort()
    const otherServer: Server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok' }))
    })
    await new Promise<void>(resolve => otherServer.listen(otherPort, '127.0.0.1', resolve))
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

    try {
      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({ runtime, cdpPort: await allocateFreePort(), desktopRoot, launcher: 'fake' })
      const panel = await waitForHomePage(electronApp)

      // —— 设置 → 服务器：默认是构建期地址 ——
      await panel.getByTestId('user-avatar-button').click()
      await panel.getByTestId('user-settings').click()
      const section = panel.getByTestId('settings-server')
      await expect(section.getByTestId('server-address-kind')).toHaveText(/Default/)
      const builtIn = (await section.getByTestId('server-address-current').textContent())!.trim()

      await section.getByTestId('server-address-edit').click()
      const input = section.getByTestId('server-address-input')

      // 公网明文地址：格式层直接拒绝
      await input.fill('http://mb.example.com')
      await expect(section.getByTestId('server-address-format-error')).toContainText('https://')
      await expect(section.getByTestId('server-address-probe-btn')).toBeDisabled()

      // 能连上但不是本产品
      await input.fill(`http://127.0.0.1:${otherPort}`)
      await section.getByTestId('server-address-probe-btn').click()
      await expect(section.getByTestId('server-address-error')).toContainText('not an MB Browser server')

      // 真正的服务端（明文本机地址：通过，但有警告）
      await input.fill(target)
      await section.getByTestId('server-address-probe-btn').click()
      await expect(section.getByTestId('server-address-probe')).toContainText('MB Browser server')
      await expect(section.getByTestId('server-address-insecure')).toBeVisible()
      await section.getByTestId('server-address-confirm').click()

      // —— 会话已清空，回到登录页，显示新地址 ——
      await expect(panel.locator('#login-username')).toBeVisible({ timeout: 30_000 })
      const loginServer = panel.getByTestId('login-server')
      await expect(loginServer.getByTestId('server-address-current')).toHaveText(target)
      await expect(loginServer.getByTestId('server-address-kind')).toHaveText(/Self-hosted/)

      // 设置文件里没有可用会话，且记下了自选地址；CLI 的 apiBaseUrl 未被改写
      const onDisk = JSON.parse(await readFile(runtime.settingsPath, 'utf8')) as Record<string, unknown>
      expect(onDisk.serverUrl).toBe(target)
      expect(onDisk.refreshToken).toBeUndefined()
      expect(onDisk.apiBaseUrl).toBe(runtime.apiBaseUrl)

      // —— 在新地址登录 ——
      await panel.locator('#login-username').fill(username)
      await panel.locator('#login-password').fill(password)
      await panel.locator('.mb-login-submit').click()
      await panel.getByRole('heading', { name: /Browsers|浏览器/ }).waitFor({ timeout: 60_000 })
      const afterLogin = JSON.parse(await readFile(runtime.settingsPath, 'utf8')) as Record<string, unknown>
      expect(afterLogin.sessionApiBaseUrl).toBe(target)

      // —— 恢复默认：再次清空会话 ——
      await panel.getByTestId('user-avatar-button').click()
      await panel.getByTestId('user-settings').click()
      await section.getByTestId('server-address-edit').click()
      await section.getByTestId('server-address-reset').click()
      await expect(panel.locator('#login-username')).toBeVisible({ timeout: 30_000 })
      await expect(loginServer.getByTestId('server-address-current')).toHaveText(builtIn)
      await expect(loginServer.getByTestId('server-address-kind')).toHaveText(/Default/)
    }
    finally {
      await electronApp?.close().catch(() => {})
      await new Promise<void>(resolve => otherServer.close(() => resolve()))
    }
  })
})
