import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { ProxyCoreProfileConfig } from '@mb-browser/shared'
import { isProxyCoreProtocol, normalizeProxyNode, parseProxyLink } from '@mb-browser/shared'
import {
  createBrowser,
  deleteBrowser,
  freshClientLogin,
  loginAdmin,
  uniqueBrowserName,
  updateBrowserConfig,
} from './helpers/api.js'
import { connectCloakBrowser, readBrowserLocaleHints } from './helpers/cdp.js'
import { launchDesktopApp, waitForHomePage } from './helpers/electron-app.js'
import { buildProbeExtensionZip, uploadExtension } from './helpers/extensions-api.js'
import { allocateFreePort } from './helpers/ports.js'
import { createProxyProfile, deleteProxyProfile } from './helpers/proxy-profiles-api.js'
import { readExtensionMarker } from './helpers/probe-page.js'
import { loadRuntimeState, writeDesktopSettings } from './helpers/runtime-state.js'

/**
 * ADR-021 完整路径 E2E（opt-in）：
 * Admin 建单节点代理档案 → 绑定 Browser → API 上传 MV3 扩展 → Desktop 真实启动
 * → 扩展注入 + 浏览器出口 IP + geo → Stop 回收。
 *
 * 节点只从本地忽略文件读取；未设置 E2E_PROXY_NODE_JSON / E2E_PROXY_LINK 时自动 skip。
 * 本地 API 需在 apps/api/.dev.vars 配置 CONFIG_ENCRYPTION_KEY（代理档案加密）。
 * 示例：
 *   E2E_PROXY_NODE_JSON=/abs/path/node.json \
 *   E2E_PROXY_EXPECT_IP=203.0.113.10 \
 *   E2E_PROXY_EXPECT_COUNTRY=US \
 *   E2E_PROXY_EXPECT_TIMEZONE=America/Los_Angeles \
 *   pnpm test:e2e:desktop --grep "proxy profile"
 */

function loadProxyConfig(): ProxyCoreProfileConfig | null {
  // 任一协议的分享链接都行（vless / vmess / trojan / ss / hysteria2 / hy2），协议由 shared 解析器识别
  const link = process.env.E2E_PROXY_LINK?.trim()
  if (link)
    return { protocol: parseProxyLink(link).protocol, link }

  const nodePath = process.env.E2E_PROXY_NODE_JSON?.trim()
  if (!nodePath)
    return null

  // 兼容两种 fixture：{ link } 或 { protocol?, ...node }（不写 protocol 按 vless）
  const raw = JSON.parse(readFileSync(resolve(nodePath), 'utf8')) as Record<string, unknown> & { link?: string, protocol?: string }
  if (typeof raw.link === 'string' && raw.link.trim())
    return { protocol: parseProxyLink(raw.link.trim()).protocol, link: raw.link.trim() }
  const { protocol = 'vless', ...node } = raw
  if (!isProxyCoreProtocol(protocol))
    throw new Error(`E2E_PROXY_NODE_JSON has an unsupported protocol: ${String(protocol)}`)
  return normalizeProxyNode(protocol, node)
}

const proxyConfig = loadProxyConfig()
const desktopRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const extensionProbeUrl = process.env.E2E_EXTENSION_PROBE_URL?.trim() || 'https://example.com/'
const expectedIp = process.env.E2E_PROXY_EXPECT_IP?.trim() || null
const expectedCountry = process.env.E2E_PROXY_EXPECT_COUNTRY?.trim() || null
const expectedTimezone = process.env.E2E_PROXY_EXPECT_TIMEZONE?.trim() || null
const expectedLocale = process.env.E2E_PROXY_EXPECT_LOCALE?.trim() || null
const testTimeoutMs = Number(process.env.E2E_TEST_TIMEOUT_MS ?? 600_000)
const stopTimeoutMs = Number(process.env.E2E_STOP_TIMEOUT_MS ?? 180_000)
const keepData = process.env.E2E_KEEP_DATA === '1'
const keepDataOut = resolve(
  process.env.E2E_KEEP_DATA_OUT?.trim()
  || join(desktopRoot, '..', '..', 'test-results', 'd1-r2-restore', 'source-data.json'),
)

test.describe.configure({ mode: 'serial' })

