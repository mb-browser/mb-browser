import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import {
  createBrowser,
  deleteBrowser,
  freshClientLogin,
  getBrowserConfig,
  uniqueBrowserName,
  updateBrowserConfig,
} from './helpers/api.js'
import { connectCloakBrowser, readBrowserLocaleHints } from './helpers/cdp.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const E2E_USER_AGENT = 'Mozilla/5.0 (E2E Browser Config Test)'
const E2E_TIMEZONE = 'America/Chicago'
const E2E_LOCALE = 'en-US'

test.describe.configure({ mode: 'serial' })

test.describe('desktop browser config e2e', () => {
  test('API config update applies on Start (manual timezone + user agent)', async () => {
    test.setTimeout(300_000)

    const runtime = await loadRuntimeState()
    const cdpPort = await allocateFreePort()
    const browserName = uniqueBrowserName('e2e-browser-config')
    let browserId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined
    let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined

    try {
      const client = await freshClientLogin(runtime.apiBaseUrl)
      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id

      const updated = await updateBrowserConfig(
        runtime.apiBaseUrl,
        client.accessToken,
        browserId,
        {
          userAgent: E2E_USER_AGENT,
          geoMode: 'manual',
          timezone: E2E_TIMEZONE,
          locale: E2E_LOCALE,
          humanize: false,
        },
      )
      expect(updated.configVersion).toBeGreaterThanOrEqual(1)
      expect(updated.geoMode).toBe('manual')
      expect(updated.timezone).toBe(E2E_TIMEZONE)

      const persisted = await getBrowserConfig(
        runtime.apiBaseUrl,
        client.accessToken,
        browserId,
      )
      expect(persisted.userAgent).toBe(E2E_USER_AGENT)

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
      const hints = await readBrowserLocaleHints(cloakBrowser)
      expect(hints.userAgent).toContain('E2E Browser Config Test')
      expect(hints.timezone).toBe(E2E_TIMEZONE)

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 })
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
