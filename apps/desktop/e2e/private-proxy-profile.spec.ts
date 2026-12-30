import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { ProxyProfileSummary } from '@mb-browser/shared'
import { createBrowser, deleteBrowser, freshClientLogin, PROTOCOL_HEADERS, uniqueBrowserName } from './helpers/api.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { allocateFreePort } from './helpers/ports.js'
import { deleteProxyProfile } from './helpers/proxy-profiles-api.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

/**
 * ADR-021 修订：在 Desktop 配置面板新建 / 编辑 / 删除私有代理档案。
 * 不启动浏览器、不连节点：只验证对话框 → IPC → API 一路通，以及协议识别与绑定。
 */
const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const TROJAN = 'trojan://secret-pw@127.0.0.1:9?sni=example.com#e2e'

async function listProfiles(apiBaseUrl: string, token: string): Promise<ProxyProfileSummary[]> {
  const res = await fetch(`${apiBaseUrl}/api/proxy-profiles`, {
    headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
  })
  return res.json() as Promise<ProxyProfileSummary[]>
}

test('private proxy profile: create from a share link, bind, edit, delete', async () => {
  test.setTimeout(240_000)

  const runtime = await loadRuntimeState()
  const client = await freshClientLogin(runtime.apiBaseUrl)
  const name = uniqueBrowserName('e2e-private-proxy')
  const profileName = `${name}-node`
  let browserId: string | undefined
  let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined

  try {
    browserId = (await createBrowser(runtime.apiBaseUrl, client.accessToken, name)).id
    await writeDesktopSettings(runtime, client)
    electronApp = await launchDesktopApp({ runtime, cdpPort: await allocateFreePort(), desktopRoot })
    const panel = await waitForHomePage(electronApp)

    const row = panel.getByTestId(`browser-row-${browserId}`)
    await expect(row.getByText(name)).toBeVisible({ timeout: 60_000 })
    await row.getByTestId('browser-more-actions').click()
    await panel.getByTestId('browser-action-settings').click()
    const dialog = panel.getByTestId('browser-edit-dialog')
    await expect(dialog).toBeVisible({ timeout: 30_000 })

    // 没有任何自定义项时「高级：网络与指纹」默认折叠
    const advanced = dialog.getByTestId('browser-config-advanced')
    if (await advanced.getAttribute('open') === null)
      await advanced.locator('> summary').click()

    // —— 新建：粘贴 trojan 链接，自动识别协议；保存后下拉自动选中 ——
    const createButton = dialog.getByTestId('proxy-profile-create')
    await createButton.scrollIntoViewIfNeeded()
    await createButton.click()
    const profileDialog = panel.getByTestId('proxy-profile-dialog')
    await expect(profileDialog).toBeVisible()
    await profileDialog.getByTestId('proxy-profile-dialog-name').fill(profileName)
    await profileDialog.getByTestId('proxy-profile-dialog-link').fill(TROJAN)
    await expect(profileDialog.getByTestId('proxy-profile-dialog-protocol')).toContainText('trojan')
    await profileDialog.getByTestId('proxy-profile-dialog-submit').click()
    await expect(profileDialog).toBeHidden({ timeout: 30_000 })

    const created = (await listProfiles(runtime.apiBaseUrl, client.accessToken)).find(p => p.name === profileName)
    expect(created).toMatchObject({ kind: 'core', protocol: 'trojan', ownerUserId: expect.any(String) })
    const select = dialog.getByTestId('proxy-profile-select')
    await expect(select).toHaveValue(created!.id)
    await expect(dialog.getByTestId('proxy-profile-edit')).toBeVisible()

    // —— 保存配置 = 绑定；重新打开后仍选中 ——
    await dialog.getByTestId('browser-dialog-save').click()
    await expect(dialog).toBeHidden({ timeout: 30_000 })
    await row.getByTestId('browser-more-actions').click()
    await panel.getByTestId('browser-action-settings').click()
    await expect(dialog).toBeVisible({ timeout: 30_000 })
    await expect(select).toHaveValue(created!.id, { timeout: 30_000 })

    // —— 编辑：回显原链接，改名 ——
    await dialog.getByTestId('proxy-profile-edit').click()
    await expect(profileDialog.getByTestId('proxy-profile-dialog-link')).toHaveValue(TROJAN, { timeout: 30_000 })
    await profileDialog.getByTestId('proxy-profile-dialog-name').fill(`${profileName}-renamed`)
    await profileDialog.getByTestId('proxy-profile-dialog-submit').click()
    await expect(profileDialog).toBeHidden({ timeout: 30_000 })
    await expect(select.locator('option:checked')).toContainText(`${profileName}-renamed`)

    // —— 删除：确认后解除绑定、从列表消失 ——
    await dialog.getByTestId('proxy-profile-delete').click()
    await panel.getByTestId('confirm-dialog-action').click()
    await expect(select).toHaveValue('', { timeout: 30_000 })
    expect((await listProfiles(runtime.apiBaseUrl, client.accessToken)).some(p => p.id === created!.id)).toBe(false)
  }
  finally {
    await electronApp?.close().catch(() => {})
    const leftovers = (await listProfiles(runtime.apiBaseUrl, client.accessToken).catch(() => []))
      .filter(p => p.name.startsWith(profileName))
    for (const profile of leftovers)
      await deleteProxyProfile(runtime.apiBaseUrl, client.accessToken, profile.id).catch(() => {})
    if (browserId)
      await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
  }
})