test.describe('desktop proxy profile e2e', () => {
  test.skip(!proxyConfig, 'set E2E_PROXY_NODE_JSON or E2E_PROXY_LINK to run the real proxy profile test')

  test('Admin profile + bound Browser + extension → Desktop start', async () => {
    test.setTimeout(testTimeoutMs)

    const runtime = await loadRuntimeState()
    const admin = await loginAdmin(
      runtime.apiBaseUrl,
      process.env.E2E_USERNAME ?? 'admin',
      process.env.E2E_PASSWORD ?? 'IgNDM84KjGxrcWyT',
    )
    const client = await freshClientLogin(runtime.apiBaseUrl)
    const browserName = uniqueBrowserName('e2e-proxy-profile')
    const profileName = `e2e-proxy-${randomUUID().slice(0, 8)}`
    let browserId: string | undefined
    let profileId: string | undefined
    let electronApp: Awaited<ReturnType<typeof launchDesktopApp>> | undefined
    let cloakBrowser: Awaited<ReturnType<typeof connectCloakBrowser>> | undefined

    try {
      const profile = await createProxyProfile(runtime.apiBaseUrl, admin.accessToken, {
        name: profileName,
        kind: 'core',
        config: proxyConfig!,
      })
      profileId = profile.id
      expect(profile.kind).toBe('core')

      const created = await createBrowser(runtime.apiBaseUrl, client.accessToken, browserName)
      browserId = created.id

      const updated = await updateBrowserConfig(
        runtime.apiBaseUrl,
        client.accessToken,
        browserId,
        { proxyProfileId: profile.id },
      )
      expect(updated.proxyProfile?.id).toBe(profile.id)

      const uploaded = await uploadExtension(
        runtime.apiBaseUrl,
        client.accessToken,
        browserId,
        buildProbeExtensionZip('MB Probe', '1.0', ['<all_urls>'], ['cookies'], ['<all_urls>']),
      )
      expect(uploaded.riskFlags).toEqual(expect.arrayContaining(['all_urls', 'cookies']))

      await writeDesktopSettings(runtime, client)
      const cdpPort = await allocateFreePort()
      electronApp = await launchDesktopApp({
        runtime,
        cdpPort,
        desktopRoot,
        launcher: 'real',
      })
      const panel = await waitForHomePage(electronApp)
      const row = panel.getByTestId(`browser-row-${browserId}`)
      await expect(row.getByText(browserName)).toBeVisible({ timeout: 60_000 })

      await row.getByTestId('browser-more-actions').click()
      await panel.getByTestId('browser-action-extensions').click()
      const extensionDialog = panel.getByTestId('browser-extensions-dialog')
      await expect(extensionDialog).toBeVisible({ timeout: 30_000 })
      await expect(extensionDialog.getByTestId('extension-risk-all_urls')).toBeVisible({ timeout: 30_000 })
      await expect(extensionDialog.getByTestId('extension-risk-cookies')).toBeVisible({ timeout: 30_000 })
      await expect(extensionDialog.getByTestId('extension-trust-hint')).toBeVisible()
      await extensionDialog.getByTestId('extensions-close').click()

      await row.getByTestId('browser-start-button').click()
      await expect(row.getByTestId('browser-stop-button')).toBeEnabled({ timeout: 240_000 })

      cloakBrowser = await connectCloakBrowser(cdpPort)
      expect(await readExtensionMarker(cloakBrowser, extensionProbeUrl)).toBe('MB-EXT-OK')

      const context = cloakBrowser.contexts()[0]
      if (!context)
        throw new Error('CloakBrowser context missing')
      const page = await context.newPage()
      let ipinfo: { ip?: string, country?: string, timezone?: string }
      try {
        await page.goto('https://ipinfo.io/json', { waitUntil: 'domcontentloaded', timeout: 60_000 })
        const text = await page.evaluate(() => document.body?.innerText ?? '')
        ipinfo = JSON.parse(text)
      }
      finally {
        await page.close().catch(() => {})
      }

      expect(ipinfo.ip).toMatch(/^[0-9a-f:.]+$/i)
      if (expectedIp)
        expect(ipinfo.ip).toBe(expectedIp)
      if (expectedCountry)
        expect(ipinfo.country).toBe(expectedCountry)

      const hints = await readBrowserLocaleHints(cloakBrowser)
      expect(hints.timezone).toBeTruthy()
      if (expectedTimezone)
        expect(hints.timezone).toBe(expectedTimezone)
      if (expectedLocale)
        expect(hints.language).toBe(expectedLocale)

      await row.getByTestId('browser-stop-button').click()
      await expect(row.getByTestId('browser-start-button')).toBeVisible({ timeout: stopTimeoutMs })
      await cloakBrowser.close().catch(() => {})
      cloakBrowser = undefined
    }
    finally {
      await cloakBrowser?.close().catch(() => {})
      await electronApp?.close().catch(() => {})
      if (keepData && browserId) {
        // D1+R2 恢复演练：保留源数据，供恢复后验证脚本使用。
        mkdirSync(dirname(keepDataOut), { recursive: true })
        writeFileSync(keepDataOut, `${JSON.stringify({
          browserId,
          browserName,
          profileId,
          profileName,
          expectedCountry,
          expectedTimezone,
          expectedLocale,
        }, null, 2)}\n`, 'utf8')
      }
      else {
        if (browserId)
          await deleteBrowser(runtime.apiBaseUrl, client.accessToken, browserId).catch(() => {})
        if (profileId)
          await deleteProxyProfile(runtime.apiBaseUrl, admin.accessToken, profileId).catch(() => {})
      }
    }
  })
})