import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName } from './helpers/api.js'
import { browseExampleSite, connectCloakBrowser, waitForRestoredUrl } from './helpers/cdp.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

test.describe('desktop browser sync e2e', () => {
  test('launch → browse → stop → start restores session and sync status', async () => {
    test.setTimeout(300_000)

    const runtime = await loadRuntimeState()
    const cdpPort = await allocateFreePort()
    const browserName = uniqueBrowserName()
    let browserId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined
    let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined

    try {
      const client = await freshClientLogin(runtime.apiBaseUrl)
      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id

      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort,
        desktopRoot,
      })

      const panel = await waitForHomePage(electronApp)
      const row = panel.getByTestId(`browser-row-${browserId}`)

      await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })
      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      cloakBrowser = await connectCloakBrowser(cdpPort)
      await browseExampleSite(cloakBrowser)

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByRole('button', { name: /^Syncing/ })).toBeHidden({ timeout: 180_000 })
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })

// 徽标显示实例状态（Stopped），同步摘要渲染在同一单元格的 detail 行列里（.mb-status 父级 <div>）
      const syncStatus = row.getByTestId(`browser-sync-status-${browserId}`).locator('xpath=..')
      await expect(syncStatus).toContainText(/(Last: (?:full|incremental)|上次：(?:全量|增量))/, { timeout: 30_000 })
      await expect(syncStatus).not.toContainText(/No cloud sync yet|尚无云端同步/)

      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      cloakBrowser = await connectCloakBrowser(cdpPort)
      await waitForRestoredUrl(cloakBrowser, 'example.com', 30_000)

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 })
      await expect(row).toContainText(/(bundle \d|objects|个对象)/i)
    }
    finally {
      await cloakBrowser?.close().catch(() => {})
      await electronApp?.close().catch(() => {})
      if (browserId) {
        const client = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
        if (client)
          await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
      }
    }
  })
})
