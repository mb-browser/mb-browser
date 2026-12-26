import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, uniqueBrowserName } from './helpers/api.js'
import { hasRemoteNodeConfig } from './harness/config.js'
import { launchLocalNode, launchRemoteNodeFromConfig } from './harness/node.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const remoteReady = hasRemoteNodeConfig()

// 双端最小冒烟：只验证两个节点都能启动并看到同一个 Browser。
test('two-node smoke: both panels list the same browser', async () => {
  test.skip(!remoteReady, 'Configure e2e.config.local.json (or E2E_REMOTE_SSH) to run')
  test.setTimeout(240_000)

  const runtime = await loadRuntimeState()
  const client = await freshClientLogin(runtime.apiBaseUrl)
  const browserName = uniqueBrowserName()
  const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
  await writeDesktopSettings(runtime, client)

  let local: Awaited<ReturnType<typeof launchLocalNode>> | undefined
  let remote: Awaited<ReturnType<typeof launchRemoteNodeFromConfig>> | undefined
  try {
    console.log('[smoke] launching local node…')
    local = await launchLocalNode({
      runtime,
      cdpPort: 19_600 + Math.floor(Math.random() * 30),
      desktopRoot,
      launcher: 'fake',
    })
    console.log('[smoke] local up')
    await expect(local.panel.getByTestId(`browser-row-${created.id}`)).toBeVisible({ timeout: 60_000 })
    console.log('[smoke] local row visible')

    console.log('[smoke] launching remote node…')
    remote = await launchRemoteNodeFromConfig({ accessToken: client.accessToken })
    console.log('[smoke] remote up')
    await expect(remote.panel.getByTestId(`browser-row-${created.id}`)).toBeVisible({ timeout: 60_000 })
    console.log('[smoke] remote row visible')

    const localInstances = await local.panel.evaluate(() => window.mbBrowser.getRunningInstances())
    const remoteInstances = await remote.panel.evaluate(() => window.mbBrowser.getRunningInstances())
    console.log('[smoke] instances', JSON.stringify({ localInstances, remoteInstances }).slice(0, 400))
  }
  finally {
    await local?.close().catch(() => {})
    await remote?.close().catch(() => {})
    const fresh = await freshClientLogin(runtime.apiBaseUrl).catch(() => null)
    if (fresh)
      await deleteBrowser(runtime.apiBaseUrl, fresh.accessToken, created.id).catch(() => {})
  }
})
