import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { Locator } from '@playwright/test'
import { deleteBrowser, uniqueBrowserName, PROTOCOL_HEADERS } from './helpers/api.js'
import { createSharedBrowser, ensureThreeNodeAccounts } from './helpers/three-node-accounts.js'
import { hasRemoteNodeConfig } from './harness/config.js'
import { launchLocalNode, launchRemoteNodeByName, type E2eNode } from './harness/node.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const threeNodeReady = hasRemoteNodeConfig('ubuntu') && hasRemoteNodeConfig('macos')

/**
 * 三端联动：Windows（本机）+ Ubuntu + macOS 三套 Desktop 同时连同一个 API。
 * 模拟真实用户：A 启动 → B 接管 → C 再接管 → A 请求但被 C 拒绝。
 * 需要 e2e.config.local.json 同时配置 ubuntu 与 macos。
 */
test.describe('three-node handoff', () => {
  test.describe.configure({ mode: 'serial' })
  test.skip(!threeNodeReady, 'Configure both "ubuntu" and "macos" in e2e.config.local.json')

  async function stopIfRunning(node: E2eNode, browserId: string): Promise<void> {
    const row = node.panel.getByTestId(`browser-row-${browserId}`)
    const stop = row.getByTestId('browser-stop-button')
    if (await stop.isVisible().catch(() => false)) {
      await node.click(stop).catch(() => {})
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 }).catch(() => {})
    }
  }

  async function requestTakeover(node: E2eNode, row: Locator): Promise<void> {
    await node.click(row.getByTestId('browser-start-button'))
    await expect(node.panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 60_000 })
    await node.click(node.panel.getByTestId('takeover-request-button'))
    await expect(node.panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 30_000 })
  }

  /** 交接完成后确认锁由新持有者稳定持有，避免下一端在锁抖动时抢跑。 */
  async function waitForStableLock(
    runtime: Awaited<ReturnType<typeof loadRuntimeState>>,
    accessToken: string,
    browserId: string,
    stableMs = 3_000,
  ): Promise<void> {
    const deadline = Date.now() + 60_000
    let heldSince = 0
    while (Date.now() < deadline) {
      const res = await fetch(`${runtime.apiBaseUrl}/api/sync/lock/${browserId}`, {
        headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${accessToken}` },
      }).catch(() => null)
      const body = res?.ok ? await res.json() as { locked?: boolean } : null
      if (body?.locked) {
        if (!heldSince)
          heldSince = Date.now()
        if (Date.now() - heldSince >= stableMs)
          return
      }
      else {
        heldSince = 0
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    throw new Error(`lock for ${browserId} did not stay held for ${stableMs}ms`)
  }

  test('A starts → B takes over → C takes over → A is declined', async () => {
    test.setTimeout(600_000)

    const runtime = await loadRuntimeState()
    const accounts = await ensureThreeNodeAccounts(runtime.apiBaseUrl)
    const client = accounts.a
    const browserName = uniqueBrowserName('e2e-three-node')
    const created = await createSharedBrowser(runtime.apiBaseUrl, accounts, browserName)
    const browserId = created.id

    let nodeA: E2eNode | undefined
    let nodeB: E2eNode | undefined
    let nodeC: E2eNode | undefined

    try {
      await writeDesktopSettings(runtime, client)
      nodeA = await launchLocalNode({
        runtime,
        cdpPort: 19_600 + Math.floor(Math.random() * 30),
        desktopRoot,
        launcher: 'fake',
      })
      nodeB = await launchRemoteNodeByName('ubuntu', { accessToken: accounts.b.accessToken })
      nodeC = await launchRemoteNodeByName('macos', { accessToken: accounts.c.accessToken })

      for (const node of [nodeA, nodeB, nodeC])
        await expect(node.panel.getByTestId(`browser-row-${browserId}`)).toBeVisible({ timeout: 90_000 })
      console.log('[3node] all panels up')

      const rowA = nodeA.panel.getByTestId(`browser-row-${browserId}`)
      const rowB = nodeB.panel.getByTestId(`browser-row-${browserId}`)
      const rowC = nodeC.panel.getByTestId(`browser-row-${browserId}`)

      // A 启动并持有锁
      await nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })
      console.log('[3node] A started')

      // B 请求接管 → A 同意 → B 自动启动
      await requestTakeover(nodeB, rowB)
      await expect(nodeA.panel.getByTestId('takeover-incoming')).toBeVisible({ timeout: 60_000 })
      await nodeA.click(nodeA.panel.getByTestId('takeover-approve-button'))
      await expect(rowB.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
      await expect(rowA.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      await waitForStableLock(runtime, client.accessToken, browserId)
      await expect(rowB.getByTestId('browser-stop-button')).toBeVisible()
      console.log('[3node] A → B')

      // C 请求接管 → B 同意 → C 自动启动
      await requestTakeover(nodeC, rowC)
      await expect(nodeB.panel.getByTestId('takeover-incoming')).toBeVisible({ timeout: 60_000 })
      await nodeB.click(nodeB.panel.getByTestId('takeover-approve-button'))
      await expect(rowC.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
      await expect(rowB.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 })
      await waitForStableLock(runtime, client.accessToken, browserId)
      await expect(rowC.getByTestId('browser-stop-button')).toBeVisible()
      console.log('[3node] B → C')

      // A 再请求 → C 拒绝 → A 显示拒绝，C 保持持有
      await requestTakeover(nodeA, rowA)
      await expect(nodeC.panel.getByTestId('takeover-incoming')).toBeVisible({ timeout: 60_000 })
      await nodeC.click(nodeC.panel.getByTestId('takeover-decline-button'))
      await expect(nodeA.panel.getByTestId('takeover-declined')).toBeVisible({ timeout: 60_000 })
      await expect(rowC.getByTestId('browser-stop-button')).toBeVisible()
      console.log('[3node] C declined A')

      await stopIfRunning(nodeC, browserId)
    }
    finally {
      await nodeA?.close().catch(() => {})
      await nodeB?.close().catch(() => {})
      await nodeC?.close().catch(() => {})
      await fetch(`${runtime.apiBaseUrl}/api/sync/lock/force-release`, {
        method: 'POST',
        headers: { ...PROTOCOL_HEADERS, 'Content-Type': 'application/json', Authorization: `Bearer ${client.accessToken}` },
        body: JSON.stringify({ browserId, reason: 'e2e-three-node-cleanup' }),
      }).catch(() => {})
      await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
    }
  })
})
