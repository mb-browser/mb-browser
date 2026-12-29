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
 * 三端并发争抢：A 持有锁时，B（Ubuntu）与 C（macOS）同时请求接管。
 * 服务端只允许一个 decision 生效；A 同意后，另一个 pending 请求立即 expired。
 */
test.describe('three-node contention', () => {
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

  async function waitForWinner(
    nodeB: E2eNode,
    nodeC: E2eNode,
    browserId: string,
  ): Promise<{ winner: E2eNode, loser: E2eNode, winnerName: 'B' | 'C' }> {
    const rowB = nodeB.panel.getByTestId(`browser-row-${browserId}`)
    const rowC = nodeC.panel.getByTestId(`browser-row-${browserId}`)
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      const bRunning = await rowB.getByTestId('browser-stop-button').isVisible().catch(() => false)
      const cRunning = await rowC.getByTestId('browser-stop-button').isVisible().catch(() => false)
      if (bRunning && cRunning)
        throw new Error('both B and C started after a single approval')
      if (bRunning)
        return { winner: nodeB, loser: nodeC, winnerName: 'B' }
      if (cRunning)
        return { winner: nodeC, loser: nodeB, winnerName: 'C' }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    throw new Error('neither requester started after approval')
  }

  test('B and C race; one wins and the other expires', async () => {
    test.setTimeout(600_000)

    const runtime = await loadRuntimeState()
    const accounts = await ensureThreeNodeAccounts(runtime.apiBaseUrl)
    const client = accounts.a
    const browserName = uniqueBrowserName('e2e-three-contention')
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
      console.log('[3contention] all panels up')

      const rowA = nodeA.panel.getByTestId(`browser-row-${browserId}`)
      const rowB = nodeB.panel.getByTestId(`browser-row-${browserId}`)
      const rowC = nodeC.panel.getByTestId(`browser-row-${browserId}`)

      await nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 90_000 })
      console.log('[3contention] A started')

      // 同时点启动：两端都应收到 409 并出现请求接管
      await Promise.all([
        nodeB.click(rowB.getByTestId('browser-start-button')),
        nodeC.click(rowC.getByTestId('browser-start-button')),
      ])
      await expect(nodeB.panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 60_000 })
      await expect(nodeC.panel.getByTestId('takeover-request-button')).toBeVisible({ timeout: 60_000 })

      // 同时发起接管请求
      await Promise.all([
        nodeB.click(nodeB.panel.getByTestId('takeover-request-button')),
        nodeC.click(nodeC.panel.getByTestId('takeover-request-button')),
      ])
      await expect(nodeB.panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 30_000 })
      await expect(nodeC.panel.getByTestId('takeover-waiting')).toBeVisible({ timeout: 30_000 })
      console.log('[3contention] B and C waiting')

      // A 只看到其中一个 pending 请求；同意后另一端应立刻 expired
      await expect(nodeA.panel.getByTestId('takeover-incoming')).toBeVisible({ timeout: 60_000 })
      await nodeA.click(nodeA.panel.getByTestId('takeover-approve-button'))

      const { winner, loser, winnerName } = await waitForWinner(nodeB, nodeC, browserId)
      console.log(`[3contention] ${winnerName} won`)

      await expect(loser.panel.getByTestId('takeover-expired')).toBeVisible({ timeout: 30_000 })
      await expect(winner.panel.getByTestId(`browser-row-${browserId}`).getByTestId('browser-stop-button')).toBeVisible()
      console.log('[3contention] loser expired, winner holds')

      await stopIfRunning(winner, browserId)
    }
    finally {
      await nodeA?.close().catch(() => {})
      await nodeB?.close().catch(() => {})
      await nodeC?.close().catch(() => {})
      await fetch(`${runtime.apiBaseUrl}/api/sync/lock/force-release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` },
        body: JSON.stringify({ browserId, reason: 'e2e-three-contention-cleanup' }),
      }).catch(() => {})
      await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
    }
  })
})
