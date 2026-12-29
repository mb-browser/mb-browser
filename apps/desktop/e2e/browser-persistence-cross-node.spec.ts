import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName, updateBrowserConfig, PROTOCOL_HEADERS } from './helpers/api.js'
import { connectCloakBrowser } from './helpers/cdp.js'
import {
  assertSiteDataRestored,
  seedSiteData,
  servePersistencePage,
} from './helpers/persistence-page.js'
import { allocateFreePort } from './helpers/ports.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'
import { hasRemoteNodeConfig } from './harness/config.js'
import { launchLocalNode, launchRemoteNodeByName, type E2eNode } from './harness/node.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const ubuntuReady = hasRemoteNodeConfig('ubuntu')

/**
 * 跨节点站点数据持久化（Windows → Ubuntu）：
 * 1. Windows 本机真实 CloakBrowser 写入 Cookie（含 HttpOnly）、localStorage、IndexedDB；
 * 2. 停止并等同步上传完成；
 * 3. 在 Ubuntu 节点启动同一个 Browser（真实 CloakBrowser），从云端拉取 profile + portable storageState；
 * 4. 通过 SSH -L 隧道连 Ubuntu 浏览器 CDP，经 SSH -R 反向转发访问 Windows 上的探针页；
 * 5. 断言三份数据在 Linux 浏览器里都恢复，且确实走了跨 OS portable auth 注入。
 *
 * 需要 e2e.config.local.json 配置 ubuntu 节点（见 docs/runbooks/e2e-two-node.md）。
 */
test.describe('desktop browser data persistence across nodes', () => {
  test.skip(!ubuntuReady, 'Configure "ubuntu" in e2e.config.local.json to run')
  test.setTimeout(600_000)

  test('site data seeded on Windows is restored on Ubuntu via cloud sync', async () => {
    const runtime = await loadRuntimeState()
    const cdpPort = await allocateFreePort()
    const browserName = uniqueBrowserName('e2e-persist-cross')
    const token = `mbx${Date.now()}`
    const server = await servePersistencePage()
    let browserId: string | undefined
    let local: E2eNode | undefined
    let remote: E2eNode | undefined
    let localBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined
    let remoteBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined

    try {
      const client = await freshClientLogin(runtime.apiBaseUrl)
      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id
      // 固定 manual geo：本 spec 验证跨 OS 数据持久化，不依赖公网 geo provider；
      // 否则无外网的远端节点会在 auto_lookup 阶段中止启动。
      await updateBrowserConfig(runtime.apiBaseUrl, client.accessToken, browserId, {
        geoMode: 'manual',
        timezone: 'Etc/UTC',
        locale: 'en-US',
      })

      // ---------- Windows 节点：写入站点数据并上传 ----------
      await writeDesktopSettings(runtime, client)
      local = await launchLocalNode({ runtime, cdpPort, desktopRoot, launcher: 'real' })
      const localRow = local.panel.getByTestId(`browser-row-${browserId}`)
      await expect(localRow.getByText(browserName)).toBeVisible({ timeout: 60_000 })

      await local.click(localRow.getByTestId('browser-start-button'))
      await expect(localRow.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      localBrowser = await connectCloakBrowser(cdpPort)
      await seedSiteData(localBrowser, server.seedUrl(token), token)
      console.log('[persist-cross] Windows seeded cookies + localStorage + IndexedDB')

      await local.click(localRow.getByTestId('browser-stop-button'))
      await expect(localRow.getByRole('button', { name: /^Syncing/ })).toBeHidden({ timeout: 180_000 })
      await expect(localRow.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      await expect(localRow).toContainText(/(Last: (?:full|incremental)|上次：(?:全量|增量))/, { timeout: 30_000 })
      console.log('[persist-cross] Windows stop + sync upload complete')

      await localBrowser.close().catch(() => {})
      localBrowser = undefined
      await local.close().catch(() => {})
      local = undefined

      // ---------- Ubuntu 节点：真实 CloakBrowser 从云端恢复 ----------
      remote = await launchRemoteNodeByName('ubuntu', {
        accessToken: client.accessToken,
        realLauncher: true,
        cloakCdp: true,
        reversePorts: [server.port],
      })
      const remoteRow = remote.panel.getByTestId(`browser-row-${browserId}`)
      await expect(remoteRow.getByText(browserName)).toBeVisible({ timeout: 90_000 })
      console.log('[persist-cross] Ubuntu desktop up, browser row visible')

      await remote.click(remoteRow.getByTestId('browser-start-button'))
      await expect(remoteRow.getByTestId('browser-stop-button')).toBeVisible({ timeout: 180_000 })
      // stop 按钮在 starting（拉取/启动中）阶段就可能出现；必须等实例真正 running，
      // 否则会在 bundle 还没拉完时就检查 portable auth 标记
      await expect.poll(async () => {
        const list = await remote.panel.evaluate(() => window.mbBrowser.getRunningInstances())
        return list.find(item => item.browserId === browserId)?.status
      }, { timeout: 180_000, message: 'Ubuntu 端浏览器实例应进入 running' }).toBe('running')
      console.log('[persist-cross] Ubuntu browser running')

      // 跨 OS 应走 portable auth：隔离 Windows 密文 Cookie + 注入云端 storageState
      const instances = await remote.panel.evaluate(() => window.mbBrowser.getRunningInstances())
      const instance = instances.find(item => item.browserId === browserId)
      expect(instance, 'Ubuntu 端应存在运行实例').toBeTruthy()
      expect(instance?.portableAuthRestored, 'Ubuntu 端应标记已跨 OS 恢复登录').toBe(true)
      console.log('[persist-cross] portable auth restored flag set')

      expect(remote.cloakCdpPort, '远端 cloakCdp 隧道端口缺失').toBeTruthy()
      remoteBrowser = await connectCloakBrowser(remote.cloakCdpPort!)
      // server.url 指向 127.0.0.1:<port>；Ubuntu 浏览器经 -R 反向隧道访问 Windows 探针页
      await assertSiteDataRestored(remoteBrowser, server.url, token)
      console.log('[persist-cross] cookies + localStorage + IndexedDB restored on Ubuntu')

      await remote.click(remoteRow.getByTestId('browser-stop-button'))
      await expect(remoteRow.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 })
    }
    finally {
      await remoteBrowser?.close().catch(() => {})
      await localBrowser?.close().catch(() => {})
      await remote?.close().catch(() => {})
      await local?.close().catch(() => {})
      await server.close().catch(() => {})
      if (browserId) {
        const fresh = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
        if (fresh) {
          await fetch(`${runtime.apiBaseUrl}/api/sync/lock/force-release`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${fresh.accessToken}` },
            body: JSON.stringify({ browserId, reason: 'e2e-persist-cross-cleanup' }),
          }).catch(() => {})
          await deleteBrowser(runtime.apiBaseUrl, fresh.accessToken, browserId).catch(() => {})
        }
      }
    }
  })
})