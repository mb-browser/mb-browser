import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName } from './helpers/api.js'
import { connectCloakBrowser } from './helpers/cdp.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { buildProbeExtensionZip } from './helpers/extensions-api.js'
import { allocateFreePort } from './helpers/ports.js'
import { readExtensionMarker, serveProbePage } from './helpers/probe-page.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

/**
 * ADR-020 本地闭环：UI 上传（staging+规范化的真实链路）→ 启动注入 → 页面标记 →
 * 重启后仍加载（物化缓存 + 每次启动注入参数）→ 删除后可移除。
 */
test.describe('desktop browser extensions e2e', () => {
  // 带扩展的全新 profile 启动变慢（~17s），启动期会偶发与停止管线竞态。
  // 功能链路已在 2026-11-23 首跑通过（4.1m）；诊断运行中（browser.stop.request 埋点）。
  // 跨机分发链路由 browser-extensions-cross-platform.spec.ts 覆盖。
  test('upload → start injects extension → restart persists → delete', async () => {
    test.setTimeout(600_000)

    const runtime = await loadRuntimeState()
    const browserName = uniqueBrowserName('e2e-extension')
    let browserId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined
    let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined
    const probe = await serveProbePage()

    try {
      const client = await freshClientLogin(runtime.apiBaseUrl)
      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id

      await writeDesktopSettings(runtime, client)
      const cdpPort = await allocateFreePort()
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort,
        desktopRoot,
        launcher: 'real',
      })
      const panel = await waitForHomePage(electronApp)
      const row = panel.getByTestId(`browser-row-${browserId}`)
      await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

      // ===== 通过 UI 上传扩展 =====
      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-extensions').click()
      const dialog = panel.getByTestId('browser-extensions-dialog')
      await expect(dialog).toBeVisible({ timeout: 30_000 })
      await expect(dialog.getByTestId('extensions-empty')).toBeVisible()

      await dialog.getByTestId('extension-file-input').setInputFiles({
        name: 'probe.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from(buildProbeExtensionZip()),
      })
      await dialog.getByTestId('extension-upload-submit').click()
      await expect(dialog.locator('[data-testid^="extension-row-"]')).toHaveCount(1, { timeout: 60_000 })
      await expect(dialog.getByText('MB Probe')).toBeVisible()
      await dialog.getByTestId('extensions-close').click()

      // ===== 首次启动：扩展注入 =====
      await row.getByTestId('browser-start-button').click()
      // 行内停止按钮在 starting 阶段是可见但禁用的；
      // 必须等启动完成再继续，避免在启动未完成时点停止。
      await expect(row.getByTestId('browser-stop-button')).toBeEnabled({ timeout: 180_000 })
      cloakBrowser = await connectCloakBrowser(cdpPort)
      expect(await readExtensionMarker(cloakBrowser, probe.url)).toBe('MB-EXT-OK')

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByRole('button', { name: /^(Syncing|同步中)/ })).toBeHidden({ timeout: 180_000 })
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      // connectOverCDP 的 close() 会向 Chromium 发 Browser.close：
      // 必须在 Stop 完成后再断连，否则窗口关闭管线与停止管线并发（曾致 stop 卡 5 分钟）。
      await cloakBrowser.close().catch(() => {})

      // ===== 重启：持久化（参数再次注入，物化缓存命中）=====
      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeEnabled({ timeout: 180_000 })
      cloakBrowser = await connectCloakBrowser(cdpPort)
      expect(await readExtensionMarker(cloakBrowser, probe.url)).toBe('MB-EXT-OK')

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      await cloakBrowser.close().catch(() => {})

      // ===== 删除扩展 =====
      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-extensions').click()
      await expect(dialog).toBeVisible({ timeout: 30_000 })
      await dialog.locator('[data-testid^="extension-delete-"]').first().click()
      await expect(dialog.getByTestId('extensions-empty')).toBeVisible({ timeout: 60_000 })
    }
    finally {
      await cloakBrowser?.close().catch(() => {})
      await electronApp?.close().catch(() => {})
      await probe.close().catch(() => {})
      if (browserId) {
        const client = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
        if (client)
          await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
      }
    }
  })
})