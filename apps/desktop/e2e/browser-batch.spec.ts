import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser } from '@mb-browser/shared'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const CDP_PORT = 19_450 + Math.floor(Math.random() * 50)
const BATCH_SIZE = 2

test.describe.configure({ mode: 'serial' })

test.describe('desktop browser batch e2e', () => {
  test('multi-select starts and stops several browsers', async () => {
    test.setTimeout(600_000)

    const runtime = await loadRuntimeState()
    const browsers: Browser[] = []
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

    try {
      const client = await freshClientLogin(runtime.apiBaseUrl)
      const stamp = Date.now()
      for (let i = 1; i <= BATCH_SIZE; i++) {
        browsers.push(await createBrowser(
          runtime.apiBaseUrl,
          client.accessToken,
          `e2e-batch-${stamp}-${i}`,
        ))
      }

      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort: CDP_PORT,
        desktopRoot,
        // 批量用例同时启动多个 Browser，固定调试端口会互相抢占；本用例不连 CDP
        env: { MB_BROWSER_E2E_CDP_PORT: '' },
      })

      const panel = await waitForHomePage(electronApp)
      const toolbar = panel.getByTestId('browser-batch-toolbar')
      const selectedLabel = panel.getByTestId('browser-batch-selected')

      // 列表里可能有其它 Browser（历史用例残留），用唯一前缀过滤后全选，计数才确定
      await panel.getByTestId('browser-search-filter').fill(`e2e-batch-${stamp}`)

      for (const browser of browsers) {
        const row = panel.getByTestId(`browser-row-${browser.id}`)
        await expect(row.getByText(browser.name)).toBeVisible({ timeout: 60_000 })
      }

      // 多选 → 工具栏出现并显示计数
      await panel.getByTestId(`browser-select-${browsers[0].id}`).check()
      await expect(toolbar).toBeVisible()
      await expect(selectedLabel).toContainText(String(1))

      // 全选 → 计数变为全部
      await panel.getByTestId('browser-batch-select-all').click()
      await expect(selectedLabel).toContainText(String(BATCH_SIZE))
      for (const browser of browsers)
        await expect(panel.getByTestId(`browser-select-${browser.id}`)).toBeChecked()

      // 清除选择 → 工具栏消失
      await panel.getByTestId('browser-batch-clear').click()
      await expect(toolbar).toBeHidden()

      // 批量启动
      for (const browser of browsers)
        await panel.getByTestId(`browser-select-${browser.id}`).check()
      await expect(panel.getByTestId('browser-batch-start')).toBeEnabled()
      await panel.getByTestId('browser-batch-start').click()

      for (const browser of browsers) {
        const row = panel.getByTestId(`browser-row-${browser.id}`)
        await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 300_000 })
      }
      // 批量结束会清空选择
      await expect(toolbar).toBeHidden({ timeout: 300_000 })

      // 批量停止
      for (const browser of browsers)
        await panel.getByTestId(`browser-select-${browser.id}`).check()
      await expect(panel.getByTestId('browser-batch-stop')).toBeEnabled()
      await panel.getByTestId('browser-batch-stop').click()
      // 批量停止需要二次确认（e41c884 起）
      await expect(panel.getByTestId('confirm-dialog')).toBeVisible()
      await panel.getByTestId('confirm-dialog-action').click()

      for (const browser of browsers) {
        const row = panel.getByTestId(`browser-row-${browser.id}`)
        await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 300_000 })
      }
      await expect(toolbar).toBeHidden({ timeout: 60_000 })
    }
    finally {
      await electronApp?.close().catch(() => {})
      const cleanup = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
      if (cleanup) {
        for (const browser of browsers)
          await deleteBrowser(runtime.apiBaseUrl, cleanup.accessToken, browser.id).catch(() => {})
      }
    }
  })
})
