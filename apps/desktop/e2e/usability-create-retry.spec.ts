import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { freshClientLogin, uniqueBrowserName, PROTOCOL_HEADERS } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test('create flow keeps one browser when metadata save fails once', async () => {
  test.setTimeout(120_000)
  const runtime = await loadRuntimeState()
  const client = await freshClientLogin(runtime.apiBaseUrl)
  await writeDesktopSettings(runtime, client)
  const name = uniqueBrowserName('usability-create-retry')

  const app = await launchDesktopApp({
    runtime,
    cdpPort: await allocateFreePort(),
    desktopRoot,
    launcher: 'fake',
    env: { MB_BROWSER_E2E_FAIL_METADATA_ONCE: '1' },
  })
  try {
    const page = await waitForHomePage(app)
    await page.getByTestId('browser-create-button').click()
    const dialog = page.getByTestId('browser-create-dialog')
    await dialog.getByTestId('browser-create-name').fill(name)

    await dialog.getByTestId('browser-dialog-save').click()
    await expect(dialog.getByTestId('browser-dialog-partial')).toBeVisible({ timeout: 10_000 })
    await dialog.getByTestId('browser-dialog-save').click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    await expect(page.getByText(name, { exact: true })).toBeVisible()

    const res = await fetch(`${runtime.apiBaseUrl}/api/browsers`, {
      headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` },
    })
    const body = await res.json() as { items?: Array<{ name: string }> } | Array<{ name: string }>
    const items = Array.isArray(body) ? body : body.items ?? []
    expect(items.filter(item => item.name === name)).toHaveLength(1)
  }
  finally {
    await app.close().catch(() => {})
    const res = await fetch(`${runtime.apiBaseUrl}/api/browsers`, {
      headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` },
    })
    const body = await res.json() as { items?: Array<{ id: string, name: string }> } | Array<{ id: string, name: string }>
    const items = Array.isArray(body) ? body : body.items ?? []
    for (const item of items.filter(entry => entry.name === name))
      await fetch(`${runtime.apiBaseUrl}/api/browsers/${item.id}`, { method: 'DELETE', headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` } })
  }
})