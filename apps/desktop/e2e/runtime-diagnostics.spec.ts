import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import {
  createBrowser,
  deleteBrowser,
  freshClientLogin,
  loginAdmin,
  uniqueBrowserName,
  updateBrowserConfig,
  PROTOCOL_HEADERS,
} from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { createProxyProfile, deleteProxyProfile } from './helpers/proxy-profiles-api.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

/**
 * ADR-021 修订（检测与诊断）：设置面板「本机运行环境」与配置面板「测试代理档案」。
 * 不需要真实节点：endpoint 档案指向本机一个没人监听的端口，测试应停在「连接节点」；
 * core 档案在没有随包内核的环境停在「内核文件」，有内核时停在「连接节点」。
 */
const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const DEAD_VLESS = 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:9?security=tls&sni=example.com'

test.describe.configure({ mode: 'serial' })

test.describe('desktop runtime diagnostics e2e', () => {
  test('runtime status in settings + staged proxy profile test', async () => {
    test.setTimeout(300_000)

    const runtime = await loadRuntimeState()
    const admin = await loginAdmin(
      runtime.apiBaseUrl,
      process.env.E2E_USERNAME ?? 'admin',
      process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
    )
    const client = await freshClientLogin(runtime.apiBaseUrl)
    const browserName = uniqueBrowserName('e2e-diagnostics')
    const suffix = randomUUID().slice(0, 8)
    const deadPort = await allocateFreePort()
    let browserId: string | undefined
    const profileIds: string[] = []
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

    try {
      const endpoint = await createProxyProfile(runtime.apiBaseUrl, admin.accessToken, {
        name: `e2e-dead-endpoint-${suffix}`,
        kind: 'endpoint',
        config: { server: `http://127.0.0.1:${deadPort}` },
      })
      profileIds.push(endpoint.id)
      const core = await createProxyProfile(runtime.apiBaseUrl, admin.accessToken, {
        name: `e2e-dead-core-${suffix}`,
        kind: 'core',
        config: { protocol: 'vless', link: DEAD_VLESS },
      })
      profileIds.push(core.id)

      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id
      await updateBrowserConfig(runtime.apiBaseUrl, client.accessToken, browserId, { proxyProfileId: endpoint.id })

      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({ runtime, cdpPort: await allocateFreePort(), desktopRoot })
      const panel = await waitForHomePage(electronApp)

      // —— 设置 → 本机运行环境：打开即自动检测，两项都给出四种状态之一 ——
      await panel.getByTestId('user-avatar-button').click()
      await panel.getByTestId('user-settings').click()
      const runtimeSection = panel.getByTestId('settings-runtime-status')
      await expect(runtimeSection).toBeVisible({ timeout: 30_000 })
      const proxyCore = runtimeSection.getByTestId('settings-runtime-proxy_core')
      const browserCore = runtimeSection.getByTestId('settings-runtime-browser_core')
      await expect(proxyCore).toHaveAttribute('data-state', /^(ok|missing|mismatch|unsupported)$/, { timeout: 60_000 })
      await expect(browserCore).toHaveAttribute('data-state', /^(ok|missing|mismatch|unsupported)$/, { timeout: 120_000 })
      const proxyCoreState = await proxyCore.getAttribute('data-state')
      await runtimeSection.getByTestId('settings-runtime-refresh').click()
      await expect(proxyCore).toHaveAttribute('data-state', proxyCoreState!, { timeout: 60_000 })
      await panel.keyboard.press('Escape')
      await expect(runtimeSection).toBeHidden()

      // —— 配置面板：测试 endpoint 档案 → 卡在「连接节点」 ——
      const row = panel.getByTestId(`browser-row-${browserId}`)
      await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })
      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-settings').click()
      const dialog = panel.getByTestId('browser-edit-dialog')
      await expect(dialog).toBeVisible({ timeout: 30_000 })
      const testButton = dialog.getByTestId('proxy-profile-test')
      await testButton.scrollIntoViewIfNeeded()
      await expect(testButton).toBeEnabled({ timeout: 30_000 })
      await testButton.click()
      const result = dialog.getByTestId('proxy-profile-test-result')
      await expect(result).toBeVisible({ timeout: 90_000 })
      await expect(result).toHaveAttribute('data-ok', 'false')
      await expect(result).toHaveAttribute('data-failed-stage', 'node_connect')

      // 下拉改成另一个档案但未保存：按钮禁用并提示先保存
      await dialog.getByTestId('proxy-profile-select').selectOption(core.id)
      await expect(testButton).toBeDisabled()
      await expect(dialog.getByTestId('proxy-profile-test-save-first')).toBeVisible()
      await expect(result).toBeHidden()

      // 保存后测 core 档案：没有内核 → 内核文件；有内核 → 连接节点（127.0.0.1:9 无人监听）
      // 编辑弹窗里配置面板是嵌入模式，由弹窗统一保存，保存后弹窗关闭；重新打开再测
      await dialog.getByTestId('browser-dialog-save').click()
      await expect(dialog).toBeHidden({ timeout: 30_000 })
      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-settings').click()
      await expect(dialog).toBeVisible({ timeout: 30_000 })
      await testButton.scrollIntoViewIfNeeded()
      await expect(testButton).toBeEnabled({ timeout: 30_000 })
      await testButton.click()
      await expect(result).toBeVisible({ timeout: 90_000 })
      await expect(result).toHaveAttribute('data-ok', 'false')
      const expectedStage = proxyCoreState === 'missing' ? 'core_binary' : 'node_connect'
      await expect(result).toHaveAttribute('data-failed-stage', expectedStage)

      // —— 每次测试都记一条 purpose=test 的取凭据审计 ——
      const auditRes = await fetch(
        `${runtime.apiBaseUrl}/api/admin/audit?source=access&action=proxy_credentials_read&browserId=${browserId}`,
        { headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${admin.accessToken}` } },
      )
      expect(auditRes.ok).toBe(true)
      const audits = await auditRes.json() as Array<{ details: { purpose?: string, profileId?: string } | null }>
      const testReads = audits.filter(entry => entry.details?.purpose === 'test')
      expect(testReads.map(entry => entry.details?.profileId).sort()).toEqual([core.id, endpoint.id].sort())
    }
    finally {
      await electronApp?.close().catch(() => {})
      if (browserId)
        await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
      for (const id of profileIds)
        await deleteProxyProfile(runtime.apiBaseUrl, admin.accessToken, id).catch(() => {})
    }
  })
})
