import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freshClientLogin, loginClient } from './helpers/api.js'
import { connectCloakBrowser, readBrowserLocaleHints } from './helpers/cdp.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { readExtensionMarker } from './helpers/probe-page.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

/**
 * D1 + R2 业务恢复验证（opt-in）：
 * 使用恢复后的 D1/R2 环境启动一个**已存在**的 Browser，验证扩展、代理、出口/geo 与 Stop。
 * 不创建/删除数据；由 scripts/d1-r2-restore-drill.mjs 编排。
 */
const browserId = process.env.E2E_RESTORE_BROWSER_ID?.trim() || ''
const browserName = process.env.E2E_RESTORE_BROWSER_NAME?.trim() || ''
const expectedCountry = process.env.E2E_PROXY_EXPECT_COUNTRY?.trim() || null
const expectedTimezone = process.env.E2E_PROXY_EXPECT_TIMEZONE?.trim() || null
const expectedLocale = process.env.E2E_PROXY_EXPECT_LOCALE?.trim() || null
const extensionProbeUrl = process.env.E2E_EXTENSION_PROBE_URL?.trim() || 'https://example.com/'
const restoreUsername = process.env.E2E_RESTORE_USERNAME?.trim() || ''
const restorePassword = process.env.E2E_RESTORE_PASSWORD?.trim() || ''
const skipStop = process.env.E2E_SKIP_STOP === '1'
const stopTimeoutMs = Number(process.env.E2E_STOP_TIMEOUT_MS ?? 180_000)
const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

test.describe('d1 r2 restore verification', () => {
  test.skip(!browserId, 'set E2E_RESTORE_BROWSER_ID to verify a restored Browser')

  test('restored Browser starts with restored extension and proxy', async () => {
    test.setTimeout(600_000)

    const runtime = await loadRuntimeState()
    const client = restoreUsername && restorePassword
      ? await loginClient(runtime.apiBaseUrl, restoreUsername, restorePassword)
      : await freshClientLogin(runtime.apiBaseUrl)
    await writeDesktopSettings(runtime, client)
    const cdpPort = await allocateFreePort()
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined
    let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined

    try {
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort,
        desktopRoot,
        launcher: 'real',
      })
      const panel = await waitForHomePage(electronApp)
      const row = panel.getByTestId(`browser-row-${browserId}`)
      await expect(row.getByText(browserName || browserId)).toBeVisible({ timeout: 60_000 })

      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-extensions').click()
      const extensionDialog = panel.getByTestId('browser-extensions-dialog')
      await expect(extensionDialog).toBeVisible({ timeout: 30_000 })
      await expect(extensionDialog.getByTestId('extension-risk-all_urls')).toBeVisible({ timeout: 30_000 })
      await extensionDialog.getByTestId('extensions-close').click()

      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeEnabled({ timeout: 240_000 })

      cloakBrowser = await connectCloakBrowser(cdpPort)
      expect(await readExtensionMarker(cloakBrowser, extensionProbeUrl)).toBe('MB-EXT-OK')

      const context = cloakBrowser.contexts()[0]
      if (!context)
        throw new Error('CloakBrowser context missing')
      const page = await context.newPage()
      let ipinfo: { ip?: string, country?: string }
      try {
        await page.goto('https://ipinfo.io/json', { waitUntil: 'domcontentloaded', timeout: 60_000 })
        ipinfo = JSON.parse(await page.evaluate(() => document.body?.innerText ?? ''))
      }
      finally {
        await page.close().catch(() => {})
      }

      expect(ipinfo.ip).toMatch(/^[0-9a-f:.]+$/i)
      if (expectedCountry)
        expect(ipinfo.country).toBe(expectedCountry)

      const hints = await readBrowserLocaleHints(cloakBrowser)
      if (expectedTimezone)
        expect(hints.timezone).toBe(expectedTimezone)
      if (expectedLocale)
        expect(hints.language).toBe(expectedLocale)

      if (!skipStop) {
        await row.getByTestId('browser-stop-button').click()
        await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: stopTimeoutMs })
      }
    }
    finally {
      await cloakBrowser?.close().catch(() => {})
      if (skipStop)
        await electronApp?.evaluate(({ app }) => app.exit(0)).catch(() => {})
      await electronApp?.close().catch(() => {})
    }
  })
})