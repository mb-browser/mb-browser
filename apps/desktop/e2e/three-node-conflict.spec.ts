import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { Browser } from '@mb-browser/shared'
import { deleteBrowser, uniqueBrowserName, PROTOCOL_HEADERS } from './helpers/api.js'
import { readHeadVersion, seedLocalState, seedRemoteHead } from './helpers/fixtures.js'
import {
  createSharedBrowser,
  ensureThreeNodeAccounts,
  type ThreeNodeAccounts,
} from './helpers/three-node-accounts.js'
import { hasRemoteNodeConfig } from './harness/config.js'
import { launchLocalNode, launchRemoteNodeByName, type E2eNode } from './harness/node.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const threeNodeReady = hasRemoteNodeConfig('ubuntu') && hasRemoteNodeConfig('macos')

/**
 * 三端同步冲突：A（Windows）本地改了数据，同时云端 head 前进；A 通过 UI 三选，
 * B（Ubuntu）/ C（macOS）作为真实观察端看到冲突结果（尤其分叉产生的新 Browser）。
 */
test.describe('three-node sync conflict', () => {
  test.describe.configure({ mode: 'serial' })
  test.skip(!threeNodeReady, 'Configure both "ubuntu" and "macos" in e2e.config.local.json')

  let runtime: Awaited<ReturnType<typeof loadRuntimeState>>
  let accounts: ThreeNodeAccounts
  let client: ThreeNodeAccounts['a']
  let nodeA: E2eNode
  let nodeB: E2eNode
  let nodeC: E2eNode

  test.beforeAll(async () => {
    runtime = await loadRuntimeState()
    accounts = await ensureThreeNodeAccounts(runtime.apiBaseUrl)
    client = accounts.a
    await writeDesktopSettings(runtime, accounts.a)
    nodeA = await launchLocalNode({
      runtime,
      cdpPort: 19_600 + Math.floor(Math.random() * 30),
      desktopRoot,
      launcher: 'fake',
    })
    nodeB = await launchRemoteNodeByName('ubuntu', { accessToken: accounts.b.accessToken })
    nodeC = await launchRemoteNodeByName('macos', { accessToken: accounts.c.accessToken })
  })

  test.afterAll(async () => {
    await nodeA?.close().catch(() => {})
    await nodeB?.close().catch(() => {})
    await nodeC?.close().catch(() => {})
  })

  async function stopIfRunning(browserId: string): Promise<void> {
    const row = nodeA.panel.getByTestId(`browser-row-${browserId}`)
    const stop = row.getByTestId('browser-stop-button')
    if (await stop.isVisible().catch(() => false)) {
      await nodeA.click(stop).catch(() => {})
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 120_000 }).catch(() => {})
    }
  }

  async function refreshAndWait(node: E2eNode, browserId: string): Promise<void> {
    await node.click(node.panel.getByTestId('browser-refresh-button'))
    await expect(node.panel.getByTestId(`browser-row-${browserId}`)).toBeVisible({ timeout: 60_000 })
  }

  async function createConflictedBrowser(label: string): Promise<{ browserId: string, remoteVersion: string }> {
    const created = await createSharedBrowser(runtime.apiBaseUrl, accounts, uniqueBrowserName(label))
    const browserId = created.id

    // baseline v1 → A 本地脏改动 → 云端 v2
    const base = await seedRemoteHead({
      apiBaseUrl: runtime.apiBaseUrl,
      token: client.accessToken,
      browserId,
      parentVersion: null,
    })
    await seedLocalState({
      browsersDir: runtime.browsersDir,
      browserId,
      version: base.version,
      files: { 'Default/Preferences': JSON.stringify({ e2e: true }) },
      dirtyFiles: { 'Default/Preferences': JSON.stringify({ e2e: true, marker: label }) },
    })
    const remote = await seedRemoteHead({
      apiBaseUrl: runtime.apiBaseUrl,
      token: client.accessToken,
      browserId,
      parentVersion: base.version,
      // keep-cloud 需要真正可物化的对象；fork/keep-local 不受影响
      contents: { 'Default/Preferences': JSON.stringify({ e2e: true, remote: label }) },
    })

    for (const node of [nodeA, nodeB, nodeC])
      await refreshAndWait(node, browserId)
    return { browserId, remoteVersion: remote.version }
  }

  async function cleanup(browserId: string, forkId?: string): Promise<void> {
    await stopIfRunning(forkId ?? browserId)
    await fetch(`${runtime.apiBaseUrl}/api/sync/lock/force-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` },
      body: JSON.stringify({ browserId, reason: 'e2e-three-conflict-cleanup' }),
    }).catch(() => {})
    // 不要在这里重新登录：单会话策略会让三端共享的 accessToken 失效。
    for (const id of [forkId, browserId]) {
      if (id)
        await deleteBrowser(runtime.apiBaseUrl, client.accessToken, id).catch(() => {})
    }
  }

  test('keep cloud: A pulls the remote head; B/C stay on the same Browser', async () => {
    test.setTimeout(300_000)
    const { browserId, remoteVersion } = await createConflictedBrowser('e2e-3conf-cloud')
    const rowA = nodeA.panel.getByTestId(`browser-row-${browserId}`)
    try {
      await nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(nodeA.panel.getByTestId('sync-conflict-dialog')).toBeVisible({ timeout: 60_000 })
      await nodeA.click(nodeA.panel.getByTestId('sync-conflict-keep-cloud'))

      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
      expect(await readHeadVersion(runtime.apiBaseUrl, client.accessToken, browserId)).toBe(remoteVersion)
      expect(await readHeadVersion(runtime.apiBaseUrl, accounts.b.accessToken, browserId)).toBe(remoteVersion)
      expect(await readHeadVersion(runtime.apiBaseUrl, accounts.c.accessToken, browserId)).toBe(remoteVersion)

      // B/C 仍是同一 Browser（没有产生副本）
      await expect(nodeB.panel.getByTestId(`browser-row-${browserId}`)).toBeVisible()
      await expect(nodeC.panel.getByTestId(`browser-row-${browserId}`)).toBeVisible()
    }
    finally {
      await cleanup(browserId)
    }
  })

  test('keep local: A force-uploads and advances the head; B/C stay on the same Browser', async () => {
    test.setTimeout(300_000)
    const { browserId, remoteVersion } = await createConflictedBrowser('e2e-3conf-local')
    const rowA = nodeA.panel.getByTestId(`browser-row-${browserId}`)
    try {
      await nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(nodeA.panel.getByTestId('sync-conflict-dialog')).toBeVisible({ timeout: 60_000 })
      await nodeA.click(nodeA.panel.getByTestId('sync-conflict-keep-local'))

      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
      let headAfter = ''
      await expect.poll(async () => {
        try {
          headAfter = await readHeadVersion(runtime.apiBaseUrl, client.accessToken, browserId)
          return headAfter
        }
        catch {
          return null
        }
      }, { timeout: 120_000 }).not.toBe(remoteVersion)
      expect(await readHeadVersion(runtime.apiBaseUrl, accounts.b.accessToken, browserId)).toBe(headAfter)
      expect(await readHeadVersion(runtime.apiBaseUrl, accounts.c.accessToken, browserId)).toBe(headAfter)

      await expect(nodeB.panel.getByTestId(`browser-row-${browserId}`)).toBeVisible()
      await expect(nodeC.panel.getByTestId(`browser-row-${browserId}`)).toBeVisible()
    }
    finally {
      await cleanup(browserId)
    }
  })

  test('fork: A creates a copy; B and C see the new Browser after refresh', async () => {
    test.setTimeout(420_000)
    const created = await createSharedBrowser(
      runtime.apiBaseUrl,
      accounts,
      uniqueBrowserName('e2e-3conf-fork'),
    )
    const browserId = created.id
    let forkId: string | undefined
    try {
      for (const node of [nodeA, nodeB, nodeC])
        await refreshAndWait(node, browserId)

      const rowA = nodeA.panel.getByTestId(`browser-row-${browserId}`)

      // 分叉需要源 Browser 有云端 bundle：先做一次真实启停
      await nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(rowA.getByTestId('browser-stop-button')).toBeVisible({ timeout: 120_000 })
      await nodeA.click(rowA.getByTestId('browser-stop-button'))
      await expect(rowA.getByTestId('browser-start-button')).toBeVisible({ timeout: 180_000 })

      const baseVersion = await readHeadVersion(runtime.apiBaseUrl, client.accessToken, browserId)
      const prefsPath = join(runtime.browsersDir, browserId, 'Default', 'Preferences')
      const prefs = JSON.parse(await readFile(prefsPath, 'utf8')) as Record<string, unknown>
      await writeFile(prefsPath, JSON.stringify({ ...prefs, e2e_conflict_marker: 'fork-local' }))
      await seedRemoteHead({
        apiBaseUrl: runtime.apiBaseUrl,
        token: client.accessToken,
        browserId,
        parentVersion: baseVersion,
        contents: { 'Default/Preferences': JSON.stringify({ e2e: true, remote: 'fork' }) },
      })

      await nodeA.click(rowA.getByTestId('browser-start-button'))
      await expect(nodeA.panel.getByTestId('sync-conflict-dialog')).toBeVisible({ timeout: 60_000 })
      await nodeA.click(nodeA.panel.getByTestId('sync-conflict-fork'))
      // 分叉/启动完成前对话框仍覆盖页面；关闭后再像用户一样刷新列表
      await expect(nodeA.panel.getByTestId('sync-conflict-dialog')).toBeHidden({ timeout: 120_000 })

      const forkNamePattern = /(（分叉 |\(fork )\d{4}-/
      await expect.poll(async () => {
        const res = await fetch(`${runtime.apiBaseUrl}/api/browsers`, {
          headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` },
        })
        const list = await res.json() as Browser[]
        return list.find(item => item.id !== browserId && forkNamePattern.test(item.name))?.id ?? null
      }, { timeout: 90_000 }).not.toBeNull()

      const res = await fetch(`${runtime.apiBaseUrl}/api/browsers`, {
        headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${client.accessToken}` },
      })
      const list = await res.json() as Browser[]
      forkId = list.find(item => item.id !== browserId && forkNamePattern.test(item.name))?.id
      expect(forkId).toBeTruthy()

      // clone 继承源 Browser 的 share，B/C 无需二次授权即可看到副本
      await expect.poll(async () => {
        try {
          return await readHeadVersion(runtime.apiBaseUrl, accounts.a.accessToken, forkId!)
        }
        catch {
          return null
        }
      }, { timeout: 120_000 }).not.toBeNull()
      const forkHead = await readHeadVersion(runtime.apiBaseUrl, accounts.a.accessToken, forkId!)
      expect(await readHeadVersion(runtime.apiBaseUrl, accounts.b.accessToken, forkId!)).toBe(forkHead)
      expect(await readHeadVersion(runtime.apiBaseUrl, accounts.c.accessToken, forkId!)).toBe(forkHead)

      // A 自动启动副本
      await refreshAndWait(nodeA, forkId!)
      await expect(nodeA.panel.getByTestId(`browser-row-${forkId}`).getByTestId('browser-stop-button'))
        .toBeVisible({ timeout: 120_000 })

      // B/C 作为真实用户刷新列表后看到分叉副本
      for (const node of [nodeB, nodeC])
        await refreshAndWait(node, forkId!)
    }
    finally {
      await cleanup(browserId, forkId)
    }
  })
})
