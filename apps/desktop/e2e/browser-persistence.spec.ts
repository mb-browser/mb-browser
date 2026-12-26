import { existsSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName } from './helpers/api.js'
import { connectCloakBrowser } from './helpers/cdp.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import {
  assertSiteDataRestored,
  seedSiteData,
  servePersistencePage,
} from './helpers/persistence-page.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

/**
 * 真实站点数据持久化：本地 HTTP 页写入 Cookie（含 HttpOnly）、localStorage、IndexedDB，
 * 停止并同步后重启同一个 Browser，断言三份数据都还在（不只是标签页 URL 恢复）。
 * 只用本地 127.0.0.1 服务，不依赖外网。
 */
test.describe('desktop browser data persistence e2e', () => {
  test('cookies (incl. HttpOnly), localStorage and IndexedDB survive stop → sync → restart', async () => {
    test.setTimeout(360_000)

    const runtime = await loadRuntimeState()
    const cdpPort = await allocateFreePort()
    const browserName = uniqueBrowserName('e2e-persist')
    const token = `mbp${Date.now()}`
    const server = await servePersistencePage()
    let browserId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined
    let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined
    let backupDir: string | undefined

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

      // 第一次启动：写入站点数据
      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      cloakBrowser = await connectCloakBrowser(cdpPort)
      await seedSiteData(cloakBrowser, server.seedUrl(token), token)
      console.log('[persist] seeded cookies + localStorage + IndexedDB')

      // 停止 → 等同步上传完成、启动按钮恢复（遵守 不能抢跑重启）
      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByRole('button', { name: /^Syncing/ })).toBeHidden({ timeout: 180_000 })
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      // 同步摘要渲染在状态标签旁的 detail 文案里（.mb-status 只放 Stopped 等主标签）
      await expect(row).toContainText(/(Last: (?:full|incremental)|上次：(?:全量|增量))/, { timeout: 30_000 })

      // 磁盘层证据：profile 里确实落了 Cookie / Local Storage / IndexedDB
      const profileDir = join(runtime.browsersDir, browserId)
      // Chromium 96+ 把 Cookie 库放在 Default/Network/Cookies，旧版本在 Default/Cookies
      const cookieDb = ['Default/Network/Cookies', 'Default/Cookies'].map(rel => join(profileDir, rel)).find(existsSync)
      expect(cookieDb, 'profile 缺少 Cookie 数据库').toBeTruthy()
      for (const rel of ['Default/Local Storage', 'Default/IndexedDB']) {
        expect(existsSync(join(profileDir, rel)), `profile 缺少 ${rel}`).toBe(true)
      }
      console.log('[persist] profile files on disk verified')

      // 移走本地 profile，逼第二次启动走「云端全量拉取」恢复，证明数据真的经同步往返而非仅留在磁盘目录
      backupDir = `${profileDir}-local-backup`
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
      await rename(profileDir, backupDir)
      expect(existsSync(profileDir), '本地 profile 应已移走').toBe(false)
      console.log('[persist] local profile moved aside; restart must restore from cloud')

      // 第二次启动：同一 Browser 重启，验证数据恢复
      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      cloakBrowser = await connectCloakBrowser(cdpPort)
      await assertSiteDataRestored(cloakBrowser, server.url, token)
      console.log('[persist] cookies + localStorage + IndexedDB restored after restart')

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 })
    }
    finally {
      await cloakBrowser?.close().catch(() => {})
      await electronApp?.close().catch(() => {})
      await server.close().catch(() => {})
      if (backupDir)
        await rm(backupDir, { recursive: true, force: true }).catch(() => {})
      if (browserId) {
        const client = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
        if (client)
          await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
      }
    }
  })
})