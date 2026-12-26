import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import {
  createAdminBrowserTag,
  createBrowser,
  deleteAdminBrowserTag,
  deleteBrowser,
  freshClientLogin,
  loginAdmin,
  uniqueBrowserName,
  updateBrowserMetadata,
} from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const CDP_PORT = 19_350 + Math.floor(Math.random() * 50)
const E2E_NOTES = 'E2E metadata notes — CF hint example'
const E2E_TAG_LABEL = 'E2E Metadata Tag'

test.describe.configure({ mode: 'serial' })

test.describe('desktop browser metadata e2e', () => {
  test('API metadata update is visible in browser list and metadata panel', async () => {
    test.setTimeout(180_000)

    const runtime = await loadRuntimeState()
    const browserName = uniqueBrowserName('e2e-metadata')
    let browserId: string | undefined
    let tagId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

    try {
      const admin = await loginAdmin(runtime.apiBaseUrl, 'admin', 'IgNDM84KjGxrcWyT')
      const tag = await createAdminBrowserTag(runtime.apiBaseUrl, admin.accessToken, {
        slug: `e2e-meta-${Date.now()}`,
        label: E2E_TAG_LABEL,
        color: '#4488cc',
      })
      tagId = tag.id

      const client = await freshClientLogin(runtime.apiBaseUrl)
      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id

      const updated = await updateBrowserMetadata(
        runtime.apiBaseUrl,
        client.accessToken,
        browserId,
        {
          notes: E2E_NOTES,
          tagIds: [tag.id],
        },
      )
      expect(updated.notes).toBe(E2E_NOTES)
      expect(updated.tags.map(t => t.id)).toContain(tag.id)

      await writeDesktopSettings(runtime, client)
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort: CDP_PORT,
        desktopRoot,
      })

      const panel = await waitForHomePage(electronApp)
      const row = panel.getByTestId(`browser-row-${browserId}`)
      await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })
      await expect(row.getByText(E2E_NOTES)).toBeVisible()
      await expect(row.getByText(E2E_TAG_LABEL)).toBeVisible()

      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-settings').click()
      const dialog = panel.getByTestId('browser-edit-dialog')
      await expect(dialog).toBeVisible()
      await dialog.getByTestId('browser-tab-metadata').click()
      const metadataPanel = dialog.locator(`[data-testid="browser-metadata-${browserId}"]`)
      await expect(metadataPanel).toBeVisible()
      await expect(metadataPanel.locator('textarea')).toHaveValue(E2E_NOTES)
      await expect(metadataPanel.getByRole('button', { name: E2E_TAG_LABEL })).toBeVisible()
    }
    finally {
      await electronApp?.close().catch(() => {})
      if (browserId) {
        const client = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
        if (client)
          await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
      }
      if (tagId) {
        const admin = await loginAdmin(runtime.apiBaseUrl, 'admin', 'IgNDM84KjGxrcWyT').catch(() => null)
        if (admin)
          await deleteAdminBrowserTag(runtime.apiBaseUrl, admin.accessToken, tagId).catch(() => {})
      }
    }
  })
})
