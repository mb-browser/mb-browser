import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { createBrowser, deleteBrowser, freshClientLogin, loginAdmin, uniqueBrowserName, updateBrowserConfig, PROTOCOL_HEADERS } from './helpers/api.js'
import { hasRemoteNodeConfig } from './harness/config.js'
import { launchLocalNode, launchRemoteNodeFromConfig, type E2eNode } from './harness/node.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const remoteReady = hasRemoteNodeConfig()

/** 双端场景：nodeA = 本机；nodeB = 远端（SSH + CDP）。 */
test.describe('two-node takeover', () => {
  test.describe.configure({ mode: 'serial' })
  test.skip(!remoteReady, 'Configure e2e.config.local.json (or E2E_REMOTE_SSH) to run the two-node suite')

  async function stopIfRunning(node: E2eNode, browserId: string): Promise<void> {
    const row = node.panel.getByTestId(`browser-row-${browserId}`)
    const stop = row.getByTestId('browser-stop-button')
    if (await stop.isVisible().catch(() => false)) {
      await node.click(stop).catch(() => {})
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 }).catch(() => {})
    }
  }

  async function launchPair(): Promise<{
    runtime: Awaited<ReturnType<typeof loadRuntimeState>>
    client: Awaited<ReturnType<typeof freshClientLogin>>
    browserId: string
    browserName: string
    nodeA: E2eNode
    nodeB: E2eNode
  }> {
    const runtime = await loadRuntimeState()
    const client = await freshClientLogin(runtime.apiBaseUrl)
    const browserName = uniqueBrowserName()
    const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
    // 本 spec 只验证锁/接管语义，与地理指纹无关。固定 manual geo，避免 auto_lookup 在
    // 无外网的测试机（离线 VM/CI）上因 geo provider 不可达而中止启动。
    await updateBrowserConfig(runtime.apiBaseUrl, client.accessToken, created.id, {
      geoMode: 'manual',
      timezone: 'Etc/UTC',
      locale: 'en-US',
    })
    await writeDesktopSettings(runtime, client)

    const nodeA = await launchLocalNode({
      runtime,
      cdpPort: 19_600 + Math.floor(Math.random() * 40),
      desktopRoot,
      launcher: 'fake',
    })
    const nodeB = await launchRemoteNodeFromConfig({ accessToken: client.accessToken })

    for (const node of [nodeA, nodeB])
      await expect(node.panel.getByTestId(`browser-row-${created.id}`)).toBeVisible({ timeout: 90_000 })

    return { runtime, client, browserId: created.id, browserName, nodeA, nodeB }
  }

  async function cleanup(pair: {
    runtime: Awaited<ReturnType<typeof loadRuntimeState>>
    client: Awaited<ReturnType<typeof freshClientLogin>>
    browserId: string
    nodeA?: E2eNode
    nodeB?: E2eNode
  }): Promise<void> {
    await pair.nodeA?.close().catch(() => {})
    await pair.nodeB?.close().catch(() => {})
    await fetch(`${pair.runtime.apiBaseUrl}/api/sync/lock/force-release`, {
      method: 'POST',
      headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json', Authorization: `Bearer ${pair.client.accessToken}` },
      body: JSON.stringify({ browserId: pair.browserId, reason: 'e2e-two-node-cleanup' }),
    }).catch(() => {})
    const fresh = await freshClientLogin(pair.runtime.apiBaseUrl).catch(() => null)
    if (fresh)
      await deleteBrowser(pair.runtime.apiBaseUrl, fresh.accessToken, pair.browserId).catch(() => {})
  }

  test('A approves, closes and uploads; B starts automatically', async () => {
    test.setTimeout(420_000)
    const pair = await launchPair()
    console.log('[S6a] pair up')
    try {
      const rowA = pair.nodeA.panel.getByTestId(`browser-row-${pair.browserId}`)
      const rowB = pair.nodeB.panel.getByTestId(`browser-row-${pair.browserId}`)

      await pair.nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })
      console.log('[S6a] A started')

      await pair.nodeB.click(rowB.getByTestId('browser-start-button'))
      console.log('[S6a] B start clicked')
      await expect(pair.nodeB.panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 60_000 })
      await pair.nodeB.click(pair.nodeB.panel.getByTestId('takeover-request-button'))
      await expect(pair.nodeB.panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 30_000 })
      console.log('[S6a] B waiting')

      // A 端 fast timings 轮询 1s → 决策条
      await expect(pair.nodeA.panel.getByTestId('takeover-incoming')).toBeVisible({ timeout: 60_000 })
      console.log('[S6a] A got incoming')
      await pair.nodeA.click(pair.nodeA.panel.getByTestId('takeover-approve-button'))
      console.log('[S6a] A approved')

      // A 关闭上传释放锁；B 自动拉起
      await expect(rowB.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
      console.log('[S6a] B started')
      await expect(rowA.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      console.log('[S6a] A stopped')

      await stopIfRunning(pair.nodeB, pair.browserId)
    }
    finally {
      await cleanup(pair)
    }
  })

  test('A declines; B shows declined and the lock is unchanged', async () => {
    const pair = await launchPair()
    try {
      const rowA = pair.nodeA.panel.getByTestId(`browser-row-${pair.browserId}`)
      const rowB = pair.nodeB.panel.getByTestId(`browser-row-${pair.browserId}`)

      await pair.nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })
      console.log('[S6b] A started')

      await pair.nodeB.click(rowB.getByTestId('browser-start-button'))
      console.log('[S6b] B start clicked')
      await expect(pair.nodeB.panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 60_000 })
      await pair.nodeB.click(pair.nodeB.panel.getByTestId('takeover-request-button'))
      await expect(pair.nodeB.panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 30_000 })

      await expect(pair.nodeA.panel.getByTestId('takeover-incoming')).toBeVisible({ timeout: 60_000 })
      await pair.nodeA.click(pair.nodeA.panel.getByTestId('takeover-decline-button'))

      await expect(pair.nodeB.panel.getByTestId('takeover-declined')).toBeVisible({ timeout: 60_000 })
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible()

      await stopIfRunning(pair.nodeA, pair.browserId)
    }
    finally {
      await cleanup(pair)
    }
  })

  test('admin force release; B starts and A marks lockLost', async () => {
    const pair = await launchPair()
    try {
      const rowA = pair.nodeA.panel.getByTestId(`browser-row-${pair.browserId}`)
      const rowB = pair.nodeB.panel.getByTestId(`browser-row-${pair.browserId}`)

      await pair.nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      const admin = await loginAdmin(
        pair.runtime.apiBaseUrl,
        process.env.E2E_USERNAME ?? 'admin',
        process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
      )
      const released = await fetch(`${pair.runtime.apiBaseUrl}/api/sync/lock/force-release`, {
        method: 'POST',
        headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json', Authorization: `Bearer ${admin.accessToken}` },
        body: JSON.stringify({ browserId: pair.browserId, reason: 'e2e-two-node-force' }),
      })
      expect(released.status).toBe(200)

      // A 端下一次续期收到 lock_lost → 徽标出现（fast heartbeat 2s）
      await expect(rowA.getByTestId('lock-lost-badge')).toBeVisible({ timeout: 30_000 })

      // B 直接启动（锁已释放）
      await pair.nodeB.click(rowB.getByTestId('browser-start-button'))
      await expect(rowB.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })

      // A 关闭时不上传（lockLost 安全降级）
      await stopIfRunning(pair.nodeA, pair.browserId)
      await expect(rowB.getByTestId('browser-stop-button')).toBeVisible()

      await stopIfRunning(pair.nodeB, pair.browserId)
    }
    finally {
      await cleanup(pair)
    }
  })
})
