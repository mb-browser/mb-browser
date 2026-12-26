import { expect, test } from '@playwright/test'
import { deleteBrowser, uniqueBrowserName } from './helpers/api.js'
import { connectCloakBrowser } from './helpers/cdp.js'
import {
  buildProbeExtensionZip,
  deleteExtension,
  listExtensions,
  uploadExtension,
} from './helpers/extensions-api.js'
import { readExtensionMarker, serveProbePage } from './helpers/probe-page.js'
import { hasRemoteNodeConfig } from './harness/config.js'
import { launchRemoteNodeByName, type E2eNode } from './harness/node.js'
import {
  createSharedBrowser,
  ensureThreeNodeAccounts,
  type ThreeNodeAccounts,
} from './helpers/three-node-accounts.js'
import { loadRuntimeState } from './helpers/runtime-state.js'

/**
 * ADR-020 跨平台闭环（每个在线远端一条用例）：
 * A 上传扩展 → A/远端两端登记一致（同 sha256 / 同 chromium ID）→
 * 远端（真实 CloakBrowser）拉取物化并成功启动 → 清理。
 * 本地页面注入断言见 browser-extensions.spec.ts（fixme）。
 */
test.describe.configure({ mode: 'serial' })

interface RemoteTarget {
  nodeName: 'ubuntu' | 'macos'
  accountKey: 'b' | 'c'
  label: string
}

const targets: RemoteTarget[] = [
  { nodeName: 'ubuntu', accountKey: 'b', label: 'Ubuntu' },
  { nodeName: 'macos', accountKey: 'c', label: 'macOS' },
]

/**
 * 真实 CloakBrowser + CDP 隧道（远端默认 fake launcher，只验证控制面）。
 * cloakCdp 分配远端调试端口并经 -L 暴露到本机；reversePorts 把本地探针页
 * 经 -R 暴露给远端浏览器，从而能做"页面内扩展实际生效"的内容级断言。
 */

for (const target of targets) {
  test.describe(`cross-platform browser extensions (${target.label})`, () => {
    test(`A uploads → ${target.label} materializes and starts the same extension`, async () => {
      test.skip(!hasRemoteNodeConfig(target.nodeName), `Configure "${target.nodeName}" in e2e.config.local.json`)
      test.setTimeout(600_000)

      const runtime = await loadRuntimeState()
      const accounts: ThreeNodeAccounts = await ensureThreeNodeAccounts(runtime.apiBaseUrl)
      const remoteAccount = accounts[target.accountKey]
      const browserName = uniqueBrowserName(`e2e-ext-${target.nodeName}`)
      const created = await createSharedBrowser(runtime.apiBaseUrl, accounts, browserName)
      const browserId = created.id

      let node: E2eNode | undefined
      let extensionId: string | undefined
      let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined
      const probe = await serveProbePage()

      try {
        // ===== A（Windows）上传扩展 =====
        const uploaded = await uploadExtension(
          runtime.apiBaseUrl,
          accounts.a.accessToken,
          browserId,
          buildProbeExtensionZip(`${target.label} Cross Platform Probe`),
        )
        extensionId = uploaded.id
        expect(uploaded.chromiumExtensionId).toMatch(/^[a-p]{32}$/)
        console.log(
          `[xplat-ext:${target.nodeName}] uploaded sha=${uploaded.sha256.slice(0, 12)} chromiumId=${uploaded.chromiumExtensionId}`,
        )

        // ===== 升级语义：同名新版本替换旧版本，且 Chromium ID 保持稳定 =====
        const uploadedV2 = await uploadExtension(
          runtime.apiBaseUrl,
          accounts.a.accessToken,
          browserId,
          buildProbeExtensionZip(`${target.label} Cross Platform Probe`, '1.1'),
        )
        expect(uploadedV2.chromiumExtensionId).toBe(uploaded.chromiumExtensionId)
        expect(uploadedV2.sha256).not.toBe(uploaded.sha256)

        // ===== 两端登记一致（只保留 v2 一行）=====
        const listA = await listExtensions(runtime.apiBaseUrl, accounts.a.accessToken, browserId)
        const listRemote = await listExtensions(runtime.apiBaseUrl, remoteAccount.accessToken, browserId)
        expect(listA).toHaveLength(1)
        expect(listA[0]!.version).toBe('1.1')
        expect(listA[0]!.sha256).toBe(uploadedV2.sha256)
        expect(listRemote).toHaveLength(1)
        expect(listRemote[0]!.sha256).toBe(listA[0]!.sha256)
        expect(listRemote[0]!.chromiumExtensionId).toBe(listA[0]!.chromiumExtensionId)
        extensionId = listA[0]!.id

        // ===== 远端真实启动：物化下载 + sha 校验 + 注入 + 页面内生效 =====
        node = await launchRemoteNodeByName(target.nodeName, {
          accessToken: remoteAccount.accessToken,
          realLauncher: true,
          cloakCdp: true,
          reversePorts: [probe.port],
        })
        expect(node.cloakCdpPort, 'remote cloak CDP tunnel should be allocated').toBeTruthy()

        const row = node.panel.getByTestId(`browser-row-${browserId}`)
        await expect(row).toBeVisible({ timeout: 90_000 })
        await node.click(row.getByTestId('browser-start-button'))
        await expect(row.getByTestId('browser-stop-button')).toBeEnabled({ timeout: 240_000 })

        // 内容级断言：远端 CloakBrowser 页面内扩展 content script 实际生效
        cloakBrowser = await connectCloakBrowser(node.cloakCdpPort!, 120_000)
        expect(await readExtensionMarker(cloakBrowser, probe.url)).toBe('MB-EXT-OK')
        console.log(`[xplat-ext:${target.nodeName}] extension active in page`)

        await node.click(row.getByTestId('browser-stop-button'))
        await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 240_000 })
        await cloakBrowser.close().catch(() => {})
        cloakBrowser = undefined

        // ===== 重启仍生效（远端物化缓存命中 + 参数再次注入）=====
        await node.click(row.getByTestId('browser-start-button'))
        await expect(row.getByTestId('browser-stop-button')).toBeEnabled({ timeout: 240_000 })
        cloakBrowser = await connectCloakBrowser(node.cloakCdpPort!, 120_000)
        expect(await readExtensionMarker(cloakBrowser, probe.url)).toBe('MB-EXT-OK')
        console.log(`[xplat-ext:${target.nodeName}] extension active after restart`)

        await node.click(row.getByTestId('browser-stop-button'))
        await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: 240_000 })
        await cloakBrowser.close().catch(() => {})
        cloakBrowser = undefined
      }
      finally {
        await cloakBrowser?.close().catch(() => {})
        await probe.close().catch(() => {})
        await node?.close().catch(() => {})
        if (extensionId)
          await deleteExtension(runtime.apiBaseUrl, accounts.a.accessToken, browserId, extensionId).catch(() => {})
        await deleteBrowser(runtime.apiBaseUrl, accounts.a.accessToken, browserId).catch(() => {})
      }
    })
  })
}